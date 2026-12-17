import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { evaluateCandles } from "./services/signals.js";
import { buildHigherTimeframeSeries, higherTimeframesAt } from "./services/multi-timeframe.js";

const PAGE = 1000;
const REQUESTED_KEYS = new Set((process.env.MARKET_INSTRUMENT_KEYS || '').split(',').map((x) => x.trim()).filter(Boolean));

const WARMUP_DAYS = Number(process.env.MARKET_WALK_FORWARD_WARMUP_DAYS || 7);
const TEST_DAYS = Math.max(1, Number(process.env.MARKET_WALK_FORWARD_TEST_DAYS || 1));

const HORIZONS = [
  { label: "1h", minutes: 60 },
  { label: "4h", minutes: 240 },
  { label: "24h", minutes: 1440 },
];

// فرض هزینه اجرا برای معاملات Long
const FEE_PER_SIDE = 0.001;
const SLIPPAGE_PER_SIDE = 0.0005;

const DAY_MS = 24 * 60 * 60 * 1000;

async function loadHistory(key, timeframe) {
  const rows = [];
  let offset = 0;

  while (true) {
    const { data, error } = await supabase
      .from("market_candles")
      .select(
        "instrument_key,timeframe,candle_open_at,candle_close_at,open,high,low,close,volume,is_closed",
      )
      .eq("instrument_key", key)
      .eq("timeframe", timeframe)
      .eq("is_closed", true)
      .order("candle_open_at", { ascending: true })
      .range(offset, offset + PAGE - 1);

    if (error) {
      throw new Error(`Supabase error: ${error.message}`);
    }

    rows.push(...(data || []));

    if (!data || data.length < PAGE) break;

    offset += PAGE;
  }

  const unique = new Map();

  for (const row of rows) {
    unique.set(row.candle_open_at, row);
  }

  return [...unique.values()].sort(
    (a, b) => Date.parse(a.candle_open_at) - Date.parse(b.candle_open_at),
  );
}

function findForward(candles, entryIndex, minutes) {
  const entryTime = Date.parse(candles[entryIndex].candle_open_at);

  const targetTime = entryTime + minutes * 60_000;

  for (let j = entryIndex + 1; j < candles.length; j++) {
    const time = Date.parse(candles[j].candle_open_at);

    if (time >= targetTime) {
      return {
        candle: candles[j],
        index: j,
        actualMinutes: (time - entryTime) / 60_000,
      };
    }
  }

  return null;
}

function calculateGrossReturn(entryPrice, exitPrice) {
  return (exitPrice / entryPrice - 1) * 100;
}

function calculateNetReturn(entryPrice, exitPrice) {
  const effectiveEntry =
    entryPrice * (1 + SLIPPAGE_PER_SIDE) * (1 + FEE_PER_SIDE);

  const effectiveExit =
    exitPrice * (1 - SLIPPAGE_PER_SIDE) * (1 - FEE_PER_SIDE);

  return (effectiveExit / effectiveEntry - 1) * 100;
}

function getStats(rows, key) {
  const values = rows.map((row) => row[key]).filter(Number.isFinite);

  if (!values.length) {
    return null;
  }

  const wins = values.filter((value) => value > 0).length;

  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;

  const sorted = [...values].sort((a, b) => a - b);

  const middle = Math.floor(sorted.length / 2);

  const median =
    sorted.length % 2 === 0
      ? (sorted[middle - 1] + sorted[middle]) / 2
      : sorted[middle];

  return {
    n: values.length,
    wins,
    winRate: (wins / values.length) * 100,
    mean,
    median,
  };
}

function printStats(rows, label, grossKey, netKey) {
  const gross = getStats(rows, grossKey);
  const net = getStats(rows, netKey);

  console.log(`  ${label}`);

  if (!gross || !net) {
    console.log("    No completed outcomes");
    return;
  }

  console.log(
    `    Gross: n=${gross.n}` +
      ` | win=${gross.winRate.toFixed(1)}%` +
      ` | mean=${gross.mean.toFixed(3)}%` +
      ` | median=${gross.median.toFixed(3)}%`,
  );

  console.log(
    `    Net:   n=${net.n}` +
      ` | win=${net.winRate.toFixed(1)}%` +
      ` | mean=${net.mean.toFixed(3)}%` +
      ` | median=${net.median.toFixed(3)}%`,
  );
}

function createFolds(firstTime, lastTime) {
  const warmupEnd = firstTime + WARMUP_DAYS * DAY_MS;
  const folds = [];

  let start = warmupEnd;
  let number = 1;

  while (start < lastTime) {
    const end = Math.min(start + TEST_DAYS * DAY_MS, lastTime);

    folds.push({
      number,
      start,
      end,
      outcomes: [],
    });

    start = end;
    number++;
  }

  return folds;
}

function findFold(folds, timestamp) {
  return folds.find((fold) => timestamp >= fold.start && timestamp < fold.end);
}

