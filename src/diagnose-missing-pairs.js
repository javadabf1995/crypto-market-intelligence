
import dotenv from "dotenv";
dotenv.config();
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com";
const TARGET_CHAIN = "solana";

const REQUEST_TIMEOUT = 20_000;
const REQUEST_DELAY = 400;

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

/**
 * اجرای درخواست HTTP و بررسی وضعیت پاسخ.
 */
async function requestJson(url) {
  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  const status = response.status;

  if (!response.ok) {
    throw new Error(`HTTP ${status} ${response.statusText}`);
  }

  const data = await response.json();

  return { status, data };
}

/**
 * دریافت اطلاعات Pair از دیتابیس محلی.
 */
async function getStoredPairs() {
  const { data, error } = await supabase
    .from("pairs")
    .select(
      "pair_address, dex_id, base_token_address, quote_token_address",
    )
    .eq("chain_id", TARGET_CHAIN)
    .in("pair_address", MISSING_PAIR_ADDRESSES);

  if (error) {
    throw new Error(
      `Failed to fetch stored pairs: ${error.message}`,
    );
  }

  return data;
}

/**
 * بررسی مستقیم آدرس Pair در DexScreener.
 */
async function checkDirectPair(pairAddress) {
  const url =
    `${DEXSCREENER_API}/latest/dex/pairs/` +
    `${TARGET_CHAIN}/${pairAddress}`;

  try {
    const { status, data } = await requestJson(url);

    const pairs = Array.isArray(data?.pairs)
      ? data.pairs
      : [];

    const exactPair = pairs.find(
      (pair) =>
        pair.chainId === TARGET_CHAIN &&
        pair.pairAddress === pairAddress,
    );

    return {
      status,
      found: Boolean(exactPair),
      pair: exactPair ?? null,
      error: null,
    };
  } catch (error) {
    return {
      status: null,
      found: false,
      pair: null,
      error: error.message,
    };
  }
}

/**
 * بررسی اینکه آیا Pair در فهرست Pairهای توکن پایه وجود دارد.
 */
async function checkBaseTokenPairs(tokenAddress, pairAddress) {
  if (!tokenAddress) {
    return {
      status: null,
      found: false,
      pairCount: 0,
      pair: null,
      error: "Base token address is missing in Supabase.",
    };
  }

  const url =
    `${DEXSCREENER_API}/token-pairs/v1/` +
    `${TARGET_CHAIN}/${tokenAddress}`;

  try {
    const { status, data } = await requestJson(url);

    if (!Array.isArray(data)) {
      return {
        status,
        found: false,
        pairCount: 0,
        pair: null,
        error: "Unexpected token-pairs response format.",
      };
    }

    const solanaPairs = data.filter(
      (pair) => pair.chainId === TARGET_CHAIN,
    );

    const exactPair = solanaPairs.find(
      (pair) => pair.pairAddress === pairAddress,
    );

    return {
      status,
      found: Boolean(exactPair),
      pairCount: solanaPairs.length,
      pair: exactPair ?? null,
      error: null,
    };
  } catch (error) {
    return {
      status: null,
      found: false,
      pairCount: 0,
      pair: null,
      error: error.message,
    };
  }
}

/**
 * نمایش خلاصه اطلاعات Pair پیدا‌شده.
 */
function describePair(pair) {
  if (!pair) {
    return "None";
  }

  return [
    `DEX=${pair.dexId ?? "unknown"}`,
    `BASE=${pair.baseToken?.symbol ?? "unknown"}`,
    `QUOTE=${pair.quoteToken?.symbol ?? "unknown"}`,
    `PRICE=${pair.priceUsd ?? "unknown"}`,
    `LIQUIDITY=${pair.liquidity?.usd ?? "unknown"}`,
    `URL=${pair.url ?? "unknown"}`,
  ].join(" | ");
}

async function main() {
  console.log("================================");
  console.log("Missing Pairs Diagnostic");
  console.log("================================\n");

  const storedPairs = await getStoredPairs();

  const storedByAddress = new Map(
    storedPairs.map((pair) => [
      pair.pair_address,
      pair,
    ]),
  );

  const results = [];

  for (const [index, pairAddress] of
    MISSING_PAIR_ADDRESSES.entries()) {
    console.log(
      `\n[${index + 1}/${MISSING_PAIR_ADDRESSES.length}] ${pairAddress}`,
    );

    const storedPair = storedByAddress.get(pairAddress);

    if (!storedPair) {
      console.log("Database record: NOT FOUND");

      results.push({
        pairAddress,
        databaseRecord: false,
        directFound: false,
        tokenEndpointFound: false,
        error: "Pair not found in Supabase.",
      });

      continue;
    }

    console.log(`DEX in database: ${storedPair.dex_id ?? "unknown"}`);
    console.log(
      `Base token: ${storedPair.base_token_address ?? "unknown"}`,
    );

    // 1. بررسی Endpoint مستقیم Pair
    const direct = await checkDirectPair(pairAddress);

    console.log("\nDirect Pair Endpoint:");

    if (direct.error) {
      console.log(`ERROR: ${direct.error}`);
    } else {
      console.log(`HTTP: ${direct.status}`);
      console.log(`Exact pair found: ${direct.found}`);
      console.log(`Pair details: ${describePair(direct.pair)}`);
    }

    await sleep(REQUEST_DELAY);

    // 2. بررسی Endpoint توکن پایه
    const tokenResult = await checkBaseTokenPairs(
      storedPair.base_token_address,
      pairAddress,
    );

    console.log("\nBase Token Pairs Endpoint:");

    if (tokenResult.error) {
      console.log(`ERROR: ${tokenResult.error}`);
    } else {
      console.log(`HTTP: ${tokenResult.status}`);
      console.log(`Solana pairs returned: ${tokenResult.pairCount}`);
      console.log(`Exact pair found: ${tokenResult.found}`);
      console.log(`Pair details: ${describePair(tokenResult.pair)}`);
    }

    results.push({
      pairAddress,
      databaseRecord: true,
      dexInDatabase: storedPair.dex_id,
      baseTokenAddress: storedPair.base_token_address,
      directStatus: direct.status,
      directFound: direct.found,
      directError: direct.error,
      tokenEndpointStatus: tokenResult.status,
      tokenEndpointPairCount: tokenResult.pairCount,
      tokenEndpointFound: tokenResult.found,
      tokenEndpointError: tokenResult.error,
    });

    await sleep(REQUEST_DELAY);
  }

  console.log("\n================================");
  console.log("FINAL DIAGNOSTIC SUMMARY");
  console.log("================================");

  console.table(
    results.map((result) => ({
      pair: result.pairAddress,
      inDatabase: result.databaseRecord,
      directFound: result.directFound,
      tokenEndpointFound: result.tokenEndpointFound,
      directError: result.directError ?? "",
      tokenError: result.tokenEndpointError ?? "",
    })),
  );

  const directFound = results.filter(
    (result) => result.directFound,
  ).length;

  const tokenEndpointFound = results.filter(
    (result) => result.tokenEndpointFound,
  ).length;

  console.log(`\nTotal examined: ${results.length}`);
  console.log(`Found via direct endpoint: ${directFound}`);
  console.log(`Found via token endpoint: ${tokenEndpointFound}`);
}

main().catch((error) => {
  console.error("\nDiagnostic failed:", error.message);
  process.exitCode = 1;
});
