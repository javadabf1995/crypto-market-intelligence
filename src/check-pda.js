import { PublicKey } from "@solana/web3.js";

const PROGRAM_ID = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

const STORED_PAIR = new PublicKey(
  "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL",
);

const TOKENS = [
  {
    role: "base_token",
    address: "97nzgceqsDgDD7zZTqQU1m5CDFWEdFRVJ1u7ZELVpump",
  },
  {
    role: "quote_token",
    address: "BTCk1ZAAGrbSq7e4L7mg8oiRKRqafkUbeLQpXeGq9BTC",
  },
];

for (const token of TOKENS) {
  const mint = new PublicKey(token.address);

  const [derivedAddress, bump] = await PublicKey.findProgramAddress(
    [Buffer.from("bonding-curve"), mint.toBytes()],
    PROGRAM_ID,
  );

  console.log({
    role: token.role,
    mint: token.address,
    derivedBondingCurve: derivedAddress.toBase58(),
    storedPair: STORED_PAIR.toBase58(),
    matches: derivedAddress.equals(STORED_PAIR),
    bump,
  });
}
