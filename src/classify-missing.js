import "dotenv/config";
import fs from "node:fs";
import { supabase } from "./supabase.js";

// Read-only diagnostic. Writes nothing to Supabase.
// Reproduces the collector's batch step, then classifies every address that
// the batch endpoint did not return by asking token-pairs/v1 for its base token.

const API = "https://api.dexscreener.com";
const CHAIN = "solana";
const BATCH_SIZE = 30;
const TIMEOUT = 15_000;
const DELAY = 300;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} for ${url}`);
  }

  return response.json();
}

function extractPairs(body) {
  if (Array.isArray(body)) return body;

  return [
    ...(Array.isArray(body?.pairs) ? body.pairs : []),
    ...(body?.pair ? [body.pair] : []),
  ];
}

async function fetchStored() {
  const rows = [];
  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("pairs")
      .select("pair_address, dex_id, base_token_address, pair_created_at")
      .eq("chain_id", CHAIN)
      .order("pair_address")
      .range(from, from + 999);

    if (error) throw new Error(`Supabase query failed: ${error.message}`);

    rows.push(...data);

    if (data.length < 1000) break;

    from += 1000;
  }

  return rows;
}

async function main() {
  console.log(`Run time: ${new Date().toISOString()}`);

  const stored = await fetchStored();
  console.log(`Stored pairs: ${stored.length}`);

  // 1. Same batch logic as the collector.
  const found = new Set();
  let failedBatches = 0;

  for (let start = 0; start < stored.length; start += BATCH_SIZE) {
    const batch = stored.slice(start, start + BATCH_SIZE);
    const url =
      `${API}/latest/dex/pairs/${CHAIN}/` +
      batch.map((row) => row.pair_address).join(",");

    try {
      const body = await getJson(url);

      for (const pair of extractPairs(body)) {
        if (pair?.chainId === CHAIN) found.add(pair.pairAddress);
      }
    } catch (error) {
      failedBatches++;
      console.error(`Batch failed: ${error.message}`);
    }

    await sleep(DELAY);
  }

  const missing = stored.filter((row) => !found.has(row.pair_address));

  console.log(`Returned by batch endpoint: ${found.size}`);
  console.log(`Failed batches: ${failedBatches}`);
  console.log(`Missing: ${missing.length}`);

  // 2. One token-pairs request per unique base token of the missing pairs.
  const tokens = [
    ...new Set(missing.map((row) => row.base_token_address).filter(Boolean)),
  ];

  console.log(`Unique base tokens to check: ${tokens.length}`);

  const pairsByToken = new Map();

  for (const [index, token] of tokens.entries()) {
    try {
      const body = await getJson(`${API}/token-pairs/v1/${CHAIN}/${token}`);

      pairsByToken.set(
        token,
        new Set(extractPairs(body).map((pair) => pair.pairAddress)),
      );
    } catch (error) {
      console.error(`Token request failed (${token}): ${error.message}`);
      pairsByToken.set(token, null);
    }

    if (index < tokens.length - 1) await sleep(DELAY);
  }

  // 3. Classify.
  const rows = missing.map((row) => {
    const set = pairsByToken.get(row.base_token_address);

    let category;

    if (!row.base_token_address) category = "NO_BASE_TOKEN";
    else if (set === null) category = "TOKEN_REQUEST_FAILED";
    else if (set.size === 0) category = "TOKEN_HAS_NO_PAIRS";
    else if (set.has(row.pair_address)) category = "LISTED_BY_TOKEN_ONLY";
    else category = "TOKEN_HAS_OTHER_PAIRS";

    return { ...row, category };
  });

  const byCategory = new Map();

  for (const row of rows) {
    const list = byCategory.get(row.category) ?? [];
    list.push(row);
    byCategory.set(row.category, list);
  }

  console.log("\n=== Categories ===");

  for (const [category, list] of byCategory) {
    const dates = list
      .map((row) => row.pair_created_at)
      .filter(Boolean)
      .sort();

    const perDex = {};

    for (const row of list) {
      perDex[row.dex_id] = (perDex[row.dex_id] ?? 0) + 1;
    }

    console.log(`\n${category}: ${list.length}`);
    console.log(`  by dex: ${JSON.stringify(perDex)}`);
    console.log(
      `  created range: ${dates[0] ?? "n/a"} -> ${dates.at(-1) ?? "n/a"}`,
    );
  }

  const inconsistent = byCategory.get("LISTED_BY_TOKEN_ONLY") ?? [];

  console.log(
    `\n=== LISTED_BY_TOKEN_ONLY (${inconsistent.length}) ` +
      "- token-pairs lists them, pairs endpoint does not ===",
  );

  for (const row of inconsistent) {
    console.log(`${row.pair_address}  dex=${row.dex_id}`);
  }

  fs.writeFileSync(
    "missing-classification.json",
    JSON.stringify(rows, null, 2),
    "utf8",
  );

  console.log("\nDetails saved to missing-classification.json");
}

main().catch((error) => {
  console.error("Classification failed:", error.message);
  process.exitCode = 1;
});
