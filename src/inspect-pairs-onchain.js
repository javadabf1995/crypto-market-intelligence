
import "dotenv/config";
import { supabase } from "./supabase.js";

const RPC_URL = "https://api.mainnet-beta.solana.com";

const TARGET_CHAIN = "solana";

const MISSING_PAIR_ADDRESSES = [
  "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL",
  "4NRTsTkmhRxB4eknP7A9enQH14rAzKq1bmsgfYADNDAA",
  "4wgytvzLhyBMbznYiznCmo8dp4Y9Bv3mDFBytjmBDdNd",
  "6jvwz2hgtKNJmQrAUYcXMk5eu1aUBycG1RYTkyj7d3n1",
  "8GR8FTK9R4wnXzjZ9wp9an5XhJbKMmuyp3k6eyYjWXeA",
  "8KRKypHjfPk6kLNrgJGsdBSKwW7h3kc6Vwy2DhDzxJzF",
  "936CgkAZr1NAocza5cyTjJ2wwRnNYhHzMABuD2KxHdY7",
  "9RYP5oi73jvxpYXEEyy59wLLPkPLg4CHQckrDucXp1hk",
  "AaqYX6S6DRn2QgdWH8NQPekpctuopzVB4W7DW4dFyAen",
  "CWaqATHLbtvox5DjXkfopg6xVBSQF7HTgFS9tW69cymX",
  "DFTPsRUz2EWhFYHr3f1RZRFVv2cS4ne3mHStHwjf9WDk",
  "Dxn99Pf1HF96dsX6uUcAsHr9yM8X3RPbH1GrMCbhGjy8",
  "FNUb2QzRxx8gwDQvnsQ2Zwz8PjHEbLd6MinrgYx4vHLu",
];

async function getAccounts(addresses) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "getMultipleAccounts",
      params: [
        addresses,
        {
          encoding: "base64",
          commitment: "confirmed",
        },
      ],
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(
      `RPC HTTP ${response.status}: ${response.statusText}`,
    );
  }

  const result = await response.json();

  if (result.error) {
    throw new Error(
      `RPC error: ${JSON.stringify(result.error)}`,
    );
  }

  if (!result.result?.value) {
    throw new Error("Unexpected RPC response format.");
  }

  return result.result.value;
}

async function main() {
  const { data: storedPairs, error } = await supabase
    .from("pairs")
    .select("pair_address, dex_id")
    .eq("chain_id", TARGET_CHAIN)
    .in("pair_address", MISSING_PAIR_ADDRESSES);

  if (error) {
    throw new Error(`Supabase error: ${error.message}`);
  }

  if (!storedPairs?.length) {
    console.log("No matching pairs found in Supabase.");
    return;
  }

  const addresses = storedPairs.map(
    (pair) => pair.pair_address,
  );

  console.log(`Pairs loaded from Supabase: ${addresses.length}`);
  console.log("Querying Solana RPC...\n");

  const accounts = await getAccounts(addresses);

  let existingCount = 0;
  let missingCount = 0;

  for (let index = 0; index < storedPairs.length; index++) {
    const pair = storedPairs[index];
    const account = accounts[index];

    console.log(`Pair: ${pair.pair_address}`);
    console.log(`DEX: ${pair.dex_id}`);

    if (!account) {
      missingCount++;
      console.log("On-chain account: NOT FOUND");
    } else {
      existingCount++;

      const dataLength = Buffer.from(
        account.data[0],
        "base64",
      ).length;

      console.log("On-chain account: FOUND");
      console.log(`Owner program: ${account.owner}`);
      console.log(`Lamports: ${account.lamports}`);
      console.log(`Data size: ${dataLength} bytes`);
      console.log(`Executable: ${account.executable}`);
    }

    console.log("--------------------------------------");
  }

  console.log("\n========== SUMMARY ==========");
  console.log(`Pairs checked: ${storedPairs.length}`);
  console.log(`Accounts found: ${existingCount}`);
  console.log(`Accounts not found: ${missingCount}`);
}

main().catch((error) => {
  console.error("Diagnostic failed:", error.message);
  process.exitCode = 1;
});
