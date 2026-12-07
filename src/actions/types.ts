import type {
  Address,
  Chain,
  Client,
  Hex,
  TransactionReceipt,
  Transport,
  TransactionRequest as ViemTransactionRequest,
} from "viem";

export type SignatureRequirementFunction = (client: Client) => Promise<unknown>;

export type ClientWithChain = Client<Transport, Chain>;

export class UserFacingError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UserFacingError";
  }
}

interface ActionMetadata {
  name: string;
}

export interface SignatureRequest extends ActionMetadata {
  sign: SignatureRequirementFunction;
}

export interface TransactionRequest extends ActionMetadata {
  tx: () => ViemTransactionRequest & {
    to: Address;
    data: Hex;
  };
  // Called with the receipt once this transaction succeeds, before the next request's tx() is built
  onReceipt?: (receipt: TransactionReceipt) => void;
}

export type Action = {
  chainId: number;
  signatureRequests: SignatureRequest[];
  transactionRequests: TransactionRequest[];
};

export type VaultAction = Action & { positionChange: VaultPositionChange };

export type MarketAction = Action & { positionChange: MarketPositionChange };

export interface SimulatedValueChange<T> {
  before: T;
  after: T;
}

export type VaultPositionChange = {
  balance: SimulatedValueChange<bigint>;
};

export type MarketPositionChange = {
  collateral: SimulatedValueChange<bigint>;
  loan: SimulatedValueChange<bigint>;
  availableToBorrow: SimulatedValueChange<bigint>;
  ltv: SimulatedValueChange<bigint>;
};

export interface Erc4626SupplyActionParameters {
  readonly client: ClientWithChain;
  readonly vaultAddress: Address;
  readonly accountAddress: Address;
  readonly supplyAmount: bigint;
  /**
   * Allows wrapping native assets to cover underlying asset balance shortfall from supplyAmount.
   * Only relevant if the vault's underlying asset is the wrapped native asset.
   */
  readonly allowNativeAssetWrapping: boolean;
}

export interface Erc4626WithdrawActionParameters {
  readonly client: ClientWithChain;
  readonly vaultAddress: Address;
  readonly accountAddress: Address;
  /** Pass maxUint256 for entire position balance (leaving no dust) */
  readonly withdrawAmount: bigint;
  /**
   * If true, AND the vault underlying asset is the wrapped native asset, will unwrap the underlying asset to the native asset when withdrawing.
   * Does nothing if the vault underlying asset is not the wrapped native asset.
   */
  readonly unwrapNativeAssets: boolean;
}

export interface Position {
  shares: bigint;
  assets: bigint;
}
