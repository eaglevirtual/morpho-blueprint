import { describe, expect, test, vi } from "vitest";
import { GET as getMarketPositionsRoute } from "@/app/api/account/[accountAddress]/market-positions/route";
import { GET as getRewardsRoute } from "@/app/api/account/[accountAddress]/rewards/route";
import { GET as getVaultPositionsRoute } from "@/app/api/account/[accountAddress]/vault-positions/route";
import { getMarketPositions } from "@/modules/market/data/getMarketPositions";
import { getAccountRewards } from "@/modules/reward/data/getAccountRewards";
import { getVaultPositions } from "@/modules/vault/data/getVaultPositions";

vi.mock("@/modules/market/data/getMarketPositions", () => ({ getMarketPositions: vi.fn() }));
vi.mock("@/modules/reward/data/getAccountRewards", () => ({ getAccountRewards: vi.fn() }));
vi.mock("@/modules/vault/data/getVaultPositions", () => ({ getVaultPositions: vi.fn() }));

const routes = [
  { name: "rewards", GET: getRewardsRoute, dataFn: vi.mocked(getAccountRewards) },
  { name: "vault-positions", GET: getVaultPositionsRoute, dataFn: vi.mocked(getVaultPositions) },
  { name: "market-positions", GET: getMarketPositionsRoute, dataFn: vi.mocked(getMarketPositions) },
];

// Path params seen from scanners in Vercel runtime errors
const INVALID_ADDRESSES = [
  "zzz",
  "0x1234",
  "../rpc",
  "http://169.254.169.254/latest/meta-data/",
  "0x0000000000000000000000000000000000000000'",
  "0x0000000000000000000000000000000000000000 ",
  "",
];

const CHECKSUMMED = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
// viem's getAddress does not enforce EIP-55 on mixed-case input: these were accepted before the
// guard and must stay accepted, normalized to the checksummed form
const VALID_ADDRESSES = [CHECKSUMMED, CHECKSUMMED.toLowerCase(), "0xD8DA6BF26964AF9D7EED9E03E53415D37AA96045"];
const WRONG_CHECKSUM = "0xD8dA6BF26964aF9D7eEd9e03E53415D37aA96045";

function callRoute(GET: (typeof routes)[number]["GET"], accountAddress: string) {
  return GET(new Request(`http://localhost/api/account/${encodeURIComponent(accountAddress)}`), {
    params: Promise.resolve({ accountAddress }),
  });
}

describe.each(routes)("GET /api/account/[accountAddress]/$name", ({ GET, dataFn }) => {
  test.each(INVALID_ADDRESSES)("returns 400 for invalid address %j without calling upstream", async (address) => {
    const response = await callRoute(GET, address);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid address" });
    expect(dataFn).not.toHaveBeenCalled();
  });

  test.each([...VALID_ADDRESSES, WRONG_CHECKSUM])("serves valid address %s, checksummed", async (address) => {
    const payload = { 1: { some: "position" } };
    dataFn.mockResolvedValue(payload as never);

    const response = await callRoute(GET, address);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(payload);
    expect(dataFn).toHaveBeenCalledExactlyOnceWith(CHECKSUMMED);
  });

  test("still propagates upstream failures for a valid address", async () => {
    dataFn.mockRejectedValue(new Error("upstream exploded"));

    await expect(callRoute(GET, CHECKSUMMED)).rejects.toThrow("upstream exploded");
  });
});
