import {
  type Address,
  encodeFunctionData,
  erc20Abi,
  erc4626Abi,
  isAddressEqual,
  type Log,
  maxUint256,
  parseEventLogs,
  zeroAddress,
} from "viem";
import { multicall, readContract } from "viem/actions";
import { wrappedNativeAssetAbi } from "@/actions/abis/wrappedNativeAssetAbi";
import {
  type Erc4626WithdrawActionParameters,
  type Position,
  type TransactionRequest,
  UserFacingError,
} from "@/actions/types";

export function validateErc4626WithdrawParameters({
  vaultAddress,
  accountAddress,
  withdrawAmount,
}: {
  vaultAddress: Address;
  accountAddress: Address;
  withdrawAmount: bigint;
}) {
  if (withdrawAmount <= 0n) {
    throw new UserFacingError("Invalid input: Amount must be greater than 0.");
  }

  // Disallow maxUint256 also, since this has special handling in GA1
  if (withdrawAmount > maxUint256) {
    throw new UserFacingError("Invalid input: Amount must be less than or equal to maxUint256.");
  }

  if (
    isAddressEqual(accountAddress, zeroAddress) ||
    isAddressEqual(vaultAddress, zeroAddress) ||
    isAddressEqual(accountAddress, vaultAddress)
  ) {
    throw new UserFacingError("Invalid input: Account and vault addresses must be distinct and non-zero.");
  }
}

/**
 * Fetch data for erc4626 withdraw action.
 *
 * @param spender - The address which needs approval to redeem the users shares (if any).
 */
export async function fetchErc4626WithdrawData({
  client,
  vaultAddress,
  accountAddress,
  withdrawAmount,
  spender,
}: Omit<Erc4626WithdrawActionParameters, "unwrapNativeAssets"> & {
  spender?: Address;
}) {
  const [underlyingAssetAddress, initialPositionShares] = await multicall(client, {
    contracts: [
      {
        abi: erc4626Abi,
        address: vaultAddress,
        functionName: "asset",
        args: [],
      },
      {
        abi: erc4626Abi,
        address: vaultAddress,
        functionName: "balanceOf",
        args: [accountAddress],
      },
    ],
    allowFailure: false,
  });

  const [initialPositionAssets, allowance] = await multicall(client, {
    contracts: [
      {
        abi: erc4626Abi,
        address: vaultAddress,
        functionName: "previewRedeem",
        args: [initialPositionShares],
      },

      // Unused if spender is not provided
      {
        abi: erc20Abi,
        address: vaultAddress,
        functionName: "allowance",
        args: [accountAddress, spender ?? zeroAddress],
      },
    ],
    allowFailure: false,
  });

  let quotedSharesRedeemed = initialPositionShares;
  if (withdrawAmount !== maxUint256) {
    // Only call when not max withdraw to avoid failure here with maxUint256 withdraw amount
    quotedSharesRedeemed = await readContract(client, {
      abi: erc4626Abi,
      address: vaultAddress,
      functionName: "previewWithdraw",
      args: [withdrawAmount],
    });
  }

  return {
    underlyingAssetAddress,
    quotedSharesRedeemed,
    allowance: spender ? allowance : 0n,
    initialPosition: {
      shares: initialPositionShares,
      assets: initialPositionAssets,
    } satisfies Position,
  };
}

/**
 * Net amount of `tokenAddress` that `accountAddress` received in a transaction, from its Transfer logs.
 */
export function getNetTokenAmountReceived(logs: Log[], tokenAddress: Address, accountAddress: Address): bigint {
  return parseEventLogs({ abi: erc20Abi, eventName: "Transfer", logs })
    .filter((log) => isAddressEqual(log.address, tokenAddress))
    .reduce((net, { args: { from, to, value } }) => {
      if (isAddressEqual(to, accountAddress)) net += value;
      if (isAddressEqual(from, accountAddress)) net -= value;
      return net;
    }, 0n);
}

/**
 * Pairs the vault withdraw request with a request that unwraps exactly the wrapped native assets the withdraw paid to the account.
 *
 * The unwrap amount comes from the withdraw's own receipt, so a share price move between build and execution can't make it
 * revert or leave dust, and wrapped native assets already in the wallet are never unwrapped.
 * If that receipt is missing, isn't for the withdraw (sender or target differ), or shows nothing received, the unwrap request throws instead of guessing an amount,
 * and the withdrawn assets stay wrapped in the wallet.
 */
export function withdrawAndUnwrapTransactionRequests({
  withdrawRequest,
  wrappedNativeAssetAddress,
  accountAddress,
}: {
  withdrawRequest: TransactionRequest;
  wrappedNativeAssetAddress: Address;
  accountAddress: Address;
}): [TransactionRequest, TransactionRequest] {
  let receivedAmount: bigint | undefined;

  return [
    {
      ...withdrawRequest,
      onReceipt: (receipt) => {
        // A wallet can replace the withdraw with a different transaction under the same nonce and report that one's receipt
        const isWithdrawReceipt =
          receipt.to !== null &&
          isAddressEqual(receipt.to, withdrawRequest.tx().to) &&
          isAddressEqual(receipt.from, accountAddress);
        receivedAmount = isWithdrawReceipt
          ? getNetTokenAmountReceived(receipt.logs, wrappedNativeAssetAddress, accountAddress)
          : undefined;
      },
    },
    {
      name: "Unwrap native asset",
      tx: () => {
        if (receivedAmount === undefined || receivedAmount <= 0n) {
          throw new UserFacingError(
            "Couldn't read the withdrawn amount, so it stays in your wallet as the wrapped token. You can unwrap it from your wallet.",
          );
        }
        // wNative.withdraw uses msg.sender.transfer, which will revert if the caller is a contract without a payable fallback function
        return {
          to: wrappedNativeAssetAddress,
          data: encodeFunctionData({ abi: wrappedNativeAssetAbi, functionName: "withdraw", args: [receivedAmount] }),
        };
      },
    },
  ];
}
