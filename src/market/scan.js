import "dotenv/config";
import {randomUUID} from "node:crypto";
import {supabase} from "../supabase.js";
import {loadEnabledMarketInstruments} from "./universe.js";
import {evaluateCandles} from "./services/signals.js";
import {buildHigherTimeframeSeries,higherTimeframesAt} from "./services/multi-timeframe.js";
const HISTORY=Number(process.env.MARKET_SCAN_HISTORY||2000),PAGE=500;
async function fetchCandles(instrument){const rows=[];let offset=0;while(rows.length<HISTORY){const take=Math.min(PAGE,HISTORY-rows.length);const{data,error}=await supabase.from("market_candles").select("instrument_key,timeframe,candle_open_at,candle_close_at,open,high,low,close,volume,is_closed").eq("instrument_key",instrument.instrument_key).eq("timeframe",instrument.timeframe).eq("is_closed",true).order("candle_open_at",{ascending:false}).range(offset,offset+take-1);if(error)throw new Error(error.message);rows.push(...(data||[]));if(!data||data.length<take)break;offset+=take;}return rows.sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));}

async function loadLatestDerivativesSnapshots() {
 const since = new Date(Date.now() - 30 * 60_000).toISOString();
 const detailSince = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
 const { data: marketRows, error: marketError } = await supabase.from("market_derivatives_snapshots")
  .select("instrument_key,observed_at,mark_price,funding_rate,price_change_24h_pct,quote_volume_24h,trade_count_24h")
  .gte("observed_at", since).order("observed_at", { ascending: false }).limit(10000);
 if (marketError) throw new Error("Market features query failed: " + marketError.message);
 const { data: detailRows, error: detailError } = await supabase.from("market_derivatives_detail_snapshots")
  .select("instrument_key,observed_at,open_interest,long_short_ratio,long_account,short_account")
  .gte("observed_at", detailSince).order("observed_at", { ascending: false }).limit(10000);
 if (detailError) throw new Error("Derivatives detail query failed: " + detailError.message);
 const latestMarket = new Map();
 for (const row of marketRows || []) if (!latestMarket.has(row.instrument_key)) latestMarket.set(row.instrument_key, row);
 const details = new Map();
 for (const row of detailRows || []) {
  const list = details.get(row.instrument_key) || [];
  list.push(row);
  details.set(row.instrument_key, list);
 }
 const latest = new Map();
 const keys = new Set([...latestMarket.keys(), ...details.keys()]);
 for (const key of keys) {
  const market = latestMarket.get(key) || null;
  const samples = details.get(key) || [];
  const oiSamples = samples.filter(x => x.open_interest != null).sort((a,b)=>Date.parse(b.observed_at)-Date.parse(a.observed_at));
  const ratioSamples = samples.filter(x => x.long_short_ratio != null).sort((a,b)=>Date.parse(b.observed_at)-Date.parse(a.observed_at));
  const currentOi = oiSamples[0], previousOi = oiSamples[1];
  const oi = currentOi?.open_interest == null ? null : Number(currentOi.open_interest);
  const priorOi = previousOi?.open_interest == null ? null : Number(previousOi.open_interest);
  const oiInterval = currentOi && previousOi ? (Date.parse(currentOi.observed_at)-Date.parse(previousOi.observed_at))/60000 : null;
  const oiPairValid = Number.isFinite(oi) && Number.isFinite(priorOi) && priorOi>0 && Number.isFinite(oiInterval) && oiInterval>=15 && oiInterval<=90;
  const currentRatio = ratioSamples[0];
  const detailTime = currentOi?.observed_at || currentRatio?.observed_at || null;
  latest.set(key, {
   observed_at: market?.observed_at ?? null, market_observed_at: market?.observed_at ?? null,
   mark_price: market?.mark_price ?? null, funding_rate: market?.funding_rate == null ? null : Number(market.funding_rate),
   open_interest: currentOi?.open_interest ?? null, open_interest_observed_at: currentOi?.observed_at ?? null,
   open_interest_change_pct: oiPairValid ? Number(((oi / priorOi - 1) * 100).toFixed(4)) : null,
   oi_change_interval_minutes: oiPairValid ? Number(oiInterval.toFixed(2)) : null,
   long_short_ratio: currentRatio?.long_short_ratio == null ? null : Number(currentRatio.long_short_ratio),
   long_account: currentRatio?.long_account == null ? null : Number(currentRatio.long_account),
   short_account: currentRatio?.short_account == null ? null : Number(currentRatio.short_account),
   long_short_observed_at: currentRatio?.observed_at ?? null,
   detail_observed_at: detailTime,
   detail_fresh_30m: !!detailTime && Date.now()-Date.parse(detailTime)<=30*60000,
   market_fresh_30m: !!market && Date.now()-Date.parse(market.observed_at)<=30*60000,
   price_change_24h_pct: market?.price_change_24h_pct ?? null,
   quote_volume_24h: market?.quote_volume_24h ?? null, trade_count_24h: market?.trade_count_24h ?? null,
  });
 }
 return latest;
}

