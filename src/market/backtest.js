import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { evaluateCandles } from "./services/signals.js";
import { buildHigherTimeframeSeries, higherTimeframesAt } from "./services/multi-timeframe.js";

const PAGE = 1000;
const HORIZONS = [60, 240, 1440];

// Diagnostic settings. These do not change signal thresholds.
const REGIME_LOOKBACK_BARS = 24;
const REGIME_THRESHOLD_PCT = 0.5;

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

    if (error) throw new Error(error.message);

    rows.push(...(data || []));

    if (!data || data.length < PAGE) break;
    offset += PAGE;
  }

  return rows.sort(
    (a, b) => Date.parse(a.candle_open_at) - Date.parse(b.candle_open_at),
  );
}

function findForward(candles, entryIndex, minutes) {
  const entryTime = Date.parse(candles[entryIndex].candle_open_at);
  const target = entryTime + minutes * 60_000;

  for (let j = entryIndex + 1; j < candles.length; j++) {
    const time = Date.parse(candles[j].candle_open_at);

    if (time >= target) {
      return {
        index: j,
        candle: candles[j],
        actualMinutes: (time - entryTime) / 60_000,
      };
    }
  }

  return null;
}

function classifyRegime(candles, index) {
  const previousIndex = index - REGIME_LOOKBACK_BARS;

  if (previousIndex < 0) return "UNKNOWN";

  const previousClose = Number(candles[previousIndex].close);
  const currentClose = Number(candles[index].close);

  if (
    !Number.isFinite(previousClose) ||
    !Number.isFinite(currentClose) ||
    previousClose <= 0
  ) {
    return "UNKNOWN";
  }

  const changePct = (currentClose / previousClose - 1) * 100;

  if (changePct >= REGIME_THRESHOLD_PCT) return "UP";
  if (changePct <= -REGIME_THRESHOLD_PCT) return "DOWN";

  return "SIDEWAYS";
}

function classifyScore(score) {
  if (!Number.isFinite(score)) return "UNKNOWN";
  if (score < 75) return "65-74";
  if (score < 85) return "75-84";
  return "85+";
}

function calculateExcursions(candles, entryIndex, exitIndex, entryPrice) {
  let highest = -Infinity;
  let lowest = Infinity;

  // Exit occurs at the exit candle open.
  // Therefore its later high/low must not be included.
  for (let i = entryIndex; i < exitIndex; i++) {
    const high = Number(candles[i].high);
    const low = Number(candles[i].low);

    if (Number.isFinite(high)) highest = Math.max(highest, high);
    if (Number.isFinite(low)) lowest = Math.min(lowest, low);
  }

  if (!Number.isFinite(highest) || !Number.isFinite(lowest)) {
    return { mfe: null, mae: null };
  }

  return {
    mfe: (highest / entryPrice - 1) * 100,
    mae: (lowest / entryPrice - 1) * 100,
  };
}

function median(values) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function getStats(rows, horizon) {
  const values = rows
    .map((row) => row[horizon])
    .filter((value) => Number.isFinite(value));

  if (!values.length) return null;

  const wins = values.filter((value) => value > 0).length;
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;

  const excursions = rows.filter(
    (row) =>
      Number.isFinite(row[`mfe_${horizon}`]) &&
      Number.isFinite(row[`mae_${horizon}`]),
  );

  const avgMfe = excursions.length
    ? excursions.reduce((sum, row) => sum + row[`mfe_${horizon}`], 0) /
      excursions.length
    : null;

  const avgMae = excursions.length
    ? excursions.reduce((sum, row) => sum + row[`mae_${horizon}`], 0) /
      excursions.length
    : null;

  return {
    n: values.length,
    winRate: (wins / values.length) * 100,
    mean,
    median: median(values),
    avgMfe,
    avgMae,
  };
}

function formatNumber(value) {
  return Number.isFinite(value) ? `${value.toFixed(3)}%` : "n/a";
}

function printStats(rows, horizon, label = "") {
  const stats = getStats(rows, horizon);

  if (!stats) {
    console.log(`${label} n=0`);
    return;
  }

  console.log(
    `${label} n=${stats.n}` +
      ` | win=${stats.winRate.toFixed(1)}%` +
      ` | mean=${formatNumber(stats.mean)}` +
      ` | median=${formatNumber(stats.median)}` +
      ` | MFE=${formatNumber(stats.avgMfe)}` +
      ` | MAE=${formatNumber(stats.avgMae)}`,
  );
}

