import "dotenv/config";
import {randomUUID} from "node:crypto";
import {supabase} from "../supabase.js";
import {loadEnabledMarketInstruments} from "./universe.js";
import {aggregateCandles} from "./services/indicators.js";
import {evaluateCandles} from "./services/signals.js";
import {timeframeMinutes} from "./services/normalize.js";
const HISTORY=Number(process.env.MARKET_SCAN_HISTORY||2000),PAGE=500;
async function fetchCandles(instrument){const rows=[];let offset=0;while(rows.length<HISTORY){const take=Math.min(PAGE,HISTORY-rows.length);const{data,error}=await supabase.from("market_candles").select("instrument_key,timeframe,candle_open_at,candle_close_at,open,high,low,close,volume,is_closed").eq("instrument_key",instrument.instrument_key).eq("timeframe",instrument.timeframe).eq("is_closed",true).order("candle_open_at",{ascending:false}).range(offset,offset+take-1);if(error)throw new Error(error.message);rows.push(...(data||[]));if(!data||data.length<take)break;offset+=take;}return rows.sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));}
function higher(instrument,c){const base=timeframeMinutes(instrument.timeframe);if(!base)return{};const targets=base===5?[15,60,240]:base===15?[60,240]:base===60?[240]:[];return Object.fromEntries(targets.map(m=>[`${m}m`,aggregateCandles(c,base,m)]));}
async function main(){
 const allowed=new Set((process.env.MARKET_ASSET_CLASSES||"").split(",").map(x=>x.trim()).filter(Boolean));
 const all=await loadEnabledMarketInstruments(),instruments=allowed.size?all.filter(x=>allowed.has(x.asset_class)):all,scanId=randomUUID(),started=new Date().toISOString();
 const{error:insertError}=await supabase.from("market_scan_runs").insert({scan_id:scanId,started_at:started,status:"running",instruments_seen:instruments.length});if(insertError)throw new Error(insertError.message);
 let evaluated=0,signals=0,errors=0;const messages=[];
 console.log("MULTI-ASSET SCAN",scanId,"instruments",instruments.length);
 for(const instrument of instruments){try{const candles=await fetchCandles(instrument),result=evaluateCandles(instrument,candles,{higherTimeframes:higher(instrument,candles)});if(!result.eligible){console.log("SKIP",instrument.instrument_key,result.reason);continue;}const r=result.result,{error}=await supabase.from("market_signal_evaluations").upsert({scan_id:scanId,evaluated_at:new Date().toISOString(),...r},{onConflict:"instrument_key,timeframe,candle_open_at",ignoreDuplicates:true});if(error)throw new Error(error.message);evaluated++;if(r.is_signal)signals++;console.log(r.is_signal?"SIGNAL":r.signal_stage,instrument.instrument_key,"score",r.score,"stage",r.signal_stage,"mtf",r.mtf_alignment);}catch(e){errors++;messages.push(`${instrument.instrument_key}: ${e.message}`);console.error("ERROR",instrument.instrument_key,e.message);}}
 const{error:updateError}=await supabase.from("market_scan_runs").update({completed_at:new Date().toISOString(),status:errors===instruments.length?"failed":"success",instruments_evaluated:evaluated,signals_found:signals,errors_count:errors,error_message:messages.slice(0,20).join(" | ").slice(0,4000)||null,metadata:{history_limit:HISTORY}}).eq("scan_id",scanId);if(updateError)throw new Error(updateError.message);
 const{data:outcomes,error:outcomeError}=await supabase.rpc("update_market_signal_outcomes");if(outcomeError)console.warn("Outcome update deferred:",outcomeError.message);
 console.log("DONE",scanId,"evaluated",evaluated,"signals",signals,"errors",errors,"outcomes",Array.isArray(outcomes)?outcomes[0]:outcomes);
}
main().catch(e=>{console.error("Market scan failed:",e.message);process.exitCode=1;});