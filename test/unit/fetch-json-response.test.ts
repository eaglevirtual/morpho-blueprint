import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchJsonResponse } from "@/common/utils/fetch";
import { trackEvent } from "@/common/utils/trackEvent";

vi.mock("@/common/utils/trackEvent", () => ({ trackEvent: vi.fn() }));

describe("fetchJsonResponse failure logging", () => {
  beforeEach(() => {
    vi.mocked(trackEvent).mockResolvedValue(undefined);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("fetch", async () => new Response("down", { status: 503, statusText: "Service Unavailable" }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("warns, with no event, when the caller owns the fallback", async () => {
    await expect(
      fetchJsonResponse("https://api.merkl.xyz/v4/opportunities", {
        retryOptionOverrides: "disabled",
        suppressFailureEvent: true,
      }),
    ).rejects.toThrow("Fetch failed");

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Fetch failed for https://api.merkl.xyz"));
    expect(console.error).not.toHaveBeenCalled();
    expect(trackEvent).not.toHaveBeenCalled();
  });

  it("logs an error and raises data-fetch-error otherwise", async () => {
    await expect(
      fetchJsonResponse("https://api.merkl.xyz/v4/opportunities", { retryOptionOverrides: "disabled" }),
    ).rejects.toThrow("Fetch failed");

    expect(console.error).toHaveBeenCalledWith(expect.stringContaining("Fetch failed for https://api.merkl.xyz"));
    expect(trackEvent).toHaveBeenCalledWith(
      "data-fetch-error",
      expect.objectContaining({ url: "https://api.merkl.xyz/v4/opportunities" }),
    );
  });

  it("redacts a credentialed RPC URL from every log line and the event", async () => {
    const rpcUrl = "https://rpc.example.test/v2/aBcDeFgHiJkLmNoPqRsTuVwXyZ012345";
    vi.stubEnv("MAINNET_RPC_URL_1", rpcUrl);
    try {
      await expect(fetchJsonResponse(rpcUrl, { retryOptionOverrides: { retries: 1, minTimeout: 0 } })).rejects.toThrow(
        "Fetch failed",
      );
    } finally {
      vi.unstubAllEnvs();
    }

    const logged = [...vi.mocked(console.warn).mock.calls, ...vi.mocked(console.error).mock.calls].flat().map(String);
    const reported = vi
      .mocked(trackEvent)
      .mock.calls.flat()
      .map((arg) => JSON.stringify(arg));
    expect(logged.length).toBeGreaterThan(1);
    for (const text of [...logged, ...reported]) {
      expect(text).not.toContain("aBcDeFgHiJkLmNoPqRsTuVwXyZ012345");
    }
    expect(trackEvent).toHaveBeenCalledWith(
      "data-fetch-error",
      expect.objectContaining({ url: "[redacted:MAINNET_RPC_URL_1]" }),
    );
  });

  it("keeps a non-JSON 2xx body, which can echo a path key, out of the logged parse error and the event", async () => {
    const pathKey = "aBcDeFgHiJkLmNoPqRsTuVwXyZ012345";
    const rpcUrl = `https://rpc.example.test/v2/${pathKey}?network=mainnet`;
    vi.stubEnv("MAINNET_RPC_URL_1", rpcUrl);
    // The native parse error quotes only the start of the body: a cut-off key no redactor matches
    vi.stubGlobal("fetch", async () => new Response(`/v2/${pathKey}`, { status: 200 }));

    try {
      await expect(fetchJsonResponse(rpcUrl, { retryOptionOverrides: "disabled" })).rejects.toThrow("Fetch failed");
    } finally {
      vi.unstubAllEnvs();
    }

    const logged = String(vi.mocked(console.error).mock.calls[0]?.[0]);
    const reported = JSON.stringify(vi.mocked(trackEvent).mock.calls[0]?.[1]);
    expect(logged).toContain("not valid JSON");
    expect(logged).not.toContain(pathKey.slice(0, 4));
    expect(reported).not.toContain(pathKey.slice(0, 4));
  });

  it("passes a failed body read through unchanged rather than calling it invalid JSON", async () => {
    const body = new ReadableStream({
      start(controller) {
        controller.error(new Error("Body read aborted"));
      },
    });
    vi.stubGlobal("fetch", async () => new Response(body, { status: 200 }));

    await expect(
      fetchJsonResponse("https://api.merkl.xyz/v4/opportunities", { retryOptionOverrides: "disabled" }),
    ).rejects.toThrow("Fetch failed");

    const logged = String(vi.mocked(console.error).mock.calls[0]?.[0]);
    expect(logged).toContain("Body read aborted");
    expect(logged).not.toContain("not valid JSON");
  });
});