async function analyzeInstrument(instrument) {
  const candles = await loadHistory(
    instrument.instrument_key,
    instrument.timeframe,
  );

  console.log("\n====================================");
  console.log(instrument.instrument_key);
  console.log("====================================");

  console.log(`Closed candles: ${candles.length}`);

  if (candles.length < 100) {
    console.log("Not enough historical candles.");
    return;
  }

  const firstTime = Date.parse(candles[0].candle_open_at);
  const lastTime = Date.parse(candles[candles.length - 1].candle_open_at);

  const folds = createFolds(firstTime, lastTime);

  if (!folds.length) {
    console.log(
      `Not enough data for ${WARMUP_DAYS}-day warm-up and test period.`,
    );
    return;
  }

  console.log(`Warm-up: ${WARMUP_DAYS} days`);
  console.log(`Test window: ${TEST_DAYS} days`);
  console.log(`Test folds: ${folds.length}`);
  const higherSeries = buildHigherTimeframeSeries(instrument, candles);

  // Each signal is evaluated using candles available
  // only up to the signal candle.
  for (let i = 30; i < candles.length - 1; i++) {
    const signalCandle = candles[i];

    const signalTime = Date.parse(signalCandle.candle_close_at);

    const fold = findFold(folds, signalTime);

    // Ignore warm-up period and signals outside test windows.
    if (!fold) continue;

    const history = candles.slice(Math.max(0, i - 499), i + 1);

    const result = evaluateCandles(instrument, history, { higherTimeframes: higherTimeframesAt(higherSeries, candles[i].candle_close_at), now: signalTime });

    if (!result.eligible || !result.result.is_signal) {
      continue;
    }

    // Signal becomes available after candle close.
    // Entry is approximated by the next candle open.
    const entryIndex = i + 1;
    const entry = candles[entryIndex];

    const entryPrice = Number(entry?.open);

    if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
      continue;
    }

    const outcome = {
      signalAt: signalCandle.candle_close_at,
      entryAt: entry.candle_open_at,
      score: Number(result.result.score),
    };

    for (const horizon of HORIZONS) {
      const key = horizon.label;

      const forward = findForward(candles, entryIndex, horizon.minutes);

      if (!forward) {
        outcome[`gross_${key}`] = null;
        outcome[`net_${key}`] = null;
        outcome[`actual_${key}`] = null;
        continue;
      }

      const exitPrice = Number(forward.candle.open);

      if (!Number.isFinite(exitPrice) || exitPrice <= 0) {
        outcome[`gross_${key}`] = null;
        outcome[`net_${key}`] = null;
        outcome[`actual_${key}`] = null;
        continue;
      }

      outcome[`gross_${key}`] = calculateGrossReturn(entryPrice, exitPrice);

      outcome[`net_${key}`] = calculateNetReturn(entryPrice, exitPrice);

      outcome[`actual_${key}`] = forward.actualMinutes;
    }

    fold.outcomes.push(outcome);
  }

  // Report each independent test window.
  for (const fold of folds) {
    console.log("\n------------------------------------");

    console.log(
      `FOLD ${fold.number}: ` +
        `${new Date(fold.start).toISOString()} -> ` +
        `${new Date(fold.end).toISOString()}`,
    );

    console.log(`Signals: ${fold.outcomes.length}`);

    for (const horizon of HORIZONS) {
      const key = horizon.label;

      printStats(fold.outcomes, key, `gross_${key}`, `net_${key}`);
    }
  }

  // Combine all out-of-sample results.
  const allOutcomes = folds.flatMap((fold) => fold.outcomes);

  console.log("\n====================================");
  console.log("COMBINED OUT-OF-SAMPLE RESULTS");
  console.log("====================================");

  console.log(`Total test signals: ${allOutcomes.length}`);

  for (const horizon of HORIZONS) {
    const key = horizon.label;

    printStats(allOutcomes, key, `gross_${key}`, `net_${key}`);
  }

  console.log("\nFold summary:");

  for (const fold of folds) {
    console.log(`Fold ${fold.number}: ` + `${fold.outcomes.length} signals`);
  }
}

async function main() {
  console.log("====================================");
  console.log("WALK-FORWARD BACKTEST");
  console.log("====================================");

  console.log(`Warm-up: ${WARMUP_DAYS} days`);

  console.log(`Test windows: ${TEST_DAYS} days`);

  console.log(`Fee per side: ${(FEE_PER_SIDE * 100).toFixed(3)}%`);

  console.log(`Slippage per side: ${(SLIPPAGE_PER_SIDE * 100).toFixed(3)}%`);

  const allInstruments = await loadEnabledMarketInstruments();
  const instruments = REQUESTED_KEYS.size
    ? allInstruments.filter((item) => REQUESTED_KEYS.has(item.instrument_key))
    : allInstruments;
  if (REQUESTED_KEYS.size && instruments.length !== REQUESTED_KEYS.size) {
    throw new Error("One or more requested walk-forward instruments are missing or disabled.");
  }

  if (!instruments.length) {
    console.log("No enabled instruments.");
    return;
  }

  let failed = 0;
  for (const instrument of instruments) {
    try {
      await analyzeInstrument(instrument);
    } catch (error) {
      failed++;
      console.error(`\n${instrument.instrument_key} failed:`, error.message);
    }
  }

  console.log("\n====================================");
  console.log("WALK-FORWARD COMPLETED");
  console.log("====================================");

  console.log("Historical simulation only. No real trades were executed.");
  console.log("Instrument failures:", failed);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error("Walk-forward failed:", error.message);
  process.exitCode = 1;
});
