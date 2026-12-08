import "dotenv/config";
import { supabase } from "./supabase.js";

const DEXSCREENER_API = "https://api.dexscreener.com";
const TARGET_CHAIN = "solana";

const REQUEST_TIMEOUT = 15_000;
const REQUEST_DELAY = 250;

const PAIRS_PER_REQUEST = 30;
const INSERT_BATCH_SIZE = 10;
const DATABASE_PAGE_SIZE = 1000;
const MAX_INSERT_ATTEMPTS = 3;

// تنظیمات تلاش مجدد برای درخواست‌های DexScreener (فقط کل دسته)
const MAX_FETCH_ATTEMPTS = 4;
const BACKOFF_BASE_DELAY = 1_000;
const BACKOFF_MAX_DELAY = 30_000;

// سقف انتظار بر اساس هدر Retry-After
const MAX_RETRY_AFTER = 60_000;

// سقف مکث بین دسته‌ها پس از دریافت 429
const MAX_REQUEST_PACE = 5_000;

/**
 * دلیل‌هایی که یک Pair در خروجی اجرا نیامده است.
 *
 * API_OMITTED: درخواست موفق بود (HTTP 200 و ساختار معتبر)،
 *   اما API این Pair را در پاسخ نیاورد.
 * بقیه: کل درخواست دسته‌ای شکست خورده است.
 */
const MISSING_REASON = {
  API_OMITTED: "API_OMITTED",
  INVALID_RESPONSE: "INVALID_RESPONSE",
  RATE_LIMITED: "RATE_LIMITED",
  SERVER_ERROR: "SERVER_ERROR",
  CLIENT_ERROR: "CLIENT_ERROR",
  TIMEOUT: "TIMEOUT",
  NETWORK_ERROR: "NETWORK_ERROR",
  UNEXPECTED_ERROR: "UNEXPECTED_ERROR",
};

// خطاهایی که احتمالاً گذرا هستند و تلاش مجدد دارند.
// CLIENT_ERROR (مثلاً 400) و UNEXPECTED_ERROR تکرار نمی‌شوند.
const RETRYABLE_REASONS = new Set([
  MISSING_REASON.RATE_LIMITED,
  MISSING_REASON.SERVER_ERROR,
  MISSING_REASON.TIMEOUT,
  MISSING_REASON.NETWORK_ERROR,
  MISSING_REASON.INVALID_RESPONSE,
]);

/**
 * خطای دسته‌بندی‌شده درخواست DexScreener
 */
