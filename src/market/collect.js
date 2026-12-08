import "dotenv/config";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { fetchInstrumentCandles } from "./providers/index.js";
import { deduplicateCandles, validateCandle } from "./services/normalize.js";

const LOOKBACK = Number(process.env.MARKET_CANDLE_LOOKBACK || 500);
const DELAY = Number(process.env.MARKET_REQUEST_DELAY_MS || 300);
const CONCURRENCY = Math.max(
  1,
  Math.min(Number(process.env.MARKET_CONCURRENCY || 4), 5),
);

const RETRY_ATTEMPTS = 4;
const BATCH_SIZE = 500;
const REPORT_BATCH_SIZE = 250;

const PENDING_FILE = fileURLToPath(
  new URL("../../data/market-collect-pending.json", import.meta.url),
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isRetryable(error) {
  const message = `${error?.message || ""} ${error?.cause?.message || ""}`;

  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|timeout|UND_ERR|HTTP 408|HTTP 425|HTTP 429|HTTP 5\d\d/i.test(
    message,
  );
}

async function retry(label, operation) {
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt === RETRY_ATTEMPTS || !isRetryable(error)) {
        throw error;
      }

      const delay = Math.min(1000 * 2 ** (attempt - 1), 8000);

      console.warn(
        `${label}: retry ${attempt}/${RETRY_ATTEMPTS} in ${delay}ms: ${error.message}`,
      );

      await sleep(delay);
    }
  }
}

function buildInstrumentRow(instrument) {
  return {
    instrument_key: instrument.instrument_key,
    asset_class: instrument.asset_class,
    symbol: instrument.symbol,
    base_asset: instrument.base_asset ?? null,
    quote_asset: instrument.quote_asset ?? null,
    provider: instrument.provider,
    market_type: instrument.market_type ?? null,
    timeframe: instrument.timeframe,
    quote_currency: instrument.quote_currency ?? null,
    enabled: instrument.enabled,
    metadata: {
      ...(instrument.metadata ?? {}),
      notes: instrument.notes ?? instrument.metadata?.notes ?? null,
    },
  };
}

async function savePending(keys) {
  await mkdir(dirname(PENDING_FILE), { recursive: true });

  await writeFile(PENDING_FILE, JSON.stringify([...keys], null, 2), "utf8");
}

async function loadPending() {
  try {
    const content = await readFile(PENDING_FILE, "utf8");
    const keys = JSON.parse(content);

    if (!Array.isArray(keys)) {
      throw new Error("Pending file must contain an array.");
    }

    return new Set(keys);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Pending file not found. Run a normal collection first.");
    }

    throw error;
  }
}

// Register all instruments in a few bulk requests, not once per symbol.
async function registerInstruments(instruments) {
  const rows = instruments.map(buildInstrumentRow);

  for (let i = 0; i < rows.length; i += 250) {
    const batch = rows.slice(i, i + 250);

    await retry("Instrument registration", async () => {
      const { error } = await supabase
        .from("market_instruments")
        .upsert(batch, { onConflict: "instrument_key" });

      if (error) throw new Error(error.message);
    });

    console.log(
      `Registered instruments: ${Math.min(i + batch.length, rows.length)}/${rows.length}`,
    );
  }
}

async function saveCandles(rows, key) {
  let saved = 0;

  for (let i = 0; i < rows.length; i += BATCH_SIZE) {
    const batch = rows.slice(i, i + BATCH_SIZE);

    await retry(`${key} candle batch`, async () => {
      const { error } = await supabase.from("market_candles").upsert(batch, {
        onConflict: "instrument_key,timeframe,candle_open_at",
      });

      if (error) throw new Error(error.message);
    });

    saved += batch.length;
  }

  return saved;
}

async function processInstrument(instrument, runId) {
  const started = Date.now();
  const key = instrument.instrument_key;

  let fetchedCount = 0;
  let validCount = 0;
  let savedCount = 0;

  console.log(`\n[START] ${key}`);

  try {
    const fetched = await retry(`${key} provider request`, () =>
      fetchInstrumentCandles(instrument, LOOKBACK),
    );

    fetchedCount = fetched.length;

    const unique = deduplicateCandles(fetched);
    const valid = unique.filter((c) => validateCandle(c).length === 0);

    validCount = valid.length;

    if (!valid.length) {
      throw new Error("Provider returned no valid candles.");
    }

    savedCount = await saveCandles(valid, key);

    console.log(
      `[SUCCESS] ${key}: fetched=${fetchedCount}, valid=${validCount}, saved=${savedCount}`,
    );

    return {
      success: true,
      runRow: {
        run_id: runId,
        instrument_key: key,
        status: "success",
        fetched_count: fetchedCount,
        valid_count: validCount,
        saved_count: savedCount,
        duration_ms: Date.now() - started,
        error_message: null,
      },
    };
  } catch (error) {
    console.error(`[FAILED] ${key}: ${error.message}`);

    return {
      success: false,
      runRow: {
        run_id: runId,
        instrument_key: key,
        status: "failed",
        fetched_count: fetchedCount,
        valid_count: validCount,
        saved_count: savedCount,
        duration_ms: Date.now() - started,
        error_message: error.message.slice(0, 1000),
      },
    };
  }
}

