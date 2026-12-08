import "server-only";

import { cache } from "react";
import { createPublicClient, getAddress, http } from "viem";
import { mainnet } from "viem/chains";
import { redactError } from "@/common/utils/redactError";

// Default Chainalysis public sanctions oracle (stopped receiving updates in March 2026).
// Pinned to mainnet: the screening result is chain independent, so it is read here regardless of
// which chain the action being gated targets.
// Set SANCTIONS_ORACLE_ADDRESS to use another actively maintained isSanctioned(address) contract,
// or set EAGLE_VIRTUAL_SANCTIONS_ENABLED=true (or EAGLE_VIRTUAL_API_KEY) to use the opt-in HTTP
// check (OpenAPI 2.0.0: https://eaglevirtual.com/api#chainalysis-migration).
const DEFAULT_SANCTIONS_ORACLE_ADDRESS = getAddress("0x40C57923924B5c5c5455c48D93317139ADDaC8fb");
const DEFAULT_EAGLE_VIRTUAL_API_URL = "https://eaglevirtual.com";

const SANCTIONS_ORACLE_ABI = [
  {
    type: "function",
    name: "isSanctioned",
    stateMutability: "view",
    inputs: [{ name: "addr", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

// This gates the start of every transaction flow, so the read is kept short: two attempts of
// RPC_TIMEOUT_MS each, ~8s worst case.
const RPC_TIMEOUT_MS = 4_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function useEagleVirtualApi(): boolean {
  return Boolean(process.env.EAGLE_VIRTUAL_API_KEY?.trim() || process.env.EAGLE_VIRTUAL_SANCTIONS_ENABLED === "true");
}

function parseEagleVirtualSanctions(payload: unknown): boolean {
  if (!isPlainObject(payload)) {
    throw new Error("Unexpected sanctions response shape");
  }
  const sanctions = payload.sanctions;
  if (!isPlainObject(sanctions)) {
    throw new Error("Missing sanctions payload");
  }
  const { complete, status } = sanctions;
  if (complete !== true) {
    throw new Error("Sanctions status incomplete");
  }
  if (status === "SANCTIONED") return true;
  if (status === "NONE" || status === "UNSANCTIONED") return false;
  throw new Error("Unexpected sanctions status");
}

async function fetchEagleVirtualOnce(
  checksumAddress: string,
): Promise<{ retryable: boolean; result?: boolean; error?: Error }> {
  const baseUrl = (process.env.EAGLE_VIRTUAL_API_URL?.trim() || DEFAULT_EAGLE_VIRTUAL_API_URL).replace(/\/+$/, "");
  const apiKey = process.env.EAGLE_VIRTUAL_API_KEY?.trim();
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const response = await fetch(`${baseUrl}/v1/check/${encodeURIComponent(checksumAddress)}?only=sanctions`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
    });
    if (!response.ok) {
      const retryable = response.status === 429 || response.status >= 500;
      return { retryable, error: new Error(`Sanctions API HTTP ${response.status}`) };
    }
    const payload: unknown = await response.json();
    return { retryable: false, result: parseEagleVirtualSanctions(payload) };
  } catch (error) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    return { retryable: true, error: normalized };
  }
}

async function readEagleVirtualSanctions(checksumAddress: string): Promise<boolean> {
  const first = await fetchEagleVirtualOnce(checksumAddress);
  if (first.result !== undefined) return first.result;
  if (!first.retryable) throw first.error ?? new Error("Sanctions check failed");

  const second = await fetchEagleVirtualOnce(checksumAddress);
  if (second.result !== undefined) return second.result;
  throw second.error ?? new Error("Sanctions check failed");
}

// Read against the configured mainnet RPC URL directly rather than through the app's
// /api/rpc/[chainId] proxy: the proxy requires an Origin header, so it rejects server-to-server
// calls, and under the fail-closed semantics below that would block every transaction.
function getMainnetTransport() {
  const rpcUrl = process.env.MAINNET_RPC_URL_1;
  if (!rpcUrl) {
    throw new Error("No mainnet RPC URL configured");
  }
  // One retry: this read fails closed, so without it any transient blip would block a transaction.
  return http(rpcUrl, { timeout: RPC_TIMEOUT_MS, retryCount: 1 });
}

/**
 * Whether a wallet is sanctioned according to the configured sanctions source (by default the
 * mainnet `isSanctioned(address)` oracle, or the opt-in Eagle Virtual HTTP API when enabled).
 *
 * Fails closed: any failure — a malformed address, missing RPC configuration, or a provider error —
 * reports the wallet as sanctioned, since a screening result that cannot be established must not
 * let a transaction through.
 */
export const getWalletIsSanctioned = cache(async (address: string): Promise<boolean> => {
  try {
    const checksumAddress = getAddress(address);
    if (useEagleVirtualApi()) {
      return await readEagleVirtualSanctions(checksumAddress);
    }
    const oracleEnv = process.env.SANCTIONS_ORACLE_ADDRESS?.trim();
    const oracleAddress = oracleEnv ? getAddress(oracleEnv) : DEFAULT_SANCTIONS_ORACLE_ADDRESS;
    const client = createPublicClient({ chain: mainnet, transport: getMainnetTransport() });
    return await client.readContract({
      address: oracleAddress,
      abi: SANCTIONS_ORACLE_ABI,
      functionName: "isSanctioned",
      args: [checksumAddress],
    });
  } catch (error) {
    // Logged without the raw error object, which would embed the (possibly credential-bearing) RPC URL.
    console.error(`Unable to screen ${address} against the sanctions oracle, failing closed: ${redactError(error)}`);
    return true;
  }
});
