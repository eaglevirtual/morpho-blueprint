import { getAddress, isAddress } from "viem";

import { getMarketPositions } from "@/modules/market/data/getMarketPositions";

export async function GET(_request: Request, { params }: { params: Promise<{ accountAddress: string }> }) {
  const { accountAddress: rawAccountAddress } = await params;
  // Same acceptance as getAddress (any case, checksum not enforced): scanner junk gets a 400, not an unhandled 500.
  if (!isAddress(rawAccountAddress, { strict: false })) {
    return Response.json({ error: "Invalid address" }, { status: 400 });
  }
  const accountAddress = getAddress(rawAccountAddress);
  const marketPositions = await getMarketPositions(accountAddress);
  return Response.json(marketPositions);
}
