import "dotenv/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { evaluateCandles } from "./services/signals.js";

const PAGE = 500;
const LIMIT = 300;

async function fetchCandles(instrumentKey, timeframe) {
  const all = [];
  let from = 0;

  while (all.length < LIMIT) {
    const take = Math.min(PAGE, LIMIT - all.length);

    const { data, error } = await supabase
      .from("market_candles")
      .select(
        "instrument_key,timeframe,candle_open_at,candle_close_at,open,high,low,close,volume,is_closed",
      )
      .eq("instrument_key", instrumentKey)
      .eq("timeframe", timeframe)
      .eq("is_closed", true)
      .order("candle_open_at", { ascending: false })
      .range(from, from + take - 1);

    if (error) {
      throw new Error(`Candle query failed: ${error.message}`);
    }

    all.push(...(data || []));

    if (!data || data.length < take) break;
    from += take;
  }

  return all.sort(
    (a, b) => Date.parse(a.candle_open_at) - Date.parse(b.candle_open_at),
  );
}

async function main() {
  const runId = randomUUID();
  const instruments = await loadEnabledMarketInstruments();
  const evaluations = [];
  const runAt = new Date().toISOString();

  for (const instrument of instruments) {
    const candles = await fetchCandles(
      instrument.instrument_key,
      instrument.timeframe,
    );

    const evaluated = evaluateCandles(instrument, candles);

    if (!evaluated.eligible) {
      console.log(`${instrument.instrument_key}: REJECTED ${evaluated.reason}`);
      continue;
    }

    const r = evaluated.result;

    evaluations.push({
      scan_id: runId,
      evaluated_at: runAt,
      ...r,
    });

    console.log(
      `${r.is_signal ? "SIGNAL" : "WATCH"} ${r.instrument_key} ` +
        `score=${r.score} ` +
        `momentum=${r.momentum_pct.toFixed(3)}% ` +
        `volume=${r.volume_ratio ?? "n/a"} ` +
        `reasons=${r.reasons.map((x) => x.reason).join(",")}`,
    );
  }

  if (evaluations.length) {
    const { error } = await supabase
      .from("market_signal_evaluations")
      .upsert(evaluations, {
        onConflict: "instrument_key,timeframe,candle_open_at",
        ignoreDuplicates: true,
      });

    if (error) {
      throw new Error(`Could not save evaluations: ${error.message}`);
    }
  }

  console.log(
    `\nScan ${runId}: ${evaluations.length} instruments evaluated, ` +
      `${evaluations.filter((x) => x.is_signal).length} signals.`,
  );
}

main().catch((error) => {
  console.error("Market scan failed:", error.message);
  process.exitCode = 1;
});
