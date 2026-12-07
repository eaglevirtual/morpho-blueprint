import { encodeFunctionData, erc4626Abi, isAddressEqual, maxUint256 } from "viem";
import {
  type Erc4626WithdrawActionParameters,
  type TransactionRequest,
  UserFacingError,
  type VaultAction,
} from "@/actions/types";
import { getChainAddressesRequired } from "@/actions/utils/getChainAddressesRequired";
import { tryCatch } from "@/common/utils/tryCatch";
import {
  fetchErc4626WithdrawData,
  validateErc4626WithdrawParameters,
  withdrawAndUnwrapTransactionRequests,
} from "./helpers";

/**
 * Action to withdraw directly from an ERC4626 vault.
 * It is assumed the vault correctly implements the ERC-4626 specification: https://eips.ethereum.org/EIPS/eip-4626
 *
 * Note:
 * - This has no slippage protection, meaning the supply is susceptible to share price deflation.
 *   In practice, vaults generally protect against this.
 * - When unwrapping native assets during a full withdraw, any interest accrued between action build and execution will be left as dust wrapped native assets in the wallet.
 */
export async function erc4626WithdrawActionDirect({
  client,
  vaultAddress,
  accountAddress,
  withdrawAmount,
  unwrapNativeAssets,
}: Erc4626WithdrawActionParameters): Promise<VaultAction> {
  validateErc4626WithdrawParameters({ vaultAddress, accountAddress, withdrawAmount });

  const isFullWithdraw = withdrawAmount === maxUint256;
  const { wrappedNativeAssetAddress } = getChainAddressesRequired(client.chain.id);

  const { data, error } = await tryCatch(
    // Spender is vault address since we are calling withdraw on the vault directly
    fetchErc4626WithdrawData({ client, vaultAddress, accountAddress, withdrawAmount }),
  );
  if (error) {
    throw new UserFacingError("Unable to load vault data.", { cause: error });
  }

  const { underlyingAssetAddress, initialPosition, quotedSharesRedeemed } = data;

  if (!isFullWithdraw && initialPosition.assets < withdrawAmount) {
    throw new UserFacingError("Withdraw amount exceeds account balance.");
  }
  if (quotedSharesRedeemed === 0n) {
    throw new UserFacingError("Vault quoted 0 shares redeemed. Try to increase the withdraw amount.");
  }
  if (initialPosition.shares === 0n) {
    throw new UserFacingError("Account has no shares to withdraw.");
  }

  const shouldUnwrap = isAddressEqual(underlyingAssetAddress, wrappedNativeAssetAddress) && unwrapNativeAssets;

  // Withdraw from vault directly, doesn't need any approvals
  const withdrawRequest: TransactionRequest = {
    name: "Withdraw from vault",
    tx: () => ({
      to: vaultAddress,
      data: isFullWithdraw
        ? // Redeems all shares to ensure no dust is left
          encodeFunctionData({
            abi: erc4626Abi,
            functionName: "redeem",
            args: [initialPosition.shares, accountAddress, accountAddress],
          })
        : encodeFunctionData({
            abi: erc4626Abi,
            functionName: "withdraw",
            args: [withdrawAmount, accountAddress, accountAddress],
          }),
    }),
  };

  const transactionRequests: TransactionRequest[] = shouldUnwrap
    ? withdrawAndUnwrapTransactionRequests({ withdrawRequest, wrappedNativeAssetAddress, accountAddress })
    : [withdrawRequest];

  return {
    chainId: client.chain.id,
    transactionRequests,
    signatureRequests: [],
    positionChange: {
      balance: {
        before: initialPosition.assets,
        after: isFullWithdraw ? 0n : initialPosition.assets - withdrawAmount, // Ideally this is computed from simulation results. But, eth_simulateV1 is not yet supported on all chains
      },
    },
  };
}
