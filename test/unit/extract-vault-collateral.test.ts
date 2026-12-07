import { describe, expect, it } from "vitest";
import type { VaultSummary } from "@/modules/vault/data/getVaultSummaries";
import { extractVaultCollateral } from "@/modules/vault/utils/extractVaultCollateral";

const WBTC = { icon: "https://cdn/wbtc.svg", name: "Wrapped BTC", symbol: "WBTC" };
const WSTETH = { icon: "https://cdn/wsteth.svg", name: "Wrapped stETH", symbol: "wstETH" };

function vaultV2(
  allocations: Extract<VaultSummary, { __typename: "MorphoVaultV2" }>["allocations"],
  usd: number | null = 1000,
): VaultSummary {
  return {
    __typename: "MorphoVaultV2",
    totalAssets: { raw: "1000", formatted: "1000", usd },
    allocations,
  } as unknown as VaultSummary;
}

describe("extractVaultCollateral", () => {
  it("reads a vault V2's collateral from its market adapter", () => {
    const vault = vaultV2([
      {
        __typename: "MarketV1Adapter",
        marketCaps: [
          { allocation: { usd: 300 }, vaultSupplyShare: 0.3, market: { collateralAsset: WBTC } },
          { allocation: { usd: 500 }, vaultSupplyShare: 0.5, market: { collateralAsset: WSTETH } },
          { allocation: { usd: 100 }, vaultSupplyShare: 0.1, market: { collateralAsset: WBTC } },
          // An idle market has no collateral: it adds no exposure.
          { allocation: { usd: 50 }, vaultSupplyShare: 0.05, market: { collateralAsset: null } },
        ],
      },
    ]);

    expect(extractVaultCollateral(vault)).toEqual([
      { ...WSTETH, supplyUsd: 500, vaultSupplyShare: 0.5 },
      { ...WBTC, supplyUsd: 400, vaultSupplyShare: 0.4 },
    ]);
  });

  it("adds a market adapter's collateral to a vault adapter's", () => {
    const vault = vaultV2([
      {
        __typename: "MarketV1Adapter",
        marketCaps: [{ allocation: { usd: 200 }, vaultSupplyShare: 0.2, market: { collateralAsset: WBTC } }],
      },
      {
        __typename: "Erc4626VaultAdapter",
        adapterCap: { allocation: { formatted: "50" } },
        vault: {
          __typename: "MorphoVault",
          totalAssets: { formatted: "100" },
          marketAllocations: [
            {
              enabled: true,
              vaultSupplyShare: 1,
              position: { supplyAmount: { usd: 200 } },
              market: { collateralAsset: WBTC },
            },
          ],
        },
      },
    ]);

    expect(extractVaultCollateral(vault)).toEqual([{ ...WBTC, supplyUsd: 300, vaultSupplyShare: expect.closeTo(0.3) }]);
  });

  it("keeps a market adapter's share when the vault asset has no USD price", () => {
    const vault = vaultV2(
      [
        {
          __typename: "MarketV1Adapter",
          marketCaps: [{ allocation: { usd: null }, vaultSupplyShare: 0.8, market: { collateralAsset: WBTC } }],
        },
      ],
      null,
    );

    expect(extractVaultCollateral(vault)).toEqual([{ ...WBTC, supplyUsd: null, vaultSupplyShare: 0.8 }]);
  });

  it("reports an unknown USD exposure as unknown, not as zero", () => {
    const vault = vaultV2([
      {
        __typename: "MarketV1Adapter",
        marketCaps: [
          { allocation: { usd: 300 }, vaultSupplyShare: 0.3, market: { collateralAsset: WBTC } },
          { allocation: { usd: null }, vaultSupplyShare: 0.2, market: { collateralAsset: WBTC } },
          { allocation: { usd: 500 }, vaultSupplyShare: 0.5, market: { collateralAsset: WSTETH } },
        ],
      },
      {
        __typename: "Erc4626VaultAdapter",
        adapterCap: { allocation: { formatted: "50" } },
        vault: {
          __typename: "MorphoVault",
          totalAssets: { formatted: "100" },
          marketAllocations: [
            {
              enabled: true,
              vaultSupplyShare: 1,
              position: { supplyAmount: { usd: null } },
              market: { collateralAsset: WSTETH },
            },
          ],
        },
      },
    ]);

    expect(extractVaultCollateral(vault)).toEqual([
      { ...WBTC, supplyUsd: null, vaultSupplyShare: 0.5 },
      { ...WSTETH, supplyUsd: null, vaultSupplyShare: 0.5 },
    ]);
  });
});
