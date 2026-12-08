import "dotenv/config";
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com";
const TARGET_CHAIN = "solana";

const REQUEST_TIMEOUT = 15_000;
const REQUEST_DELAY = 150;

// تعداد Pairهایی که در هر درخواست به Supabase ذخیره می‌کنیم.
const UPSERT_BATCH_SIZE = 100;

const SAVE_MAX_RETRIES = 3;
const SAVE_RETRY_BASE_DELAY = 1000;

/**
 * دریافت فهرست توکن‌ها از Supabase
 */
async function fetchTokens() {
  console.log("Fetching tokens from Supabase...");

  const { data, error } = await supabase
    .from("tokens")
    .select("chain_id, token_address")
    .eq("chain_id", TARGET_CHAIN);

  if (error) {
    throw new Error(`Failed to fetch tokens: ${error.message}`);
  }

  console.log(`Found ${data.length} Solana tokens in database.`);

  return data;
}

/**
 * دریافت Pairهای مربوط به یک توکن از DexScreener
 */
async function fetchTokenPairs(tokenAddress) {
  const url =
    `${DEXSCREENER_API}/token-pairs/v1/` + `${TARGET_CHAIN}/${tokenAddress}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
  });

  if (!response.ok) {
    throw new Error(
      `DexScreener returned ${response.status} for ${tokenAddress}`,
    );
  }

  const data = await response.json();

  if (!Array.isArray(data)) {
    throw new Error(`Unexpected response format for token ${tokenAddress}`);
  }

  return data.filter(
    (pair) =>
      pair.chainId === TARGET_CHAIN &&
      typeof pair.pairAddress === "string" &&
      pair.pairAddress.length > 0 &&
      typeof pair.baseToken?.address === "string" &&
      typeof pair.quoteToken?.address === "string",
  );
}

/**
 * Pair بدون dexId معتبر در جدول pairs ذخیره نمی‌شود،
 * چون ستون dex_id در دیتابیس NOT NULL است و یک ردیف نامعتبر
 * کل دسته (batch) را رد می‌کند.
 */
function hasValidDexId(pair) {
  return typeof pair.dexId === "string" && pair.dexId.length > 0;
}

/**
 * تبدیل اطلاعات Pair به ساختار جدول pairs
 *
 * seenAt: زمان شروع اجرای کل collector.
 * last_seen_at یعنی «آخرین باری که یک پاسخ موفق token-pairs
 * این Pair را فهرست کرده است». first_seen_at در payload نیست و
 * مقدار اولیه آن در دیتابیس دست‌نخورده می‌ماند.
 */
function normalizePair(pair, seenAt) {
  const createdAt =
    typeof pair.pairCreatedAt === "number" &&
    Number.isFinite(pair.pairCreatedAt)
      ? new Date(pair.pairCreatedAt)
      : null;

  const validCreatedAt =
    createdAt && !Number.isNaN(createdAt.getTime())
      ? createdAt.toISOString()
      : null;

  return {
    chain_id: pair.chainId,
    pair_address: pair.pairAddress,
    dex_id: pair.dexId,

    base_token_address: pair.baseToken?.address ?? null,
    quote_token_address: pair.quoteToken?.address ?? null,

    pair_created_at: validCreatedAt,
    pair_url: pair.url ?? null,
    last_seen_at: seenAt,
  };
}

/**
 * محاسبه آمار کیفیت داده روی Pairهای یکتا (بعد از حذف تکراری‌ها).
 */
function getPairDataStats(pairs) {
  let pairsWithUsdPrice = 0;
  let pairsWithLiquidity = 0;
  let pairsWithVolume24h = 0;

  for (const pair of pairs) {
    const priceUsd = Number(pair.priceUsd);
    const liquidityUsd = Number(pair.liquidity?.usd);
    const volume24h = Number(pair.volume?.h24);

    if (pair.priceUsd != null && Number.isFinite(priceUsd) && priceUsd > 0) {
      pairsWithUsdPrice++;
    }

    if (
      pair.liquidity?.usd != null &&
      Number.isFinite(liquidityUsd) &&
      liquidityUsd > 0
    ) {
      pairsWithLiquidity++;
    }

    if (
      pair.volume?.h24 != null &&
      Number.isFinite(volume24h) &&
      volume24h > 0
    ) {
      pairsWithVolume24h++;
    }
  }

  return { pairsWithUsdPrice, pairsWithLiquidity, pairsWithVolume24h };
}

/**
 * به‌روزرسانی نام و نماد توکن‌ها از اطلاعات Pair
 */
async function updateTokenMetadata(pairs) {
  const tokenMetadata = new Map();

  for (const pair of pairs) {
    const tokens = [
      {
        address: pair.baseToken?.address,
        name: pair.baseToken?.name,
        symbol: pair.baseToken?.symbol,
      },
      {
        address: pair.quoteToken?.address,
        name: pair.quoteToken?.name,
        symbol: pair.quoteToken?.symbol,
      },
    ];

    for (const token of tokens) {
      if (!token.address) continue;

      const name =
        typeof token.name === "string" && token.name.trim()
          ? token.name.trim()
          : null;

      const symbol =
        typeof token.symbol === "string" && token.symbol.trim()
          ? token.symbol.trim()
          : null;

      if (!name && !symbol) continue;

      const existing = tokenMetadata.get(token.address) ?? {};

      tokenMetadata.set(token.address, {
        name: name ?? existing.name ?? null,
        symbol: symbol ?? existing.symbol ?? null,
      });
    }
  }

  let updatedCount = 0;
  let failedCount = 0;

  for (const [tokenAddress, metadata] of tokenMetadata) {
    const updates = {};

    if (metadata.name) updates.name = metadata.name;
    if (metadata.symbol) updates.symbol = metadata.symbol;

    const { error } = await supabase
      .from("tokens")
      .update(updates)
      .eq("chain_id", TARGET_CHAIN)
      .eq("token_address", tokenAddress);

    if (error) {
      failedCount++;
      console.error(
        `Failed to update token metadata for ${tokenAddress}: ${error.message}`,
      );
      continue;
    }

    updatedCount++;
  }

  console.log(`Token metadata updates completed: ${updatedCount}`);
  console.log(`Token metadata update failures: ${failedCount}`);
}

/**
 * ذخیره یا به‌روزرسانی Pairها در Supabase
 *
 * شکست یک دسته مانع پردازش دسته‌های بعدی نمی‌شود.
 * دسته‌های ناموفق شمرده و گزارش می‌شوند.
 * 
 
 */


function isRetryableError(error) {
  const status = Number(error?.status);

  if (status === 429 || status >= 500) {
    return true;
  }

  const message = String(error?.message ?? "").toLowerCase();

  return [
    "fetch failed",
    "network",
    "timeout",
    "timed out",
    "socket",
    "econnreset",
    "econnrefused",
    "etimedout",
    "aborted",
    "temporarily unavailable",
  ].some((text) => message.includes(text));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}



async function savePairs(pairs) {
  const result = {
    savedCount: 0,
    failedBatches: 0,
    failedPairs: 0,
    retryCount: 0,
  };

  if (pairs.length === 0) {
    console.log("No pairs to save.");
    return result;
  }

  const totalBatches = Math.ceil(pairs.length / UPSERT_BATCH_SIZE);

  for (
    let start = 0, batchIndex = 1;
    start < pairs.length;
    start += UPSERT_BATCH_SIZE, batchIndex++
  ) {
    const batch = pairs.slice(start, start + UPSERT_BATCH_SIZE);

    let saved = false;

    for (let attempt = 0; attempt <= SAVE_MAX_RETRIES; attempt++) {
      try {
        const { data, error } = await supabase
          .from("pairs")
          .upsert(batch, {
            onConflict: "chain_id,pair_address",
          })
          .select("chain_id, pair_address");

        if (error) {
          throw error;
        }

        if (!Array.isArray(data) || data.length !== batch.length) {
          throw new Error(
            `Unexpected response: expected ${batch.length} rows, received ${data?.length ?? 0}`,
          );
        }

        result.savedCount += data.length;
        saved = true;

        console.log(
          `Batch ${batchIndex}/${totalBatches} saved successfully. ` +
            `Total confirmed: ${result.savedCount}/${pairs.length}`,
        );

        break;
      } catch (error) {
        const retryable = isRetryableError(error);
        const retriesLeft = SAVE_MAX_RETRIES - attempt;

        if (!retryable || retriesLeft <= 0) {
          console.error(
            `Batch ${batchIndex}/${totalBatches} failed permanently:`,
            error?.message ?? String(error),
          );
          break;
        }

        result.retryCount++;

        const delay =
          SAVE_RETRY_BASE_DELAY * Math.pow(2, attempt) +
          Math.floor(Math.random() * 500);

        console.warn(
          `Batch ${batchIndex}/${totalBatches} failed. ` +
            `Retry ${attempt + 1}/${SAVE_MAX_RETRIES} in ${delay}ms. ` +
            `Reason: ${error?.message ?? String(error)}`,
        );

        await sleep(delay);
      }
    }

    if (!saved) {
      result.failedBatches++;
      result.failedPairs += batch.length;
    }
  }

  console.log("\nSave operation summary:");
  console.log(`Confirmed saved pairs: ${result.savedCount}`);
  console.log(`Failed batches: ${result.failedBatches}`);
  console.log(`Failed pairs: ${result.failedPairs}`);
  console.log(`Retry attempts: ${result.retryCount}`);

  return result;
}



/**
 * اجرای اصلی Pair Collector
 */
async function main() {
  // یک زمان واحد برای last_seen_at همه Pairهای این اجرا.
  const runStartedAt = new Date().toISOString();

  console.log("================================");
  console.log("Crypto Pump Scanner - Pair Collector");
  console.log("================================\n");

  const tokens = await fetchTokens();

  if (tokens.length === 0) {
    console.log("No tokens found. Nothing to collect.");
    return;
  }

  // کلید هر Pair ترکیبی از شبکه و آدرس آن است.
  // چون ممکن است یک Pair از چند توکن کشف شود،
  // باید قبل از upsert تکراری‌ها حذف شوند.
  const uniquePairs = new Map();
  const invalidPairKeys = new Set();

  let successfulTokens = 0;
  let failedTokens = 0;
  let tokensWithPairs = 0;

  for (const [index, token] of tokens.entries()) {
    const { token_address: tokenAddress } = token;

    console.log(
      `\n[${index + 1}/${tokens.length}] Fetching pairs for ${tokenAddress}`,
    );

    try {
      const pairs = await fetchTokenPairs(tokenAddress);

      successfulTokens++;

      if (pairs.length > 0) {
        tokensWithPairs++;
      }

      console.log(`Found ${pairs.length} Solana pairs.`);

      for (const pair of pairs) {
        const key = `${pair.chainId}:${pair.pairAddress}`;

        if (!hasValidDexId(pair)) {
          invalidPairKeys.add(key);
          continue;
        }

        // در صورت مشاهده دوباره یک Pair، اطلاعات آخرین پاسخ را نگه می‌داریم.
        uniquePairs.set(key, pair);
      }
    } catch (error) {
      failedTokens++;

      console.error(`Failed: ${error.message}`);
    }

    // مکث کوتاه بین درخواست‌ها
    if (index < tokens.length - 1) {
      await new Promise((resolve) => setTimeout(resolve, REQUEST_DELAY));
    }
  }

  // آمار فقط روی Pairهای یکتا و معتبر محاسبه می‌شود.
  const { pairsWithUsdPrice, pairsWithLiquidity, pairsWithVolume24h } =
    getPairDataStats(uniquePairs.values());

  console.log("\n================================");
  console.log("Collection summary");
  console.log("================================");

  console.log(`Total tokens: ${tokens.length}`);
  console.log(`Successful token requests: ${successfulTokens}`);
  console.log(`Failed token requests: ${failedTokens}`);
  console.log(`Tokens with pairs: ${tokensWithPairs}`);
  console.log(`Unique pairs discovered: ${uniquePairs.size}`);
  console.log(`Skipped pairs without dexId: ${invalidPairKeys.size}`);

  console.log("\nPair data quality (unique pairs):");

  console.log(`Pairs with USD price: ${pairsWithUsdPrice}`);

  console.log(`Pairs with liquidity: ${pairsWithLiquidity}`);

  console.log(`Pairs with 24h volume: ${pairsWithVolume24h}`);

  const normalizedPairs = [...uniquePairs.values()].map((pair) =>
    normalizePair(pair, runStartedAt),
  );

  console.log("\nSaving pairs to Supabase...");

  const saveResult = await savePairs(normalizedPairs);

  console.log("\nUpdating token metadata...");

  await updateTokenMetadata([...uniquePairs.values()]);

  console.log("\n================================");
  console.log("Pair collection completed");
  console.log(`Run started at: ${runStartedAt}`);
  console.log(`Pairs saved or updated: ${saveResult.savedCount}`);
  console.log(`Failed save batches: ${saveResult.failedBatches}`);
  console.log(`Pairs not saved (failed batches): ${saveResult.failedPairs}`);
  console.log("================================");

  if (failedTokens > 0) {
    console.log(`Warning: ${failedTokens} token requests failed.`);
  }

  if (saveResult.failedBatches > 0) {
    console.log(`Warning: ${saveResult.failedBatches} save batches failed.`);
  }

  // مشخص می‌کنیم اجرا کامل نبوده تا بعداً بتوان آن را
  // در یک زمان‌بند یا فرایند خودکار تشخیص داد.
  if (failedTokens > 0 || saveResult.failedBatches > 0) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\nPair Collector failed:", error.message);
  process.exitCode = 1;
});
