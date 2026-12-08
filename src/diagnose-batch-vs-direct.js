import "dotenv/config";
import { supabase } from "./supabase.js";

// Read-only diagnostic. It does not write to Supabase.
// Usage: node .\src\diagnose-batch-vs-direct.js [knownGoodPairAddress]

const API = "https://api.dexscreener.com";
const CHAIN = "solana";
const TIMEOUT = 15_000;
const DELAY = 400;

const KNOWN_GOOD =
  process.argv[2] ?? "DnmL7vYnNTACb8e6a4EpbeeeNDW8hwp1EvQZ4BWKCgjK";

// Addresses already reported missing by the collector (one per protocol type seen so far).
const KNOWN_MISSING = [
  "3g6tfFJ8vajBSye3KFHcC49v4bTDzgUETK32RncZw7LL",
  "4NRTsTkmhRxB4eknP7A9enQH14rAzKq1bmsgfYADNDAA",
  "8KRKypHjfPk6kLNrgJGsdBSKwW7h3kc6Vwy2DhDzxJzF",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Returns every pair object found in a response, whatever its shape. */
function extractPairs(body) {
  if (Array.isArray(body)) return body;

  return [
    ...(Array.isArray(body?.pairs) ? body.pairs : []),
    ...(body?.pair ? [body.pair] : []),
  ];
}

/** One HTTP request. Logs exact URL, status and response shape. */
async function probe(label, url) {
  console.log(`\n--- ${label}`);
  console.log(`URL:    ${url}`);

  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
  const text = await response.text();

  let body = null;

  try {
    body = JSON.parse(text);
  } catch (error) {
    console.log(`JSON parse error: ${error.message}`);
    console.log(`Body start: ${text.slice(0, 200)}`);
  }

  const pairs = extractPairs(body);
  const addresses = pairs.map((pair) => pair.pairAddress);

  console.log(`Status: ${response.status}`);
  console.log(
    `Shape:  ${
      Array.isArray(body)
        ? `array(${body.length})`
        : `object keys=[${Object.keys(body ?? {}).join(", ")}]`
    }`,
  );
  console.log(
    `pairs[] length: ${Array.isArray(body?.pairs) ? body.pairs.length : "n/a"}`,
  );
  console.log(`pair present:   ${Boolean(body?.pair)}`);
  console.log(`Returned pairAddress values (${addresses.length}):`);

  for (const address of addresses) console.log(`  ${address}`);

  return { status: response.status, addresses };
}

function match(addresses, target) {
  return {
    exact: addresses.includes(target),
    caseInsensitive: addresses.some(
      (address) => address.toLowerCase() === target.toLowerCase(),
    ),
  };
}

async function main() {
  console.log(`Run time: ${new Date().toISOString()}`);
  console.log(`Known-good address: ${KNOWN_GOOD}`);

  const targets = [KNOWN_GOOD, ...KNOWN_MISSING];

  // 1. Which of these addresses are actually stored?
  const { data, error } = await supabase
    .from("pairs")
    .select("pair_address, dex_id, base_token_address, pair_created_at")
    .eq("chain_id", CHAIN)
    .in("pair_address", targets);

  if (error) throw new Error(`Supabase query failed: ${error.message}`);

  const stored = new Map(data.map((row) => [row.pair_address, row]));

  console.log("\n=== Stored in Supabase? ===");
  for (const address of targets) {
    const row = stored.get(address);
    console.log(
      `${address} -> ${
        row ? `YES dex=${row.dex_id} created=${row.pair_created_at}` : "NO"
      }`,
    );
  }

  const results = new Map(targets.map((address) => [address, {}]));

  // 2. Batch request (same format the collector uses).
  const batch = await probe(
    "BATCH (known-good + known-missing)",
    `${API}/latest/dex/pairs/${CHAIN}/${targets.join(",")}`,
  );

  for (const address of targets) {
    results.get(address).batch = match(batch.addresses, address).exact;
  }

  // 3. Direct single request for each address.
  for (const address of targets) {
    await sleep(DELAY);

    const direct = await probe(
      `DIRECT ${address}`,
      `${API}/latest/dex/pairs/${CHAIN}/${address}`,
    );

    const result = match(direct.addresses, address);

    results.get(address).direct = result.exact;
    results.get(address).directCaseOnly =
      !result.exact && result.caseInsensitive;
  }

  // 4. Token-based lookup using the stored base token.
  for (const address of targets) {
    const row = stored.get(address);

    if (!row?.base_token_address) {
      results.get(address).viaToken = "no base token";
      continue;
    }

    await sleep(DELAY);

    const viaToken = await probe(
      `TOKEN-PAIRS for base token of ${address}`,
      `${API}/token-pairs/v1/${CHAIN}/${row.base_token_address}`,
    );

    results.get(address).viaToken = match(viaToken.addresses, address).exact;
  }

  console.log("\n=== SUMMARY ===");
  console.table(
    targets.map((address) => ({
      pair: address,
      dex: stored.get(address)?.dex_id ?? "-",
      inSupabase: stored.has(address),
      batchFound: results.get(address).batch,
      directFound: results.get(address).direct,
      caseOnlyMatch: results.get(address).directCaseOnly,
      tokenPairsFound: results.get(address).viaToken,
    })),
  );
}

main().catch((error) => {
  console.error("Diagnostic failed:", error.message);
  process.exitCode = 1;
});
