// @vitest-environment node
// The module under test is server-only, so there is nothing to gain from the suite's default jsdom
// environment. Under Node 24 jsdom actively breaks it: jsdom replaces the global AbortSignal, and
// undici's fetch rejects the foreign instance viem's HTTP transport passes as its timeout signal.

import { afterEach, describe, expect, vi } from "vitest";

import { getWalletIsSanctioned } from "@/modules/compliance/data/getWalletIsSanctioned";
import { test } from "../../config";

// The module under test imports "server-only", which throws outside a server bundle.
vi.mock("server-only", () => ({}));

// Sanctioned at the fork block and still sanctioned today: an OFAC designated Lazarus Group address.
const SANCTIONED_ADDRESS = "0x7F367cC41522cE07553e823bf3be79A889DEbe1B";
const CLEAN_ADDRESS = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

// An address the RPC will never be asked about, since the read fails before it is sent.
const UNREACHABLE_RPC_URL = "http://127.0.0.1:1";

describe("getWalletIsSanctioned", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("blocks an address flagged by the sanctions oracle", async ({ client }) => {
    vi.stubEnv("MAINNET_RPC_URL_1", client.transport.url);

    await expect(getWalletIsSanctioned(SANCTIONED_ADDRESS)).resolves.toBe(true);
  });

  test("allows an address the sanctions oracle does not flag", async ({ client }) => {
    vi.stubEnv("MAINNET_RPC_URL_1", client.transport.url);

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(false);
  });

  test("fails closed when the RPC URL is unreachable", async () => {
    vi.stubEnv("MAINNET_RPC_URL_1", UNREACHABLE_RPC_URL);

    // Exercises the transport's retry before it gives up.
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);
  });

  test("fails closed when no RPC URL is configured", async () => {
    vi.stubEnv("MAINNET_RPC_URL_1", "");

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);
  });

  test("fails closed on a malformed address", async ({ client }) => {
    vi.stubEnv("MAINNET_RPC_URL_1", client.transport.url);

    await expect(getWalletIsSanctioned("not-an-address")).resolves.toBe(true);
  });

  test("normalizes casing instead of failing closed on it", async ({ client }) => {
    vi.stubEnv("MAINNET_RPC_URL_1", client.transport.url);

    // viem's getAddress re-checksums case-mangled input rather than throwing, so a clean address
    // in the wrong case is screened normally — not blocked as malformed.
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS.toLowerCase())).resolves.toBe(false);
  });

  test("fails closed when SANCTIONS_ORACLE_ADDRESS override is malformed", async () => {
    vi.stubEnv("MAINNET_RPC_URL_1", UNREACHABLE_RPC_URL);
    vi.stubEnv("SANCTIONS_ORACLE_ADDRESS", "not-an-address");

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);
  });
});

describe("getWalletIsSanctioned (opt-in Eagle Virtual HTTP mode)", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  test("returns true for SANCTIONED without sending an Authorization header when keyless", async () => {
    vi.stubEnv("EAGLE_VIRTUAL_SANCTIONS_ENABLED", "true");
    const fetchMock = vi.fn(async () =>
      Response.json({ sanctions: { complete: true, status: "SANCTIONED", listed_by: ["ofac"] } }),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(getWalletIsSanctioned(SANCTIONED_ADDRESS)).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://eaglevirtual.com/v1/check/${SANCTIONED_ADDRESS}?only=sanctions`);
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  test("returns false for NONE and UNSANCTIONED and normalizes lowercase addresses", async () => {
    vi.stubEnv("EAGLE_VIRTUAL_SANCTIONS_ENABLED", "true");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ sanctions: { complete: true, status: "NONE", listed_by: [] } }))
      .mockResolvedValueOnce(Response.json({ sanctions: { complete: true, status: "UNSANCTIONED", listed_by: [] } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS.toLowerCase())).resolves.toBe(false);
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(false);
    const [firstUrl] = fetchMock.mock.calls[0] as unknown as [string];
    expect(firstUrl).toBe(`https://eaglevirtual.com/v1/check/${CLEAN_ADDRESS}?only=sanctions`);
  });

  test("sends Bearer header when EAGLE_VIRTUAL_API_KEY is set and honors EAGLE_VIRTUAL_API_URL", async () => {
    vi.stubEnv("EAGLE_VIRTUAL_API_KEY", "  ev_test_key  ");
    vi.stubEnv("EAGLE_VIRTUAL_API_URL", "https://sanctions.example///");
    const fetchMock = vi.fn(async () => Response.json({ sanctions: { complete: true, status: "NONE" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(false);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://sanctions.example/v1/check/${CLEAN_ADDRESS}?only=sanctions`);
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer ev_test_key");
  });

  test("retries once on a transient 503 response", async () => {
    vi.stubEnv("EAGLE_VIRTUAL_SANCTIONS_ENABLED", "true");
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ sanctions: { complete: true, status: "NONE" } }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("fails closed on malformed address, non-200 HTTP, incomplete payload, and unknown status", async () => {
    vi.stubEnv("EAGLE_VIRTUAL_SANCTIONS_ENABLED", "true");
    const spy = vi.fn();
    vi.stubGlobal("fetch", spy);
    await expect(getWalletIsSanctioned("not-an-address")).resolves.toBe(true);
    expect(spy).not.toHaveBeenCalled();

    const fail401 = vi.fn(async () => new Response("unauthorized", { status: 401 }));
    vi.stubGlobal("fetch", fail401);
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);
    expect(fail401).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ sanctions: { complete: false, status: "NONE" } })),
    );
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ sanctions: { complete: true, status: "UNKNOWN" } })),
    );
    await expect(getWalletIsSanctioned(CLEAN_ADDRESS)).resolves.toBe(true);
  });
});
