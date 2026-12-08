import fs from "node:fs";

// Read-only. Reads missing-classification.json (created by classify-missing.js)
// and, for rows in TOKEN_HAS_OTHER_PAIRS, lists the token's current pairs.

const API = "https://api.dexscreener.com";
const CHAIN = "solana";
const TIMEOUT = 15_000;
const DELAY = 300;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const rows = JSON.parse(
  fs.readFileSync("missing-classification.json", "utf8"),
).filter((row) => row.category === "TOKEN_HAS_OTHER_PAIRS");

const tokens = [...new Set(rows.map((row) => row.base_token_address))];

console.log(`Run time: ${new Date().toISOString()}`);
console.log(`Rows to inspect: ${rows.length}, unique tokens: ${tokens.length}`);

const pairsByToken = new Map();

for (const [index, token] of tokens.entries()) {
  try {
    const response = await fetch(`${API}/token-pairs/v1/${CHAIN}/${token}`, {
      signal: AbortSignal.timeout(TIMEOUT),
    });

    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.json();

    pairsByToken.set(token, Array.isArray(body) ? body : []);
  } catch (error) {
    console.error(`Token request failed (${token}): ${error.message}`);
    pairsByToken.set(token, null);
  }

  if (index < tokens.length - 1) await sleep(DELAY);
}

let migrationLike = 0;
const perStoredDex = {};

for (const row of rows) {
  const others = pairsByToken.get(row.base_token_address);

  if (!others) continue;

  const storedTime = Date.parse(row.pair_created_at);

  const differentDex = others.some((pair) => pair.dexId !== row.dex_id);
  const newer = others.some(
    (pair) =>
      typeof pair.pairCreatedAt === "number" && pair.pairCreatedAt > storedTime,
  );

  const looksMigrated = differentDex && newer;

  if (looksMigrated) migrationLike++;

  perStoredDex[row.dex_id] ??= { total: 0, migrationLike: 0 };
  perStoredDex[row.dex_id].total++;
  if (looksMigrated) perStoredDex[row.dex_id].migrationLike++;

  console.log(
    `\nSTORED ${row.pair_address} dex=${row.dex_id} created=${row.pair_created_at}`,
  );
  console.log(`  looksMigrated=${looksMigrated}`);

  for (const pair of others) {
    const created =
      typeof pair.pairCreatedAt === "number"
        ? new Date(pair.pairCreatedAt).toISOString()
        : "n/a";

    console.log(
      `  -> ${pair.dexId} ${pair.pairAddress} created=${created} ` +
        `liq=${pair.liquidity?.usd ?? "n/a"}`,
    );
  }
}

console.log("\n=== Summary ===");
console.log(`Rows: ${rows.length}`);
console.log(`Look migrated (different dex AND newer pair): ${migrationLike}`);
console.log(JSON.stringify(perStoredDex));
