import "dotenv/config";
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com/token-boosts/latest/v1";

const TARGET_CHAIN = "solana";

/**
 * دریافت توکن‌های اخیراً Boost شده از DexScreener
 */
async function fetchCandidateTokens() {
  console.log("Fetching candidate tokens from DexScreener...");

  const response = await fetch(DEXSCREENER_API, {
    signal: AbortSignal.timeout(15_000),
  });

  if (!response.ok) {
    throw new Error(
      `DexScreener request failed: ${response.status} ${response.statusText}`,
    );
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error("Unexpected response format from DexScreener.");
  }

  const solanaTokens = data.filter(
    (token) =>
      token.chainId === TARGET_CHAIN &&
      typeof token.tokenAddress === "string" &&
      token.tokenAddress.length > 0,
  );

  // حذف آدرس‌های تکراری از فهرست
  const uniqueTokens = new Map();

  for (const token of solanaTokens) {
    uniqueTokens.set(token.tokenAddress, token);
  }

  const candidates = [...uniqueTokens.values()];

  console.log(`Received ${data.length} total candidates.`);
  console.log(`Found ${candidates.length} unique Solana tokens.`);

  return candidates;
}

/**
 * ذخیره یا به‌روزرسانی توکن‌ها در Supabase
 */
async function saveTokens(tokens) {
  if (tokens.length === 0) {
    console.log("No Solana tokens found.");
    return;
  }

  const rows = tokens.map((token) => ({
    chain_id: token.chainId,
    token_address: token.tokenAddress,
    last_seen_at: new Date().toISOString(),
  }));

  const { data, error } = await supabase
    .from("tokens")
    .upsert(rows, {
      onConflict: "chain_id,token_address",
    })
    .select("chain_id, token_address");

  if (error) {
    throw new Error(`Failed to save tokens: ${error.message}`);
  }

  console.log(`Successfully saved ${data.length} tokens.`);

  console.log("\nSaved token addresses:");

  for (const token of data) {
    console.log(`- ${token.token_address}`);
  }
}

/**
 * اجرای اصلی Collector
 */
async function main() {
  console.log("================================");
  console.log("Crypto Pump Scanner - Collector");
  console.log("================================\n");

  const tokens = await fetchCandidateTokens();

  await saveTokens(tokens);

  console.log("\nCollection completed successfully.");
}

main().catch((error) => {
  console.error("\nCollector failed:", error.message);
  process.exitCode = 1;
});
