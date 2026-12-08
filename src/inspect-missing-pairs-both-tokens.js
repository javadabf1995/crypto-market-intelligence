import "dotenv/config";
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com";
const TARGET_CHAIN = "solana";
const REQUEST_TIMEOUT = 15_000;
const REQUEST_DELAY = 250;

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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchTokenPairs(tokenAddress) {
  const url =
    `${DEXSCREENER_API}/token-pairs/v1/` + `${TARGET_CHAIN}/${tokenAddress}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText}`);
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error("Unexpected response format.");
  }

  return data.filter(
    (pair) =>
      pair.chainId === TARGET_CHAIN && typeof pair.pairAddress === "string",
  );
}

async function main() {
  const { data: storedPairs, error } = await supabase
    .from("pairs")
    .select("pair_address, dex_id, base_token_address, quote_token_address")
    .eq("chain_id", TARGET_CHAIN)
    .in("pair_address", MISSING_PAIR_ADDRESSES);

  if (error) {
    throw new Error(error.message);
  }

  if (!storedPairs?.length) {
    console.log("No matching pairs found in Supabase.");
    return;
  }

  // هر توکن فقط یک بار بررسی می‌شود.
  const tokenAddresses = [
    ...new Set(
      storedPairs
        .flatMap((pair) => [pair.base_token_address, pair.quote_token_address])
        .filter((address) => typeof address === "string" && address.length > 0),
    ),
  ];

  // برای هر توکن، آدرس دقیق Pairهای برگشتی را نگه می‌داریم.
  const pairsByToken = new Map();

  console.log(`Stored pairs: ${storedPairs.length}`);
  console.log(`Unique tokens to inspect: ${tokenAddresses.length}`);

  for (const [index, tokenAddress] of tokenAddresses.entries()) {
    console.log(`\n[${index + 1}/${tokenAddresses.length}] ${tokenAddress}`);

    try {
      const pairs = await fetchTokenPairs(tokenAddress);

      pairsByToken.set(
        tokenAddress,
        new Set(pairs.map((pair) => pair.pairAddress)),
      );

      console.log(`Pairs returned: ${pairs.length}`);
    } catch (error) {
      console.error(`Request failed: ${error.message}`);
      pairsByToken.set(tokenAddress, null);
    }

    if (index < tokenAddresses.length - 1) {
      await sleep(REQUEST_DELAY);
    }
  }

  let foundByBase = 0;
  let foundByQuote = 0;
  let foundByEither = 0;
  let foundByNeither = 0;

  console.log("\n======================================");
  console.log("Exact Pair Match Results");
  console.log("======================================");

  for (const pair of storedPairs) {
    const basePairs = pairsByToken.get(pair.base_token_address);
    const quotePairs = pairsByToken.get(pair.quote_token_address);

    const foundBase = basePairs?.has(pair.pair_address) ?? false;

    const foundQuote = quotePairs?.has(pair.pair_address) ?? false;

    console.log(`\nPair: ${pair.pair_address}`);
    console.log(`DEX in database: ${pair.dex_id}`);
    console.log(`Found via base token: ${foundBase}`);
    console.log(`Found via quote token: ${foundQuote}`);

    if (foundBase) foundByBase++;
    if (foundQuote) foundByQuote++;

    if (foundBase || foundQuote) {
      foundByEither++;
    } else {
      foundByNeither++;
    }
  }

  console.log("\n======================================");
  console.log("Summary");
  console.log("======================================");
  console.log(`Pairs checked: ${storedPairs.length}`);
  console.log(`Found via base token: ${foundByBase}`);
  console.log(`Found via quote token: ${foundByQuote}`);
  console.log(`Found via either token: ${foundByEither}`);
  console.log(`Found via neither token: ${foundByNeither}`);
}

main().catch((error) => {
  console.error("\nDiagnostic failed:", error.message);
  process.exitCode = 1;
});