class FetchError extends Error {
  constructor(
    message,
    reason,
    { status = null, retryAfterMs = 0, cause = undefined } = {},
  ) {
    super(message, { cause });

    this.name = "FetchError";
    this.reason = reason;
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

/**
 * مکث برای کاهش فشار روی API و دیتابیس.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * محاسبه تأخیر تلاش مجدد: backoff نمایی با jitter.
 *
 * نیمی از تأخیر ثابت و نیمی تصادفی است (equal jitter).
 * اگر سرور Retry-After فرستاده باشد، تأخیر هیچ‌وقت کمتر از آن نمی‌شود.
 */
function computeBackoffDelay(attempt, retryAfterMs = 0) {
  const exponential = Math.min(
    BACKOFF_MAX_DELAY,
    BACKOFF_BASE_DELAY * 2 ** (attempt - 1),
  );

  const jittered = exponential / 2 + Math.random() * (exponential / 2);

  return Math.max(jittered, retryAfterMs);
}

/**
 * تبدیل هدر Retry-After (ثانیه یا تاریخ HTTP) به میلی‌ثانیه.
 * مقدار نامعتبر یا نبودن هدر به 0 تبدیل می‌شود.
 */
function parseRetryAfter(value) {
  if (!value) {
    return 0;
  }

  const seconds = Number(value);

  if (Number.isFinite(seconds)) {
    return Math.min(Math.max(seconds, 0) * 1000, MAX_RETRY_AFTER);
  }

  const date = Date.parse(value);

  if (Number.isNaN(date)) {
    return 0;
  }

  return Math.min(Math.max(date - Date.now(), 0), MAX_RETRY_AFTER);
}

/**
 * دسته‌بندی کد وضعیت HTTP ناموفق.
 */
function classifyHttpStatus(status) {
  if (status === 429) return MISSING_REASON.RATE_LIMITED;
  if (status === 408) return MISSING_REASON.TIMEOUT;
  if (status >= 500) return MISSING_REASON.SERVER_ERROR;

  return MISSING_REASON.CLIENT_ERROR;
}

function isTimeoutError(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

/**
 * تبدیل مقدار به عدد معتبر.
 * اگر مقدار ناموجود یا نامعتبر باشد، null برمی‌گرداند.
 */
function toNumberOrNull(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

/**
 * دریافت تمام Pairهای ثبت‌شده در Supabase.
 * صفحه‌بندی برای پشتیبانی از تعداد زیاد رکوردها.
 */
async function fetchStoredPairs() {
  console.log("Fetching stored pairs from Supabase...");

  const allPairs = [];
  let from = 0;

  while (true) {
    const to = from + DATABASE_PAGE_SIZE - 1;

    const { data, error } = await supabase
      .from("pairs")
      .select(
        "chain_id, pair_address, dex_id, base_token_address, quote_token_address",
      )
      .eq("chain_id", TARGET_CHAIN)
      .order("pair_address")
      .range(from, to);

    if (error) {
      throw new Error(`Failed to fetch pairs from Supabase: ${error.message}`);
    }

    allPairs.push(...data);

    if (data.length < DATABASE_PAGE_SIZE) {
      break;
    }

    from += DATABASE_PAGE_SIZE;
  }

  console.log(`Found ${allPairs.length} stored pairs.`);

  return allPairs;
}

/**
 * یک درخواست دسته‌ای به DexScreener (بدون تلاش مجدد).
 *
 * اگر API پاسخ معتبر بدون Pair برگرداند، آرایه خالی می‌دهد.
 * هر شکست دسته‌بندی‌شده با FetchError پرتاب می‌شود:
 * خطای HTTP، 429، timeout، خطای شبکه و پاسخ با ساختار نامعتبر.
 *
 * ignoredCount: تعداد Pairهای برگشتی که نادیده گرفته شدند
 * (شبکه دیگر یا آدرسی که درخواست نشده بود).
 */
async function fetchPairSnapshots(pairAddresses) {
  if (pairAddresses.length === 0) {
    return { pairs: [], ignoredCount: 0 };
  }

  const requestedAddresses = new Set(pairAddresses);

  const url =
    `${DEXSCREENER_API}/latest/dex/pairs/` +
    `${TARGET_CHAIN}/${pairAddresses.join(",")}`;

  let response;

  try {
    response = await fetch(url, {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new FetchError(
        `Request timed out after ${REQUEST_TIMEOUT} ms`,
        MISSING_REASON.TIMEOUT,
        { cause: error },
      );
    }

    throw new FetchError(
      `Network error: ${error?.message ?? String(error)}`,
      MISSING_REASON.NETWORK_ERROR,
      { cause: error },
    );
  }

  if (!response.ok) {
    throw new FetchError(
      `DexScreener returned ${response.status} ${response.statusText}`,
      classifyHttpStatus(response.status),
      {
        status: response.status,
        retryAfterMs: parseRetryAfter(response.headers?.get("retry-after")),
      },
    );
  }

  let result;

  try {
    result = await response.json();
  } catch (error) {
    if (isTimeoutError(error)) {
      throw new FetchError(
        `Request timed out after ${REQUEST_TIMEOUT} ms`,
        MISSING_REASON.TIMEOUT,
        { cause: error },
      );
    }

    if (error instanceof SyntaxError) {
      throw new FetchError(
        "Response body is not valid JSON.",
        MISSING_REASON.INVALID_RESPONSE,
        { cause: error },
      );
    }

    throw new FetchError(
      `Network error while reading response: ${error?.message ?? String(error)}`,
      MISSING_REASON.NETWORK_ERROR,
      { cause: error },
    );
  }

  const hasExpectedKeys =
    result !== null &&
    typeof result === "object" &&
    ("pairs" in result || "pair" in result);

  // «پیدا نشد» با pairs: null نشان داده می‌شود و معتبر است.
  const pairsAreValid =
    hasExpectedKeys && (result.pairs == null || Array.isArray(result.pairs));

  if (!pairsAreValid) {
    throw new FetchError(
      "Unexpected response format from DexScreener.",
      MISSING_REASON.INVALID_RESPONSE,
    );
  }

  const returnedPairs = [
    ...(Array.isArray(result.pairs) ? result.pairs : []),
    ...(result.pair ? [result.pair] : []),
  ];

  const pairsByAddress = new Map();
  let ignoredCount = 0;

  for (const pair of returnedPairs) {
    if (
      pair?.chainId !== TARGET_CHAIN ||
      typeof pair.pairAddress !== "string" ||
      !requestedAddresses.has(pair.pairAddress)
    ) {
      ignoredCount++;
      continue;
    }

    pairsByAddress.set(pair.pairAddress, pair);
  }

  return { pairs: [...pairsByAddress.values()], ignoredCount };
}

/**
 * درخواست یک دسته با تلاش مجدد (کل دسته، نه تک‌تک آدرس‌ها).
 *
 * هیچ‌وقت خطا پرتاب نمی‌کند؛ نتیجه همیشه یک شیء است:
 * { ok: true, pairs, capturedAt, ... } یا { ok: false, reason, ... }
 *
 * capturedAt لحظه‌ای است که پاسخ موفق همین دسته دریافت و پردازش شده است.
 */
async function fetchBatchWithRetry(batch) {
  let rateLimitHits = 0;

  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    try {
      const { pairs, ignoredCount } = await fetchPairSnapshots(batch);

      return {
        ok: true,
        pairs,
        ignoredCount,
        attempts: attempt,
        rateLimitHits,
        capturedAt: new Date().toISOString(),
      };
    } catch (caughtError) {
      const error =
        caughtError instanceof FetchError
          ? caughtError
          : new FetchError(
              `Unexpected error: ${caughtError?.message ?? String(caughtError)}`,
              MISSING_REASON.UNEXPECTED_ERROR,
              { cause: caughtError },
            );

      if (error.reason === MISSING_REASON.RATE_LIMITED) {
        rateLimitHits++;
      }

      const retryable = RETRYABLE_REASONS.has(error.reason);
      const isLastAttempt = attempt === MAX_FETCH_ATTEMPTS;

      console.error(
        `Attempt ${attempt}/${MAX_FETCH_ATTEMPTS} failed ` +
          `[${error.reason}]: ${error.message}`,
      );

      if (!retryable || isLastAttempt) {
        return {
          ok: false,
          reason: error.reason,
          status: error.status,
          message: error.message,
          attempts: attempt,
          rateLimitHits,
        };
      }

      const delay = computeBackoffDelay(attempt, error.retryAfterMs);

      console.log(`Retrying this batch in ${(delay / 1000).toFixed(1)} seconds...`);

      await sleep(delay);
    }
  }

  // این نقطه با منطق بالا قابل دسترسی نیست؛ برای اطمینان نگه داشته شده است.
  return {
    ok: false,
    reason: MISSING_REASON.UNEXPECTED_ERROR,
    status: null,
    message: "Retry loop ended unexpectedly.",
    attempts: MAX_FETCH_ATTEMPTS,
    rateLimitHits,
  };
}

/**
 * استخراج تعداد خرید و فروش از ساختار transactions.
 */
function getTransactionCount(pair, interval, type) {
  return toNumberOrNull(pair.txns?.[interval]?.[type]);
}

/**
 * تبدیل پاسخ DexScreener به ساختار جدول pair_snapshots.
 */
function normalizeSnapshot(pair, capturedAt) {
  return {
    chain_id: pair.chainId,
    pair_address: pair.pairAddress,
    captured_at: capturedAt,

    price_usd: toNumberOrNull(pair.priceUsd),
    price_native: toNumberOrNull(pair.priceNative),
    liquidity_usd: toNumberOrNull(pair.liquidity?.usd),

    volume_m5: toNumberOrNull(pair.volume?.m5),
    volume_h1: toNumberOrNull(pair.volume?.h1),
    volume_h6: toNumberOrNull(pair.volume?.h6),
    volume_h24: toNumberOrNull(pair.volume?.h24),

    buys_m5: getTransactionCount(pair, "m5", "buys"),
    sells_m5: getTransactionCount(pair, "m5", "sells"),

    buys_h1: getTransactionCount(pair, "h1", "buys"),
    sells_h1: getTransactionCount(pair, "h1", "sells"),

    buys_h6: getTransactionCount(pair, "h6", "buys"),
    sells_h6: getTransactionCount(pair, "h6", "sells"),

    buys_h24: getTransactionCount(pair, "h24", "buys"),
    sells_h24: getTransactionCount(pair, "h24", "sells"),

    price_change_m5: toNumberOrNull(pair.priceChange?.m5),
    price_change_h1: toNumberOrNull(pair.priceChange?.h1),
    price_change_h6: toNumberOrNull(pair.priceChange?.h6),
    price_change_h24: toNumberOrNull(pair.priceChange?.h24),

    market_cap: toNumberOrNull(pair.marketCap),
    fdv: toNumberOrNull(pair.fdv),

    raw_data: pair,
  };
}

/**
 * ذخیره Snapshotها در Supabase.
 *
 * برای جلوگیری از تکرار یک مشاهده از کلید یکتای زیر استفاده می‌شود:
 * chain_id, pair_address, captured_at
 *
 * شمارنده insertedCount فقط تعداد ردیف‌هایی را می‌شمارد که
 * Supabase واقعاً در پاسخ برگردانده است.
 */
async function insertSnapshots(snapshots) {
  if (snapshots.length === 0) {
    console.log("No snapshots to insert.");

    return {
      insertedCount: 0,
      skippedCount: 0,
      failedBatches: 0,
    };
  }

  let insertedCount = 0;
  let skippedCount = 0;
  let failedBatches = 0;

  for (
    let start = 0;
    start < snapshots.length;
    start += INSERT_BATCH_SIZE
  ) {
    const batch = snapshots.slice(start, start + INSERT_BATCH_SIZE);

    let succeeded = false;

    for (let attempt = 1; attempt <= MAX_INSERT_ATTEMPTS; attempt++) {
      try {
        const { data, error } = await supabase
          .from("pair_snapshots")
          .upsert(batch, {
            onConflict: "chain_id,pair_address,captured_at",
            ignoreDuplicates: true,
          })
          .select("id");

        if (error) {
          throw error;
        }

        const actualInserted = data?.length ?? 0;

        insertedCount += actualInserted;
        skippedCount += batch.length - actualInserted;

        succeeded = true;

        console.log(
          `Processed ${Math.min(
            start + batch.length,
            snapshots.length,
          )} of ${snapshots.length} snapshots.`,
        );

        break;
      } catch (error) {
        const message = error?.message ?? String(error);

        const retryable =
          /fetch failed|network|timeout|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN/i.test(
            message,
          );

        console.error(
          `Batch starting at ${start}, attempt ${attempt}/${MAX_INSERT_ATTEMPTS} failed:`,
          message,
        );

        if (error?.cause) {
          console.error("Underlying cause:", error.cause);
        }

        if (!retryable || attempt === MAX_INSERT_ATTEMPTS) {
          break;
        }

        const delay = computeBackoffDelay(attempt);

        console.log(`Retrying in ${(delay / 1000).toFixed(1)} seconds...`);

        await sleep(delay);
      }
    }

    if (!succeeded) {
      failedBatches++;
    }

    if (start + INSERT_BATCH_SIZE < snapshots.length) {
      await sleep(300);
    }
  }

  console.log("\nDatabase write summary:");
  console.log(`Rows inserted: ${insertedCount}`);
  console.log(`Duplicate rows skipped: ${skippedCount}`);
  console.log(`Failed batches: ${failedBatches}`);

  return {
    insertedCount,
    skippedCount,
    failedBatches,
  };
}

/**
 * محاسبه آمار داده‌های بازار روی Pairهای یکتا.
 */
function getMarketDataStats(snapshots) {
  return {
    pairsWithPrice: snapshots.filter((snapshot) => snapshot.price_usd !== null)
      .length,

    pairsWithLiquidity: snapshots.filter(
      (snapshot) => snapshot.liquidity_usd !== null,
    ).length,

    pairsWithVolume: snapshots.filter(
      (snapshot) => snapshot.volume_h24 !== null,
    ).length,
  };
}

/**
 * اجرای اصلی Snapshot Collector.
 */
async function main() {
  console.log("================================");
  console.log("Crypto Pump Scanner - Snapshots Collector");
  console.log("================================\n");

  // 1. دریافت Pairها از دیتابیس
  const storedPairs = await fetchStoredPairs();

  if (storedPairs.length === 0) {
    console.log("No stored pairs found. Nothing to collect.");
    return;
  }

  // 2. حذف آدرس‌های خالی و تکراری
  const uniquePairAddresses = [
    ...new Set(
      storedPairs
        .filter(
          (pair) =>
            pair.chain_id === TARGET_CHAIN &&
            typeof pair.pair_address === "string" &&
            pair.pair_address.length > 0,
        )
        .map((pair) => pair.pair_address),
    ),
  ];

  console.log(
    `Unique pair addresses to collect: ${uniquePairAddresses.length}`,
  );

  const pairMetadataByAddress = new Map(
    storedPairs
      .filter(
        (pair) =>
          pair.chain_id === TARGET_CHAIN &&
          typeof pair.pair_address === "string" &&
          pair.pair_address.length > 0,
      )
      .map((pair) => [pair.pair_address, pair]),
  );

  // کلید Map آدرس Pair است تا داده تکراری ذخیره نشود.
  // هر مشاهده زمان ثبت مخصوص دسته خودش را دارد.
  const observationsByAddress = new Map();

  // دلیل نیامدن هر Pair: آدرس -> یکی از MISSING_REASON
  const missingReasons = new Map();

  let successfulRequests = 0;
  let failedRequests = 0;
  let batchesNeedingRetry = 0;
  let rateLimitResponses = 0;
  let ignoredPairsCount = 0;

  // مکث بین دسته‌ها؛ پس از 429 افزایش و پس از موفقیت کم می‌شود.
  let requestPace = REQUEST_DELAY;

  // 3. دریافت Pairها به‌صورت دسته‌ای
  for (
    let start = 0;
    start < uniquePairAddresses.length;
    start += PAIRS_PER_REQUEST
  ) {
    const batch = uniquePairAddresses.slice(start, start + PAIRS_PER_REQUEST);

    console.log(
      `\nFetching pairs ${start + 1}-${start + batch.length} ` +
        `of ${uniquePairAddresses.length}...`,
    );

    const outcome = await fetchBatchWithRetry(batch);

    rateLimitResponses += outcome.rateLimitHits;

    if (outcome.rateLimitHits > 0) {
      requestPace = Math.min(requestPace * 2, MAX_REQUEST_PACE);
    } else {
      requestPace = Math.max(REQUEST_DELAY, Math.round(requestPace * 0.75));
    }

    if (outcome.ok) {
      successfulRequests++;

      if (outcome.attempts > 1) {
        batchesNeedingRetry++;
      }

      ignoredPairsCount += outcome.ignoredCount;

      const returnedAddresses = new Set(
        outcome.pairs.map((pair) => pair.pairAddress),
      );

      for (const pair of outcome.pairs) {
        observationsByAddress.set(pair.pairAddress, {
          pair,
          capturedAt: outcome.capturedAt,
        });
      }

      let omittedInBatch = 0;

      for (const address of batch) {
        if (!returnedAddresses.has(address)) {
          missingReasons.set(address, MISSING_REASON.API_OMITTED);
          omittedInBatch++;
        }
      }

      console.log(`Requested pairs: ${batch.length}`);
      console.log(`Received pairs: ${outcome.pairs.length}`);
      console.log(`Omitted by API: ${omittedInBatch}`);
      console.log(`Captured at: ${outcome.capturedAt}`);
    } else {
      failedRequests++;

      console.error(
        `Batch failed after ${outcome.attempts} attempt(s) ` +
          `[${outcome.reason}]: ${outcome.message}`,
      );

      for (const address of batch) {
        missingReasons.set(address, outcome.reason);
      }
    }

    if (start + PAIRS_PER_REQUEST < uniquePairAddresses.length) {
      await sleep(requestPace);
    }
  }

  // 4. تبدیل Pairهای یکتا به Snapshot
  const snapshots = [...observationsByAddress.values()].map(
    ({ pair, capturedAt }) => normalizeSnapshot(pair, capturedAt),
  );

  const { pairsWithPrice, pairsWithLiquidity, pairsWithVolume } =
    getMarketDataStats(snapshots);

  const distinctCapturedAt = new Set(
    snapshots.map((snapshot) => snapshot.captured_at),
  ).size;

  // 5. گزارش جمع‌آوری
  console.log("\n================================");
  console.log("Snapshot collection summary");
  console.log("================================");

  console.log(`Stored pairs: ${uniquePairAddresses.length}`);
  console.log(`Successful batch requests: ${successfulRequests}`);
  console.log(`Failed batch requests: ${failedRequests}`);
  console.log(`Batches that needed a retry: ${batchesNeedingRetry}`);
  console.log(`HTTP 429 responses received: ${rateLimitResponses}`);
  console.log(`Unique pairs returned: ${snapshots.length}`);
  console.log(`Distinct captured_at values: ${distinctCapturedAt}`);
  console.log(`Ignored pairs in responses: ${ignoredPairsCount}`);

  console.log(`Pairs not returned: ${missingReasons.size}`);

  // آمار پیدا نشدن به تفکیک دلیل و DEX
  const reasonCounts = {};
  const reasonsByDex = {};

  for (const [address, reason] of missingReasons) {
    const dexId = pairMetadataByAddress.get(address)?.dex_id ?? "unknown";

    reasonCounts[reason] = (reasonCounts[reason] ?? 0) + 1;

    reasonsByDex[dexId] ??= {};
    reasonsByDex[dexId][reason] = (reasonsByDex[dexId][reason] ?? 0) + 1;
  }

  if (missingReasons.size > 0) {
    console.log("\nPairs not returned, by reason:");
    console.table(
      Object.entries(reasonCounts).map(([reason, count]) => ({
        reason,
        count,
      })),
    );

    console.log("Pairs not returned, by DEX and reason:");
    console.table(
      Object.entries(reasonsByDex).map(([dex_id, counts]) => ({
        dex_id,
        ...counts,
      })),
    );

    console.log(
      "Note: pairs omitted by the API (API_OMITTED) are not retried; " +
        "only failed batches are retried.",
    );
  }

  console.log("\nAvailable market data:");
  console.log(`Pairs with USD price: ${pairsWithPrice}`);
  console.log(`Pairs with liquidity: ${pairsWithLiquidity}`);
  console.log(`Pairs with 24h volume: ${pairsWithVolume}`);

  // 6. ذخیره Snapshotها
  console.log("\nSaving snapshots to Supabase...");

  const writeResult = await insertSnapshots(snapshots);

  // 7. گزارش نهایی
  console.log("\n================================");
  console.log("Snapshot collection completed");
  console.log("================================");

  console.log(`Unique pairs requested: ${uniquePairAddresses.length}`);
  console.log(`Pairs returned by API: ${snapshots.length}`);
  console.log(`Snapshots inserted: ${writeResult.insertedCount}`);
  console.log(`Duplicate snapshots skipped: ${writeResult.skippedCount}`);
  console.log(`Failed database batches: ${writeResult.failedBatches}`);

  // خروج غیرصفر نشان می‌دهد اجرای کامل و بدون خطا نبوده است.
  // Pair پیدا نشده به‌تنهایی (API_OMITTED) خطای برنامه محسوب نمی‌شود؛
  // ممکن است API دیگر داده‌ای برای آن نداشته باشد.
  // شکست کل یک دسته پس از همه تلاش‌ها خطا محسوب می‌شود.
  const hasFailures = failedRequests > 0 || writeResult.failedBatches > 0;

  if (hasFailures) {
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\nSnapshots Collector failed:", error.message);

  if (error?.cause) {
    console.error("Underlying cause:", error.cause);
  }

  process.exitCode = 1;
});
