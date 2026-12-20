import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadEnabledMarketInstruments } from "./universe.js";
import { evaluateCandles } from "./services/signals.js";
import { buildHigherTimeframeSeries, higherTimeframesAt } from "./services/multi-timeframe.js";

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

async function loadDerivativeRows(table, key, select) {
  const rows = [];
  for (let offset = 0; offset < 10000; offset += 1000) {
    const { data, error } = await supabase.from(table).select(select)
      .eq("instrument_key", key).order("observed_at", { ascending: true })
      .range(offset, offset + 999);
    if (error) throw new Error(`${table} ${key}: ${error.message}`);
    rows.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return rows;
}

function latestAt(rows, timestamp) {
  let lo = 0, hi = rows.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (Date.parse(rows[mid].observed_at) <= timestamp) { found = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return found < 0 ? null : rows[found];
}

function derivativeFeatures(features, detailRows, marketRows, sampleAt) {
  const detail = latestAt(detailRows, sampleAt);
  const priorDetail = latestAt(detailRows, sampleAt - 60 * 60 * 1000);
  const market = latestAt(marketRows, sampleAt);
  const ageMinutes = row => row ? Math.max(0, (sampleAt - Date.parse(row.observed_at)) / 60000) : null;
  const detailAge = ageMinutes(detail), marketAge = ageMinutes(market);
  const oiInterval = detail && priorDetail
    ? (Date.parse(detail.observed_at) - Date.parse(priorDetail.observed_at)) / 60000 : null;
  const oiPairValid = detail?.open_interest != null && priorDetail?.open_interest != null &&
    Number(priorDetail.open_interest) > 0 && detailAge != null && detailAge <= 30 &&
    Number.isFinite(oiInterval) && oiInterval >= 15 && oiInterval <= 90;
  const oiChange = oiPairValid
    ? Number(((Number(detail.open_interest) / Number(priorDetail.open_interest) - 1) * 100).toFixed(6)) : null;
  const detailFresh = detailAge != null && detailAge <= 30;
  const marketFresh = marketAge != null && marketAge <= 30;
  return { ...features, derivatives: {
    open_interest: detail?.open_interest == null ? null : Number(detail.open_interest),
    open_interest_change_1h_pct: oiChange,
    open_interest_change_pct: oiChange,
    oi_change_interval_minutes: oiChange == null ? null : Number(oiInterval.toFixed(3)),
    open_interest_change_source: oiChange == null ? null : "detail",
    long_short_ratio: detailFresh && detail?.long_short_ratio != null ? Number(detail.long_short_ratio) : null,
    long_account: detailFresh && detail?.long_account != null ? Number(detail.long_account) : null,
    short_account: detailFresh && detail?.short_account != null ? Number(detail.short_account) : null,
    funding_rate: marketFresh && market?.funding_rate != null ? Number(market.funding_rate) : null,
    detail_observed_at: detail?.observed_at ?? null,
    market_observed_at: market?.observed_at ?? null,
    detail_age_minutes: detailAge,
    market_age_minutes: marketAge,
    detail_fresh_30m: detailFresh,
    market_fresh_30m: marketFresh,
  }};
}
function featureSnapshot(instrument, candles, index, higherTimeframes = {}, derivatives = null) {
  const candle = candles[index];
  const start = Math.max(0, index - 499);
  const evaluated = evaluateCandles(instrument, candles.slice(start, index + 1), {
    now: Date.parse(candle.candle_close_at || candle.candle_open_at),
    higherTimeframes,
    derivatives,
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

function nearestCandleIndex(candles, timestamp) {
  let lo=0, hi=candles.length-1, found=-1;
  while(lo<=hi){const mid=(lo+hi)>>1; if(Date.parse(candles[mid].candle_open_at)<=timestamp){found=mid;lo=mid+1;}else hi=mid-1;}
  return found;
}

function btcRegimeAt(candles, instrument, timestamp) {
  if(!candles?.length || !instrument) return "UNKNOWN";
  const index=nearestCandleIndex(candles,timestamp);
  if(index<350) return "UNKNOWN";
  const f=featureSnapshot(instrument,candles,index);
  if(!f) return "UNKNOWN";
  const trend=String(f.trend_state||"UNKNOWN").toUpperCase();
  const momentum=Number(f.momentum_pct);
  const direction=Number.isFinite(momentum) ? (momentum>=0.5?"POS":momentum<=-0.5?"NEG":"FLAT") : "UNKNOWN";
  return `${trend}:${direction}`;
}

function volatilityDistance(a,b) {
  const x=Number(a),y=Number(b);
  if(!Number.isFinite(x)||!Number.isFinite(y)) return Infinity;
  return Math.abs(x-y)/Math.max(Math.abs(x),Math.abs(y),0.05);
}

function analyze(candles, instrument, detailRows = [], marketRows = [], btcCandles = [], btcInstrument = null) {
  const output=[];
  const higherSeries = buildHigherTimeframeSeries(instrument, candles);
  if(candles.length<350) return output;
  for(const h of HORIZONS){
    const events=[], candidates=[];
    for(let i=250;i+h.bars<candles.length;i+=1){
      const start=candles[i],end=candles[i+h.bars];
      const entry=Number(start.close),future=Number(end.close);
      if(!(entry>0)||!(future>0)) continue;
      const ret=(future/entry-1)*100;
      const observedAt = start.candle_close_at || start.candle_open_at;
      const higherTimeframes = higherTimeframesAt(higherSeries, observedAt);
      const sampleAt=Date.parse(start.candle_close_at || start.candle_open_at);
      const derivativeSnapshot=derivativeFeatures({},detailRows,marketRows,sampleAt);
      const raw=featureSnapshot(instrument,candles,i,higherTimeframes,derivativeSnapshot.derivatives);
      if(!raw) continue;
      const features={...raw,derivatives:derivativeSnapshot.derivatives};
      features.feature_as_of=new Date(sampleAt).toISOString();
      features.btc_regime=btcRegimeAt(btcCandles,btcInstrument,sampleAt);
      features.utc_4h_bucket=Math.floor(new Date(sampleAt).getUTCHours()/4);
      const row={
        instrument_key:instrument.instrument_key,provider:instrument.provider,
        market_type:instrument.market_type,timeframe:TIMEFRAME,horizon_minutes:h.minutes,
        window_start_at:start.candle_open_at,window_end_at:end.candle_open_at,
        forward_return_pct:Number(ret.toFixed(6)),features,
      };
      if(ret>=h.threshold){
        row.sample_type="EVENT";events.push({index:i,row});
      } else if(Math.abs(ret)<=h.threshold*0.25){
        row.sample_type="CONTROL";candidates.push({index:i,row});
      }
    }
    const used=new Set();
    const maxVolDistance=0.35;
    for(const event of events){
      output.push(event.row);
      const e=event.row.features;
      const ranked=candidates.map(candidate=>{
        const c=candidate.row.features;
        const distance=volatilityDistance(e.atr_pct,c.atr_pct);
        const sameRegime=e.btc_regime!=="UNKNOWN" && e.btc_regime===c.btc_regime;
        const sameTime=e.utc_4h_bucket===c.utc_4h_bucket;
        const separated=Math.abs(candidate.index-event.index)>=h.bars;
        return {...candidate,distance,sameRegime,sameTime,separated};
      }).filter(x=>!used.has(x.index)&&x.separated&&x.sameRegime&&x.sameTime&&x.distance<=maxVolDistance)
        .sort((a,b)=>a.distance-b.distance);
      for(const match of ranked.slice(0,3)){
        used.add(match.index);
        match.row.features.control_match={
          event_window_start_at:event.row.window_start_at,
          volatility_relative_distance:Number(match.distance.toFixed(4)),
          btc_regime:match.row.features.btc_regime,
          utc_4h_bucket:match.row.features.utc_4h_bucket,
          method:"same_instrument_same_utc_4h_same_btc_regime_atr_within_35pct",
        };
        output.push(match.row);
      }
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
  const btcInstrument = eligible.find(x => /BTC/i.test(x.instrument_key) && /BTC/i.test(x.symbol || x.base_asset || ""));
  const btcCandles = btcInstrument ? await loadCandles(btcInstrument.instrument_key) : [];
  console.log(`PRE-MOVE MATCHED EVENT STUDY | ${instruments.length}/${eligible.length} instruments | BTC regime ${btcCandles.length} candles | history ${HISTORY_LIMIT} candles each`);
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
        const rows = analyze(candles, instrument, detailRows, marketRows, btcCandles, btcInstrument);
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
