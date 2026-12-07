import type { VaultSummary } from "@/modules/vault/data/getVaultSummaries";

type CollateralAsset = { icon: string | null; name: string; symbol: string };

type VaultCollateral = {
  icon: string | null;
  name: string;
  symbol: string;
  // `null` when any part of the exposure has no USD price: showing $0 would read as no exposure.
  supplyUsd: number | null;
  vaultSupplyShare: number;
};

function addUsd(a: number | null, b: number | null): number | null {
  return a === null || b === null ? null : a + b;
}

export function extractVaultCollateral(vault: VaultSummary): Array<VaultCollateral> {
  switch (vault.__typename) {
    case "MorphoVault": {
      return vault.marketAllocations
        .filter(({ enabled, market }) => enabled && market.collateralAsset !== null)
        .map(({ market, position, vaultSupplyShare }) => ({
          icon: market.collateralAsset!.icon,
          name: market.collateralAsset!.name,
          symbol: market.collateralAsset!.symbol,
          supplyUsd: position.supplyAmount.usd ?? null,
          vaultSupplyShare,
        }))
        .sort((a, b) => b.vaultSupplyShare - a.vaultSupplyShare);
    }
    case "MorphoVaultV2": {
      const allocationsBySymbol = new Map<string, VaultCollateral>();
      const vaultV2TotalAssetsUsd = vault.totalAssets?.usd ?? 0;
      const addCollateral = (collateralAsset: CollateralAsset, supplyUsd: number | null, vaultSupplyShare: number) => {
        const existing = allocationsBySymbol.get(collateralAsset.symbol);
        allocationsBySymbol.set(collateralAsset.symbol, {
          icon: collateralAsset.icon,
          name: collateralAsset.name,
          symbol: collateralAsset.symbol,
          supplyUsd: existing ? addUsd(existing.supplyUsd, supplyUsd) : supplyUsd,
          vaultSupplyShare: (existing?.vaultSupplyShare ?? 0) + vaultSupplyShare,
        });
      };

      for (const adapter of vault.allocations) {
        if (adapter.__typename === "MarketV1Adapter") {
          for (const { allocation, vaultSupplyShare, market } of adapter.marketCaps) {
            if (market.collateralAsset) addCollateral(market.collateralAsset, allocation.usd ?? null, vaultSupplyShare);
          }
          continue;
        }
        const morphoVault = adapter.vault;
        if (!morphoVault || morphoVault.__typename !== "MorphoVault") continue;

        const totalAllocation = Number(adapter.adapterCap?.allocation.formatted ?? 0);
        const vaultV1TotalAssets = Number(morphoVault.totalAssets?.formatted ?? 0);
        const allocationPercent = vaultV1TotalAssets > 0 ? totalAllocation / vaultV1TotalAssets : 0;

        for (const { market, position, enabled } of morphoVault.marketAllocations) {
          if (!enabled || !market.collateralAsset) continue;
          const supplyUsd = position.supplyAmount.usd === null ? null : position.supplyAmount.usd * allocationPercent;
          addCollateral(
            market.collateralAsset,
            supplyUsd,
            supplyUsd !== null && vaultV2TotalAssetsUsd > 0 ? supplyUsd / vaultV2TotalAssetsUsd : 0,
          );
        }
      }

      return Array.from(allocationsBySymbol.values()).sort((a, b) => b.vaultSupplyShare - a.vaultSupplyShare);
    }
    default:
      return [];
  }
}
