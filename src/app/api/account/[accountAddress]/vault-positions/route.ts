import { getAddress, isAddress } from "viem";

import { getVaultPositions } from "@/modules/vault/data/getVaultPositions";

export async function GET(_request: Request, { params }: { params: Promise<{ accountAddress: string }> }) {
  const { accountAddress: rawAccountAddress } = await params;
  // Same acceptance as getAddress (any case, checksum not enforced): scanner junk gets a 400, not an unhandled 500.
  if (!isAddress(rawAccountAddress, { strict: false })) {
    return Response.json({ error: "Invalid address" }, { status: 400 });
  }
  const accountAddress = getAddress(rawAccountAddress);
  const vaultPositions = await getVaultPositions(accountAddress);
  return Response.json(vaultPositions);
}