function printBreakdown(rows, groupKey, title) {
  console.log(`\n${title}`);

  const groups = new Map();

  for (const row of rows) {
    const key = row[groupKey];

    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }

  const order =
    groupKey === "regime"
      ? ["UP", "DOWN", "SIDEWAYS", "UNKNOWN"]
      : ["65-74", "75-84", "85+", "UNKNOWN"];

  for (const group of order) {
    const groupRows = groups.get(group);
    if (!groupRows?.length) continue;

    console.log(`  ${group}:`);

    for (const horizon of ["r1h", "r4h", "r24h"]) {
      printStats(groupRows, horizon, `    ${horizon}`);
    }
  }
}

async function analyzeInstrument(instrument) {
  const candles = await loadHistory(
    instrument.instrument_key,
    instrument.timeframe,
  );

  const higherSeries = buildHigherTimeframeSeries(instrument, candles);
  const outcomes = [];

  for (let i = 30; i < candles.length - 1; i++) {
    const history = candles.slice(0, i + 1);
    const result = evaluateCandles(instrument, history, { higherTimeframes: higherTimeframesAt(higherSeries, candles[i].candle_close_at) });

    if (!result.eligible || !result.result.is_signal) continue;

    const entryIndex = i + 1;
    const entry = candles[entryIndex];
    const entryPrice = Number(entry?.open);

    if (!Number.isFinite(entryPrice) || entryPrice <= 0) continue;

    const forwardResults = HORIZONS.map((minutes) =>
      findForward(candles, entryIndex, minutes),
    );

    const row = {
      signal_at: candles[i].candle_close_at,
      entry_at: entry.candle_open_at,
      entry_price: entryPrice,
      score: Number(result.result.score),
      score_band: classifyScore(Number(result.result.score)),
      regime: classifyRegime(candles, i),
    };

    for (let h = 0; h < HORIZONS.length; h++) {
      const minutes = HORIZONS[h];
      const key = `r${minutes / 60}h`;
      const forward = forwardResults[h];

      if (!forward) {
        row[key] = null;
        row[`mfe_${key}`] = null;
        row[`mae_${key}`] = null;
        row[`actual_${key}_minutes`] = null;
        continue;
      }

      row[key] = (Number(forward.candle.open) / entryPrice - 1) * 100;

      const excursion = calculateExcursions(
        candles,
        entryIndex,
        forward.index,
        entryPrice,
      );

      row[`mfe_${key}`] = excursion.mfe;
      row[`mae_${key}`] = excursion.mae;
      row[`actual_${key}_minutes`] = forward.actualMinutes;
    }

    outcomes.push(row);
  }

  console.log(
    `\n${instrument.instrument_key}` +
      ` | closed_bars=${candles.length}` +
      ` | signals=${outcomes.length}`,
  );

  console.log("\nOVERALL PERFORMANCE");

  for (const horizon of ["r1h", "r4h", "r24h"]) {
    printStats(outcomes, horizon, `  ${horizon}`);
  }

  printBreakdown(outcomes, "regime", "MARKET REGIME BREAKDOWN");
  printBreakdown(outcomes, "score_band", "SIGNAL SCORE BREAKDOWN");

  return outcomes;
}

async function main() {
  const instruments = await loadEnabledMarketInstruments();

  if (!instruments.length) {
    console.log("No enabled instruments found.");
    return;
  }

  let totalSignals = 0;

  for (const instrument of instruments) {
    try {
      const outcomes = await analyzeInstrument(instrument);
      totalSignals += outcomes.length;
    } catch (error) {
      console.error(`\n${instrument.instrument_key} failed:`, error.message);
    }
  }

  console.log("\n====================================");
  console.log("DIAGNOSTICS COMPLETED");
  console.log(`Total signals analyzed: ${totalSignals}`);
  console.log("====================================");

  console.log(
    "\nNotes:" +
      "\n- Regime uses the previous 24 closed bars." +
      "\n- UP/DOWN thresholds are diagnostic only: +/-0.5%." +
      "\n- Score groups are diagnostic only." +
      "\n- MFE/MAE use candle highs and lows before the exit open." +
      "\n- No fees, spread, slippage or execution simulation included." +
      "\n- Historical replay is not evidence of future profitability.",
  );
}

main().catch((error) => {
  console.error("Backtest failed:", error.message);
  process.exitCode = 1;
});
