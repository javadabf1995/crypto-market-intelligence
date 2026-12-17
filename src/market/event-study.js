import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { evaluateCandles } from "./services/signals.js";

const TIMEFRAME = "5m";
const HISTORY_LIMIT = Math.max(1000, Number(process.env.MARKET_EVENT_HISTORY_LIMIT || 5000));
const MAX_INSTRUMENTS = Math.max(1, Number(process.env.MARKET_EVENT_MAX_INSTRUMENTS || 150));
const CONCURRENCY = Math.max(1, Math.min(6, Number(process.env.MARKET_EVENT_CONCURRENCY || 3)));
const HORIZONS = [
  { minutes: 60, bars: 12, threshold: 3 },
  { minutes: 240, bars: 48, threshold: 7 },
  { minutes: 1440, bars: 288, threshold: 15 },
];
const PAGE = 500;

async function loadCandles(key) {
  const rows = [];
  for (let offset = 0; offset < HISTORY_LIMIT; offset += 1000) {
    const end = Math.min(offset + 999, HISTORY_LIMIT - 1);
    const { data, error } = await supabase.from("market_candles")
      .select("instrument_key,timeframe,candle_open_at,candle_close_at,open,high,low,close,volume,is_closed")
      .eq("instrument_key", key).eq("timeframe", TIMEFRAME).eq("is_closed", true)
      .order("candle_open_at", { ascending: false }).range(offset, end);
    if (error) throw new Error(`${key}: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < end - offset + 1) break;
  }
  return rows.reverse();
}

function featureSnapshot(instrument, candles, index) {
  const candle = candles[index];
  const start = Math.max(0, index - 499);
  const evaluated = evaluateCandles(instrument, candles.slice(start, index + 1), {
    now: Date.parse(candle.candle_close_at || candle.candle_open_at),
  });
  if (!evaluated.eligible) return null;
  const r = evaluated.result;
  return {
    score: r.score,
    momentum_pct: r.momentum_pct,
    momentum20_pct: r.features?.momentum20_pct ?? null,
    volume_ratio: r.volume_ratio,
    rsi14: r.rsi14,
    atr_pct: r.atr_pct,
    trend_state: r.trend_state,
    mtf_alignment: r.mtf_alignment,
    structure_state: r.structure_state,
    range_position: r.range_position,
    close_price: r.current_price,
    pre_move: Boolean(r.features?.pre_move),
    early_move: Boolean(r.features?.early_move),
    confirmed_breakout: Boolean(r.features?.confirmed_breakout),
  };
}

function analyze(candles, instrument) {
  const output = [];
  if (candles.length < 350) return output;
  for (const h of HORIZONS) {
    const eventStarts = [];
    let lastEventIndex = -Infinity;
    for (let i = 250; i + h.bars < candles.length; i += 1) {
      const start = candles[i], end = candles[i + h.bars];
      const entry = Number(start.close), future = Number(end.close);
      if (!(entry > 0) || !(future > 0)) continue;
      const ret = (future / entry - 1) * 100;
      if (ret >= h.threshold && i >= lastEventIndex + h.bars) {
        const rawFeatures = featureSnapshot(instrument, candles, i);
        const features = rawFeatures ? derivativeFeatures(rawFeatures, detailRows, marketRows, Date.parse(start.candle_open_at)) : null;
        if (features) {
          eventStarts.push(i);
          lastEventIndex = i;
          output.push({
            instrument_key: instrument.instrument_key, provider: instrument.provider,
            market_type: instrument.market_type, timeframe: TIMEFRAME, horizon_minutes: h.minutes,
            sample_type: "EVENT", window_start_at: start.candle_open_at,
            window_end_at: end.candle_open_at, forward_return_pct: Number(ret.toFixed(6)), features,
          });
        }
      }
    }
    const blocked = (i) => eventStarts.some(eventIndex => Math.abs(i - eventIndex) < h.bars);
    const controlStep = h.bars;
    for (let i = 250; i + h.bars < candles.length; i += controlStep) {
      if (blocked(i)) continue;
      const start = candles[i], end = candles[i + h.bars];
      const entry = Number(start.close), future = Number(end.close);
      if (!(entry > 0) || !(future > 0)) continue;
      const ret = (future / entry - 1) * 100;
      if (Math.abs(ret) > h.threshold * 0.25) continue;
      const rawFeatures = featureSnapshot(instrument, candles, i);
      const features = rawFeatures ? derivativeFeatures(rawFeatures, detailRows, marketRows, Date.parse(start.candle_open_at)) : null;
      if (!features) continue;
      output.push({
        instrument_key: instrument.instrument_key, provider: instrument.provider,
        market_type: instrument.market_type, timeframe: TIMEFRAME, horizon_minutes: h.minutes,
        sample_type: "CONTROL", window_start_at: start.candle_open_at,
        window_end_at: end.candle_open_at, forward_return_pct: Number(ret.toFixed(6)), features,
      });
    }
  }
  return output;
}

async function save(rows) {
  for (let i = 0; i < rows.length; i += PAGE) {
    const { error } = await supabase.from("market_move_event_studies")
      .upsert(rows.slice(i, i + PAGE), { onConflict: "instrument_key,timeframe,horizon_minutes,window_start_at" });
    if (error) throw new Error(`Event-study upsert failed: ${error.message}`);
  }
}

async function main() {
  const all = await loadEnabledMarketInstruments();
  const eligible = all.filter(x => x.provider === "toobit" && x.market_type === "futures" &&
    x.timeframe === TIMEFRAME && x.asset_class === "crypto");
  const weekIndex = Math.floor(Date.now() / (7 * 24 * 60 * 60 * 1000));
  const offset = eligible.length ? (weekIndex * MAX_INSTRUMENTS) % eligible.length : 0;
  const rotated = [...eligible.slice(offset), ...eligible.slice(0, offset)];
  const instruments = rotated.slice(0, MAX_INSTRUMENTS);
  console.log(`PRE-MOVE EVENT STUDY | ${instruments.length}/${eligible.length} instruments | rotation offset ${offset} | history ${HISTORY_LIMIT} candles each`);
  if (!instruments.length) throw new Error("No enabled Toobit futures instruments with 5m candles.");
  let cursor = 0, saved = 0, failures = 0, events = 0, controls = 0;
  async function worker() {
    while (cursor < instruments.length) {
      const instrument = instruments[cursor++];
      try {
        const candles = await loadCandles(instrument.instrument_key);
        const [detailRows, marketRows] = await Promise.all([
          loadDerivativeRows("market_derivatives_detail_snapshots", instrument.instrument_key, "observed_at,open_interest,long_short_ratio,long_account,short_account"),
          loadDerivativeRows("market_derivatives_snapshots", instrument.instrument_key, "observed_at,open_interest,long_short_ratio,long_account,short_account,funding_rate"),
        ]);
        const rows = analyze(candles, instrument, detailRows, marketRows);
        await save(rows);
        saved += rows.length;
        events += rows.filter(x => x.sample_type === "EVENT").length;
        controls += rows.filter(x => x.sample_type === "CONTROL").length;
        console.log(`${instrument.instrument_key}: candles=${candles.length}, events=${rows.filter(x=>x.sample_type==="EVENT").length}, controls=${rows.filter(x=>x.sample_type==="CONTROL").length}`);
      } catch (error) {
        failures++;
        console.error(`${instrument.instrument_key}: ${error.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  console.log(JSON.stringify({ instruments: instruments.length, saved, events, controls, failures }));
  if (failures) process.exitCode = 1;
}
main().catch(error => { console.error(error); process.exitCode = 1; });