async function saveReports(rows) {
  for (let i = 0; i < rows.length; i += REPORT_BATCH_SIZE) {
    const batch = rows.slice(i, i + REPORT_BATCH_SIZE);

    try {
      const { error } = await supabase
        .from("market_ingestion_runs")
        .insert(batch);

      if (error) throw error;
    } catch (error) {
      console.error("WARNING: Report batch failed:", error.message);
    }
  }
}

async function main() {
  const runId = randomUUID();
  const allInstruments = await loadEnabledMarketInstruments();

  const requestedKeys = (process.env.MARKET_INSTRUMENT_KEYS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

  let instruments = requestedKeys.length
    ? allInstruments.filter((x) => requestedKeys.includes(x.instrument_key))
    : allInstruments;

  if (requestedKeys.length && instruments.length !== requestedKeys.length) {
    throw new Error(
      "Some requested instruments were not found or are disabled.",
    );
  }

  const retryOnly = process.env.MARKET_RETRY_FAILED_ONLY === "true";

  let pendingKeys;

  if (retryOnly) {
    pendingKeys = await loadPending();
    instruments = instruments.filter((x) => pendingKeys.has(x.instrument_key));
  } else {
    pendingKeys = new Set(instruments.map((x) => x.instrument_key));
    await savePending(pendingKeys);
  }

  console.log("\n==================================");
  console.log("OPTIMIZED MARKET COLLECTION");
  console.log("==================================");
  console.log(`Run ID: ${runId}`);
  console.log(`Selected: ${instruments.length}`);
  console.log(`Concurrency: ${CONCURRENCY}`);
  console.log(`Delay: ${DELAY}ms`);
  console.log(`Candle batch: ${BATCH_SIZE}`);
  console.log(`Retry only: ${retryOnly}`);
  console.log("==================================");

  if (!instruments.length) {
    console.log("No pending instruments.");
    return;
  }

  // Existing discovered instruments are registered in Supabase.
  // This bulk upsert also ensures configured instruments exist.
  await registerInstruments(instruments);

  let nextIndex = 0;
  let completed = 0;
  let succeeded = 0;
  let failed = 0;

  const runRows = [];

  // Serialize pending-file writes to prevent workers overwriting
  // a newer progress snapshot with an older one.
  let persistChain = Promise.resolve();

  function persistProgress() {
    const snapshot = [...pendingKeys];

    persistChain = persistChain.then(() => savePending(snapshot));

    return persistChain;
  }

  async function worker() {
    while (true) {
      const index = nextIndex++;

      if (index >= instruments.length) return;

      const instrument = instruments[index];
      const result = await processInstrument(instrument, runId);

      runRows.push(result.runRow);

      if (result.success) {
        succeeded++;
        pendingKeys.delete(instrument.instrument_key);
      } else {
        failed++;
      }

      completed++;

      await persistProgress();

      console.log(
        `PROGRESS: ${completed}/${instruments.length} | SUCCESS: ${succeeded} | FAILED: ${failed} | REMAINING: ${pendingKeys.size}`,
      );

      await sleep(DELAY);
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, instruments.length) }, () =>
      worker(),
    ),
  );

  await persistChain;
  await saveReports(runRows);

  console.log("\n==================================");
  console.log("COLLECTION FINISHED");
  console.log("==================================");
  console.log(`Processed: ${completed}`);
  console.log(`Successful: ${succeeded}`);
  console.log(`Failed: ${failed}`);
  console.log(`Remaining: ${pendingKeys.size}`);
  console.log("==================================");

  if (pendingKeys.size > 0) {
    console.log("Use MARKET_RETRY_FAILED_ONLY=true to resume.");
  } else {
    console.log("All selected instruments completed.");
  }

  if (failed > 0) process.exitCode = 2;
}

main().catch((error) => {
  console.error("Market collection aborted:", error);
  process.exitCode = 1;
});
