import "dotenv/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../supabase.js";
import { loadInstruments } from "./config.js";
import { fetchCandles } from "./providers/binance.js";
import { deduplicateCandles, validateCandle } from "./services/normalize.js";

const DAYS = Number(process.env.MARKET_BACKFILL_DAYS || 30);
const DELAY = Number(process.env.MARKET_REQUEST_DELAY_MS || 1200);

const API_LIMIT = 1000;
const WRITE_BATCH = 250;
const DAY_MS = 24 * 60 * 60 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function timeframeToMs(timeframe) {
  const match = /^(\d+)(m|h|d|w)$/.exec(timeframe);

  if (!match) {
    throw new Error(`Unsupported timeframe: ${timeframe}`);
  }

  const amount = Number(match[1]);

  const units = {
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: DAY_MS,
    w: 7 * DAY_MS,
  };

  return amount * units[match[2]];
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
      notes: instrument.notes ?? null,
    },
  };
}

async function upsertBatches(rows) {
  let saved = 0;

  for (let i = 0; i < rows.length; i += WRITE_BATCH) {
    const batch = rows.slice(i, i + WRITE_BATCH);

    const { data, error } = await supabase
      .from("market_candles")
      .upsert(batch, {
        onConflict: "instrument_key,timeframe,candle_open_at",
      })
      .select("instrument_key");

    if (error) {
      throw new Error(`Candle upsert failed: ${error.message}`);
    }

    saved += data?.length ?? 0;
  }

  return saved;
}

async function backfillInstrument(instrument, startTime, endTime) {
  const intervalMs = timeframeToMs(instrument.timeframe);

  let cursor = startTime;
  let fetchedCount = 0;
  let validCount = 0;
  let savedCount = 0;
  let requestCount = 0;

  while (cursor <= endTime) {
    const candles = await fetchCandles(instrument, API_LIMIT, {
      startTime: cursor,
      endTime,
    });

    requestCount++;
    fetchedCount += candles.length;

    if (!candles.length) {
      break;
    }

    // Only closed candles are eligible for historical backfill.
    const closed = candles.filter((c) => c.is_closed);

    const unique = deduplicateCandles(closed);
    const valid = unique.filter((c) => validateCandle(c).length === 0);

    validCount += valid.length;

    if (valid.length) {
      savedCount += await upsertBatches(valid);
    }

    const lastCandle = candles[candles.length - 1];
    const lastOpenTime = Date.parse(lastCandle.candle_open_at);
    const nextCursor = lastOpenTime + intervalMs;

    if (!Number.isFinite(nextCursor) || nextCursor <= cursor) {
      throw new Error("Backfill pagination did not advance.");
    }

    cursor = nextCursor;

    console.log(
      `  Request ${requestCount}: fetched=${candles.length}, ` +
        `valid=${valid.length}, saved=${savedCount}`,
    );

    if (candles.length < API_LIMIT) {
      break;
    }

    await sleep(DELAY);
  }

  return {
    fetchedCount,
    validCount,
    savedCount,
    requestCount,
  };
}

async function main() {
  if (!Number.isInteger(DAYS) || DAYS < 1 || DAYS > 365) {
    throw new Error("MARKET_BACKFILL_DAYS must be between 1 and 365.");
  }

  const runId = randomUUID();
  const endTime = Date.now();
  const startTime = endTime - DAYS * DAY_MS;

  const instruments = (await loadInstruments()).filter(
    (x) => x.enabled && x.provider === "binance",
  );

  console.log("====================================");
  console.log("Binance Historical Backfill");
  console.log("====================================");
  console.log(`Run ID: ${runId}`);
  console.log(`Period: ${DAYS} days`);
  console.log(`Enabled Binance instruments: ${instruments.length}`);

  if (!instruments.length) {
    console.log("No enabled Binance instruments found.");
    return;
  }

  const runRows = [];

  for (const instrument of instruments) {
    const started = Date.now();
    let registered = false;

    console.log(`\n[${instrument.instrument_key}]`);
    console.log(`Timeframe: ${instrument.timeframe}`);

    try {
      const instrumentRow = buildInstrumentRow(instrument);

      const { error: instrumentError } = await supabase
        .from("market_instruments")
        .upsert(instrumentRow, {
          onConflict: "instrument_key",
        });

      if (instrumentError) {
        throw new Error(
          `Instrument registration failed: ${instrumentError.message}`,
        );
      }

      registered = true;

      console.log("Instrument registered.");

      const result = await backfillInstrument(instrument, startTime, endTime);

      console.log(
        `Completed: fetched=${result.fetchedCount}, ` +
          `valid=${result.validCount}, saved=${result.savedCount}, ` +
          `requests=${result.requestCount}`,
      );

      runRows.push({
        run_id: runId,
        instrument_key: instrument.instrument_key,
        status: "success",
        fetched_count: result.fetchedCount,
        valid_count: result.validCount,
        saved_count: result.savedCount,
        duration_ms: Date.now() - started,
        error_message: null,
      });
    } catch (error) {
      console.error(`FAILED: ${error.message}`);

      if (registered) {
        runRows.push({
          run_id: runId,
          instrument_key: instrument.instrument_key,
          status: "failed",
          fetched_count: 0,
          valid_count: 0,
          saved_count: 0,
          duration_ms: Date.now() - started,
          error_message: error.message.slice(0, 1000),
        });
      }
    }

    await sleep(DELAY);
  }

  if (runRows.length) {
    const { error } = await supabase
      .from("market_ingestion_runs")
      .insert(runRows);

    if (error) {
      throw new Error(`Could not save ingestion report: ${error.message}`);
    }
  }

  const succeeded = runRows.filter((x) => x.status === "success").length;

  const failed = runRows.filter((x) => x.status === "failed").length;

  console.log("\n====================================");
  console.log("Backfill finished");
  console.log(`Success: ${succeeded}`);
  console.log(`Failed: ${failed}`);
  console.log("====================================");

  if (failed > 0) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error("Backfill aborted:", error.message);
  process.exitCode = 1;
});