async function main(){
 const derivatives = await loadLatestDerivativesSnapshots();
 console.log("DERIVATIVES FEATURES LOADED", derivatives.size);
 const allowed=new Set((process.env.MARKET_ASSET_CLASSES||"").split(",").map(x=>x.trim()).filter(Boolean));
 const requested=(process.env.MARKET_INSTRUMENT_KEYS||"").split(",").map(x=>x.trim()).filter(Boolean);
 const marketTypes=new Set((process.env.MARKET_MARKET_TYPES||"").split(",").map(x=>x.trim()).filter(Boolean));
 const all=await loadEnabledMarketInstruments();
 const eligible=all.filter(x=>(!allowed.size||allowed.has(x.asset_class))&&(!marketTypes.size||marketTypes.has(x.market_type)));
 const instruments=requested.length?eligible.filter(x=>requested.includes(x.instrument_key)):eligible;
 if(requested.length&&instruments.length!==new Set(requested).size)throw new Error("Some requested scan instruments were not found, are disabled, or do not match MARKET_ASSET_CLASSES/MARKET_MARKET_TYPES.");
 const scanId=randomUUID(),started=new Date().toISOString();
 const{error:insertError}=await supabase.from("market_scan_runs").insert({scan_id:scanId,started_at:started,status:"running",instruments_seen:instruments.length,metadata:{requested_instrument_keys:requested.length?requested:null,market_types:marketTypes.size?[...marketTypes]:null}});if(insertError)throw new Error(insertError.message);
 let evaluated=0,signals=0,errors=0;const messages=[];
 console.log("MULTI-ASSET SCAN",scanId,"instruments",instruments.length,"filtered",requested.length>0);
 const CONCURRENCY=Math.max(1,Math.min(Number(process.env.MARKET_SCAN_CONCURRENCY||10),20));
 let cursor=0,completed=0;
 async function worker(){
  while(true){
   const index=cursor++;
   if(index>=instruments.length)return;
   const instrument=instruments[index];
   try{
    const candles=await fetchCandles(instrument);
    const higherSeries=buildHigherTimeframeSeries(instrument,candles);
    const derivative=derivatives.get(instrument.instrument_key)||null;
    const result=evaluateCandles(instrument,candles,{higherTimeframes:higherTimeframesAt(higherSeries,candles.at(-1)?.candle_close_at),derivatives:derivative});
    if(!result.eligible){console.log("SKIP",instrument.instrument_key,result.reason);continue;}
    const r=result.result;
    r.features={...r.features,derivatives:{...(r.features?.derivatives||{}),raw:derivative}};
    const{error}=await supabase.from("market_signal_evaluations").upsert({scan_id:scanId,evaluated_at:new Date().toISOString(),...r},{onConflict:"instrument_key,timeframe,candle_open_at"});
    if(error)throw new Error(error.message);
    evaluated++;if(r.is_signal)signals++;
   }catch(e){errors++;messages.push(`${instrument.instrument_key}: ${e.message}`);console.error("ERROR",instrument.instrument_key,e.message);}
   finally{completed++;if(completed%50===0||completed===instruments.length)console.log("PROGRESS",completed,"/",instruments.length,"evaluated",evaluated,"signals",signals,"errors",errors);}
  }
 }
 await Promise.all(Array.from({length:Math.min(CONCURRENCY,instruments.length)},()=>worker()));
 const{error:updateError}=await supabase.from("market_scan_runs").update({completed_at:new Date().toISOString(),status:errors===instruments.length?"failed":"success",instruments_evaluated:evaluated,signals_found:signals,errors_count:errors,error_message:messages.slice(0,20).join(" | ").slice(0,4000)||null,metadata:{history_limit:HISTORY,requested_instrument_keys:requested.length?requested:null,market_types:marketTypes.size?[...marketTypes]:null}}).eq("scan_id",scanId);if(updateError)throw new Error(updateError.message);
 const{data:outcomes,error:outcomeError}=await supabase.rpc("update_market_signal_outcomes");if(outcomeError)console.warn("Outcome update deferred:",outcomeError.message);
 console.log("DONE",scanId,"evaluated",evaluated,"signals",signals,"errors",errors,"outcomes",Array.isArray(outcomes)?outcomes[0]:outcomes);
}
main().catch(e=>{console.error("Market scan failed:",e.message);process.exitCode=1;});