import "dotenv/config";

const RPC_URL =
  process.env.SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";

const PAIR = "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL";

async function main() {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getAccountInfo",
      params: [
        PAIR,
        {
          encoding: "base64",
          commitment: "confirmed",
        },
      ],
    }),
  });

  const body = await response.json();

  if (!response.ok || body.error) {
    throw new Error(JSON.stringify(body.error ?? body));
  }

  const account = body.result?.value;

  if (!account) {
    console.log("Account not found.");
    return;
  }

  const data = Buffer.from(account.data[0], "base64");

  console.log({
    address: PAIR,
    owner: account.owner,
    executable: account.executable,
    lamports: account.lamports,
    dataLength: data.length,
    rentEpoch: account.rentEpoch,
    rawDataHex: data.toString("hex"),
    rawDataBase64: account.data[0],
  });
}

main().catch((error) => {
  console.error("Inspection failed:", error.message);
  process.exitCode = 1;
});
