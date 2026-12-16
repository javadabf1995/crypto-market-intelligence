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
 for (const [key, market] of latestMarket) {
  const samples = details.get(key) || [];
  const oiSamples = samples.filter(x => x.open_interest != null);
  const ratioSamples = samples.filter(x => x.long_short_ratio != null);
  const currentOi = oiSamples[0], previousOi = oiSamples[1];
  const oi = currentOi?.open_interest == null ? null : Number(currentOi.open_interest);
  const priorOi = previousOi?.open_interest == null ? null : Number(previousOi.open_interest);
  const currentRatio = ratioSamples[0];
  latest.set(key, {
   observed_at: market.observed_at, mark_price: market.mark_price,
   funding_rate: market.funding_rate,
   open_interest: currentOi?.open_interest ?? null,
   open_interest_observed_at: currentOi?.observed_at ?? null,
   open_interest_change_pct: Number.isFinite(oi) && Number.isFinite(priorOi) && priorOi > 0
    ? Number(((oi / priorOi - 1) * 100).toFixed(4)) : null,
   long_short_ratio: currentRatio?.long_short_ratio ?? null,
   long_account: currentRatio?.long_account ?? null,
   short_account: currentRatio?.short_account ?? null,
   long_short_observed_at: currentRatio?.observed_at ?? null,
   price_change_24h_pct: market.price_change_24h_pct,
   quote_volume_24h: market.quote_volume_24h, trade_count_24h: market.trade_count_24h,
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
    const result=evaluateCandles(instrument,candles,{higherTimeframes:higherTimeframesAt(higherSeries,candles.at(-1)?.candle_close_at)});
    if(!result.eligible){console.log("SKIP",instrument.instrument_key,result.reason);continue;}
    const r=result.result,derivative=derivatives.get(instrument.instrument_key)||null;
    if (derivative) {
     derivative.stale = Date.now() - Date.parse(derivative.observed_at) > 20 * 60_000;
     derivative.open_interest_stale = !derivative.open_interest_observed_at || Date.now() - Date.parse(derivative.open_interest_observed_at) > 20 * 60_000;
     derivative.long_short_stale = !derivative.long_short_observed_at || Date.now() - Date.parse(derivative.long_short_observed_at) > 20 * 60_000;
    }
    r.features={...r.features,derivatives:derivative};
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