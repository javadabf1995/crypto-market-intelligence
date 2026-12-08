import "dotenv/config";
import { supabase } from "./supabase.js";

const API_BASE_URL = "https://api.dexscreener.com";

const PAIR_ADDRESSES = [
  "8KRKypHjfPk6kLNrgJGsdBSKwW7h3kc6Vwy2DhDzxJzF",
  "4NRTsTkmhRxB4eknP7A9enQH14rAzKq1bmsgfYADNDAA",
  "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL",
];

async function fetchPair(pairAddress) {
  const url =
    `${API_BASE_URL}/latest/dex/pairs/solana/` +
    encodeURIComponent(pairAddress);

  const response = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
  });

  const body = await response.json();

  return {
    status: response.status,
    body,
  };
}

async function main() {
  const { data: storedPairs, error } = await supabase
    .from("pairs")
    .select(
      "chain_id, pair_address, dex_id, base_token_address, quote_token_address, pair_created_at, pair_url",
    )
    .eq("chain_id", "solana")
    .in("pair_address", PAIR_ADDRESSES);

  if (error) {
    throw new Error(`Supabase query failed: ${error.message}`);
  }

  const storedByAddress = new Map(
    (storedPairs ?? []).map((pair) => [pair.pair_address, pair]),
  );

  for (const pairAddress of PAIR_ADDRESSES) {
    console.log(`\n${"=".repeat(70)}`);
    console.log(`PAIR: ${pairAddress}`);
    console.log("=".repeat(70));

    console.log("\nStored database record:");
    console.dir(storedByAddress.get(pairAddress) ?? null, {
      depth: null,
    });

    try {
      const result = await fetchPair(pairAddress);

      console.log("\nDexScreener raw response:");
      console.log(`HTTP: ${result.status}`);

      console.dir(result.body, {
        depth: null,
      });
    } catch (error) {
      console.error(`Request failed: ${error.message}`);
    }
  }
}

main().catch((error) => {
  console.error("Inspection failed:", error.message);
  process.exitCode = 1;
});
