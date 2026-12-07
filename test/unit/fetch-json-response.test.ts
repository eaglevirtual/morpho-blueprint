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
});
