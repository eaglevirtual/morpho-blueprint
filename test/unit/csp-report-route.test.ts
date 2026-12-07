// @vitest-environment node
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { POST } from "@/app/api/csp-report/route";
import { trackEvent } from "@/common/utils/trackEvent";

vi.mock("@/common/utils/trackEvent", () => ({ trackEvent: vi.fn() }));

const mockTrackEvent = vi.mocked(trackEvent);

function post(body: string, contentType: string) {
  return POST(
    new Request("https://example.test/api/csp-report", {
      method: "POST",
      body,
      headers: { "Content-Type": contentType },
    }),
  );
}

// In the order the handler tracks it: directive and blocked resource first.
const violation = {
  effectiveDirective: "script-src-elem",
  blockedURL: "https://evil.example/x.js",
  documentURL: "https://example.test/earn",
  disposition: "enforce",
};

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

describe("POST /api/csp-report", () => {
  test("tracks each report of a Reporting API batch", async () => {
    const batch = [
      { age: 10, type: "csp-violation", url: "https://example.test/earn", user_agent: "UA", body: violation },
      { age: 12, type: "csp-violation", url: "https://example.test/earn/1/0xabc", user_agent: "UA", body: violation },
    ];

    const response = await post(JSON.stringify(batch), "application/reports+json");

    expect(response.status).toBe(200);
    expect(mockTrackEvent.mock.calls).toEqual([
      ["csp-violation", { type: "csp-violation", url: "https://example.test/earn", body: JSON.stringify(violation) }],
      [
        "csp-violation",
        { type: "csp-violation", url: "https://example.test/earn/1/0xabc", body: JSON.stringify(violation) },
      ],
    ]);
  });

  test("tracks a legacy report-uri report", async () => {
    const report = {
      "blocked-uri": "https://evil.example/x.js",
      "violated-directive": "script-src-elem",
      "document-uri": "https://example.test/earn",
    };

    const response = await post(JSON.stringify({ "csp-report": report }), "application/csp-report");

    expect(response.status).toBe(200);
    expect(mockTrackEvent.mock.calls).toEqual([
      ["csp-violation", { type: "csp-violation", url: "https://example.test/earn", body: JSON.stringify(report) }],
    ]);
  });

  test("never tracks undefined fields when a report leaves some out", async () => {
    await post(JSON.stringify([{ type: "csp-violation" }]), "application/reports+json");
    await post(JSON.stringify({ "csp-report": {} }), "application/csp-report");

    expect(mockTrackEvent.mock.calls).toEqual([
      ["csp-violation", { type: "csp-violation", url: "", body: "" }],
      ["csp-violation", { type: "csp-violation", url: "", body: "{}" }],
    ]);
    for (const [, payload] of mockTrackEvent.mock.calls) {
      expect(payload).toEqual({ type: expect.any(String), url: expect.any(String), body: expect.any(String) });
    }
  });

  test("tracks a single Reporting API report sent as an object", async () => {
    const report = { type: "csp-violation", url: "https://example.test/earn", body: violation };

    const response = await post(JSON.stringify(report), "application/json");

    expect(response.status).toBe(200);
    expect(mockTrackEvent.mock.calls).toEqual([
      ["csp-violation", { type: "csp-violation", url: "https://example.test/earn", body: JSON.stringify(violation) }],
    ]);
  });

  test("keeps tracked values within the analytics limit, without the policy", async () => {
    const originalPolicy = `default-src 'self'; connect-src ${"https://rpc.example ".repeat(100)}`;
    const batch = [
      {
        type: "csp-violation",
        url: `https://example.test/earn?q=${"a".repeat(300)}`,
        body: { ...violation, originalPolicy, sample: "x".repeat(300) },
      },
    ];
    const legacy = { "csp-report": { "document-uri": "https://example.test/earn", "original-policy": originalPolicy } };

    await post(JSON.stringify(batch), "application/reports+json");
    await post(JSON.stringify(legacy), "application/csp-report");

    expect(mockTrackEvent).toHaveBeenCalledTimes(2);
    const [reporting, legacyEvent] = mockTrackEvent.mock.calls.map(([, payload]) => payload);
    for (const value of [...Object.values(reporting ?? {}), ...Object.values(legacyEvent ?? {})]) {
      expect(String(value).length).toBeLessThanOrEqual(255);
      expect(String(value)).not.toContain("connect-src");
    }
    expect(reporting?.body).toContain(`"blockedURL":"${violation.blockedURL}"`);
    expect(reporting?.body).toContain(`"effectiveDirective":"${violation.effectiveDirective}"`);
    expect(legacyEvent?.body).toBe(JSON.stringify({ "document-uri": "https://example.test/earn" }));
  });

  test("keeps the directive and blocked resource when a long page URL fills the limit", async () => {
    const longUrl = `https://example.test/earn?q=${"a".repeat(260)}`;
    const batch = [
      { type: "csp-violation", url: longUrl, body: { ...violation, documentURL: longUrl, referrer: longUrl } },
    ];
    const legacy = {
      "csp-report": {
        "document-uri": longUrl,
        referrer: longUrl,
        "effective-directive": "script-src-elem",
        "violated-directive": `script-src-elem 'self' ${"https://cdn.example ".repeat(20)}`,
        "blocked-uri": "https://evil.example/x.js",
      },
    };

    await post(JSON.stringify(batch), "application/reports+json");
    await post(JSON.stringify(legacy), "application/csp-report");

    const [reporting, legacyEvent] = mockTrackEvent.mock.calls.map(([, payload]) => payload);
    expect(reporting?.body).toMatch(
      /^\{"effectiveDirective":"script-src-elem","blockedURL":"https:\/\/evil\.example\/x\.js",/,
    );
    expect(legacyEvent?.body).toMatch(
      /^\{"effective-directive":"script-src-elem","blocked-uri":"https:\/\/evil\.example\/x\.js",/,
    );
  });

  test("caps the reports tracked from one request", async () => {
    const batch = Array.from({ length: 50 }, () => ({
      type: "csp-violation",
      url: "https://example.test/",
      body: violation,
    }));

    const response = await post(JSON.stringify(batch), "application/reports+json");

    expect(response.status).toBe(200);
    expect(mockTrackEvent).toHaveBeenCalledTimes(20);
  });

  test("skips an unknown shape and non-object entries", async () => {
    expect((await post(JSON.stringify({ foo: 1 }), "application/json")).status).toBe(200);
    expect((await post(JSON.stringify([null, 3, "x"]), "application/reports+json")).status).toBe(200);
    expect(mockTrackEvent).not.toHaveBeenCalled();
  });

  test("answers 500 on a body that is not JSON", async () => {
    const response = await post("{not json", "application/reports+json");

    expect(response.status).toBe(500);
    expect(mockTrackEvent).not.toHaveBeenCalled();
  });
});
