import { getChainAddresses } from "@morpho-org/blue-sdk";
import {
  type Address,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  erc20Abi,
  type Log,
  parseEther,
  type TransactionReceipt,
} from "viem";
import { describe, expect, test } from "vitest";
import { wrappedNativeAssetAbi } from "@/actions/abis/wrappedNativeAssetAbi";
import { withdrawAndUnwrapTransactionRequests } from "@/actions/erc4626/withdraw/helpers";
import { type TransactionRequest, UserFacingError } from "@/actions/types";

const wrappedNativeAssetAddress = getChainAddresses(1).wNative!;
const accountAddress: Address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const otherAddress: Address = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const otherToken: Address = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const withdrawRequest: TransactionRequest = {
  name: "Withdraw from vault",
  tx: () => ({ to: otherAddress, data: "0x1234" }),
};

function transferLog(token: Address, from: Address, to: Address, value: bigint) {
  return {
    address: token,
    topics: encodeEventTopics({ abi: erc20Abi, eventName: "Transfer", args: { from, to } }),
    data: encodeAbiParameters([{ type: "uint256" }], [value]),
  } as unknown as Log;
}

function receiptWithLogs(
  logs: Log[],
  { from = accountAddress, to = otherAddress }: { from?: Address; to?: Address } = {},
) {
  return { status: "success", from, to, logs } as unknown as TransactionReceipt;
}

function unwrapAmount(request: TransactionRequest) {
  const { args } = decodeFunctionData({ abi: wrappedNativeAssetAbi, data: request.tx().data });
  return args?.[0];
}

describe("withdrawAndUnwrapTransactionRequests", () => {
  test("unwraps exactly the wrapped native assets the withdraw paid to the account", () => {
    const [withdraw, unwrap] = withdrawAndUnwrapTransactionRequests({
      withdrawRequest,
      wrappedNativeAssetAddress,
      accountAddress,
    });
    expect(withdraw.tx()).toEqual(withdrawRequest.tx());
    expect(unwrap.tx).toThrow(UserFacingError);

    withdraw.onReceipt?.(
      receiptWithLogs([
        transferLog(wrappedNativeAssetAddress, otherAddress, otherAddress, parseEther("7")),
        transferLog(otherToken, otherAddress, accountAddress, parseEther("3")),
        transferLog(wrappedNativeAssetAddress, otherAddress, accountAddress, parseEther("1.5")),
      ]),
    );

    expect(unwrap.tx().to).toEqual(wrappedNativeAssetAddress);
    expect(unwrapAmount(unwrap)).toEqual(parseEther("1.5"));
  });

  test("does not unwrap when the receipt shows nothing paid to the account", () => {
    const [withdraw, unwrap] = withdrawAndUnwrapTransactionRequests({
      withdrawRequest,
      wrappedNativeAssetAddress,
      accountAddress,
    });
    withdraw.onReceipt?.(receiptWithLogs([transferLog(otherToken, otherAddress, accountAddress, parseEther("3"))]));

    expect(unwrap.tx).toThrow(UserFacingError);
  });

  test("does not unwrap from the receipt of a transaction that replaced the withdraw", () => {
    const payout = [transferLog(wrappedNativeAssetAddress, otherAddress, accountAddress, parseEther("1.5"))];
    for (const receipt of [
      receiptWithLogs(payout, { to: otherToken }),
      receiptWithLogs(payout, { from: otherAddress }),
      receiptWithLogs(payout, { to: null as unknown as Address }),
    ]) {
      const [withdraw, unwrap] = withdrawAndUnwrapTransactionRequests({
        withdrawRequest,
        wrappedNativeAssetAddress,
        accountAddress,
      });
      withdraw.onReceipt?.(receipt);

      expect(unwrap.tx).toThrow(UserFacingError);
    }
  });
});
