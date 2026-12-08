import "dotenv/config";
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com";
const TARGET_CHAIN = "solana";
const REQUEST_TIMEOUT = 15_000;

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

async function fetchPairsForTokens(tokenAddresses) {
  if (tokenAddresses.length === 0) {
    return [];
  }

  if (tokenAddresses.length > 30) {
    throw new Error("DexScreener accepts at most 30 token addresses.");
  }

  const url =
    `${DEXSCREENER_API}/tokens/v1/${TARGET_CHAIN}/` + tokenAddresses.join(",");

  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  if (!response.ok) {
    throw new Error(
      `DexScreener returned ${response.status} ${response.statusText}`,
    );
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error("Unexpected response format from DexScreener.");
  }

  return data.filter(
    (pair) =>
      pair.chainId === TARGET_CHAIN &&
      typeof pair.pairAddress === "string" &&
      pair.pairAddress.length > 0,
  );
}

async function main() {
  console.log("======================================");
  console.log("Comparing DexScreener Pair Endpoints");
  console.log("======================================\n");

  // 1. خواندن اطلاعات Pairهای مورد بررسی از دیتابیس
  const { data: storedPairs, error } = await supabase
    .from("pairs")
    .select("pair_address, dex_id, base_token_address, quote_token_address")
    .eq("chain_id", TARGET_CHAIN)
    .in("pair_address", MISSING_PAIR_ADDRESSES);

  if (error) {
    throw new Error(`Supabase query failed: ${error.message}`);
  }

  if (storedPairs.length === 0) {
    console.log("No matching pairs found in Supabase.");
    return;
  }

  console.log(`Pairs found in Supabase: ${storedPairs.length}`);

  // 2. استخراج آدرس‌های یکتای توکن‌های پایه و مقابل
  const tokenAddresses = [
    ...new Set(
      storedPairs
        .flatMap((pair) => [pair.base_token_address, pair.quote_token_address])
        .filter((address) => typeof address === "string" && address.length > 0),
    ),
  ];

  console.log(`Unique token addresses: ${tokenAddresses.length}`);

  // 3. دریافت Pairها از endpoint گروهی
  const returnedPairs = await fetchPairsForTokens(tokenAddresses);

  const returnedByAddress = new Map(
    returnedPairs.map((pair) => [pair.pairAddress, pair]),
  );

  console.log(`Pairs returned by tokens/v1: ${returnedPairs.length}`);

  // 4. مقایسه با آدرس‌های ذخیره‌شده
  let foundCount = 0;
  let missingCount = 0;

  console.log("\n======================================");
  console.log("Comparison Results");
  console.log("======================================");

  for (const storedPair of storedPairs) {
    const returnedPair = returnedByAddress.get(storedPair.pair_address);

    if (returnedPair) {
      foundCount++;

      console.log("\nFOUND:", storedPair.pair_address);
      console.log("Stored DEX:", storedPair.dex_id);
      console.log("Returned DEX:", returnedPair.dexId);
      console.log("Price USD:", returnedPair.priceUsd ?? null);
      console.log("Liquidity USD:", returnedPair.liquidity?.usd ?? null);
    } else {
      missingCount++;

      console.log("\nNOT FOUND:", storedPair.pair_address);
      console.log("Stored DEX:", storedPair.dex_id);
      console.log("Base token:", storedPair.base_token_address);
      console.log("Quote token:", storedPair.quote_token_address);
    }
  }

  console.log("\n======================================");
  console.log("Final Summary");
  console.log("======================================");
  console.log(`Pairs checked: ${storedPairs.length}`);
  console.log(`Found by tokens/v1: ${foundCount}`);
  console.log(`Not found by tokens/v1: ${missingCount}`);
}

main().catch((error) => {
  console.error("\nDiagnostic failed:", error.message);

  if (error.cause) {
    console.error("Underlying cause:", error.cause);
  }

  process.exitCode = 1;
});
