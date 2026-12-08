
import "dotenv/config";
import { supabase } from "./supabase.js";

const RPC_URL = "https://api.mainnet-beta.solana.com";
const TARGET_CHAIN = "solana";
const REQUEST_DELAY = 300;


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
  "CWaqATHLbtvox5DjXkfopg6xVBSQF7HTgFSQF7HTgFS9tW69cymX",
  "DFTPsRUz2EWhFYHr3f1RZRFVv2cS4ne3mHStHwjf9WDk",
  "Dxn99Pf1HF96dsX6uUcAsHr9yM8X3RPbH1GrMCbhGjy8",
  "FNUb2QzRxx8gwDQvnsQ2Zwz8PjHEbLd6MinrgYx4vHLu",
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function rpc(method, params) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error(`RPC HTTP ${response.status}`);
  }

  const body = await response.json();

  if (body.error) {
    throw new Error(JSON.stringify(body.error));
  }

  return body.result;
}

async function main() {
  const { data: pairs, error } = await supabase
    .from("pairs")
    .select("pair_address, dex_id, pair_created_at")
    .eq("chain_id", TARGET_CHAIN)
    .in("pair_address", MISSING_PAIR_ADDRESSES);

  if (error) {
    throw new Error(error.message);
  }

  if (!pairs?.length) {
    console.log("No pairs found.");
    return;
  }

  console.log(`Pairs to inspect: ${pairs.length}`);

  for (const [index, pair] of pairs.entries()) {
    console.log(`\n[${index + 1}/${pairs.length}] ${pair.pair_address}`);
    console.log(`DEX: ${pair.dex_id}`);
    console.log(`Created at (database): ${pair.pair_created_at}`);

    try {
      const signatures = await rpc("getSignaturesForAddress", [
        pair.pair_address,
        { limit: 5, commitment: "confirmed" },
      ]);

      if (signatures.length === 0) {
        console.log("Recent signatures: none returned");
      } else {
        console.log(`Signatures returned: ${signatures.length}`);

        for (const signature of signatures) {
          console.log({
            signature: signature.signature,
            blockTime: signature.blockTime
              ? new Date(signature.blockTime * 1000).toISOString()
              : null,
            error: signature.err,
            confirmationStatus: signature.confirmationStatus,
          });
        }
      }
    } catch (error) {
      console.error(`RPC request failed: ${error.message}`);
    }

    if (index < pairs.length - 1) {
      await sleep(REQUEST_DELAY);
    }
  }
}

main().catch((error) => {
  console.error("Diagnostic failed:", error.message);
  process.exitCode = 1;
});
