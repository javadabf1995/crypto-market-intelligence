import "dotenv/config";
import {randomUUID} from "node:crypto";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import {dirname} from "node:path";
import {fileURLToPath} from "node:url";
import {supabase} from "../supabase.js";
import {loadEnabledMarketInstruments} from "./universe.js";
import {fetchInstrumentCandles} from "./providers/index.js";
import {deduplicateCandles,validateCandle,timeframeMinutes} from "./services/normalize.js";
const LOOKBACK=Number(process.env.MARKET_CANDLE_LOOKBACK||500),INCREMENTAL_LIMIT=Number(process.env.MARKET_INCREMENTAL_LIMIT||100);
const DELAY=Number(process.env.MARKET_REQUEST_DELAY_MS||300),CONCURRENCY=Math.max(1,Math.min(Number(process.env.MARKET_CONCURRENCY||4),10));
const RETRIES=4,BATCH=500,REPORT_BATCH=250,PENDING=fileURLToPath(new URL("../../data/market-collect-pending.json",import.meta.url));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function retryable(e){return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|timeout|UND_ERR|HTTP 408|HTTP 425|HTTP 429|HTTP 5\d\d/i.test(`${e?.message||""} ${e?.cause?.message||""}`);}
async function retry(label,fn){for(let i=1;i<=RETRIES;i++){try{return await fn();}catch(e){if(i===RETRIES||!retryable(e))throw e;const delay=Math.min(1000*2**(i-1),8000);console.warn(label,"retry",i,"in",delay,e.message);await sleep(delay);}}}
const instrumentRow=x=>({instrument_key:x.instrument_key,asset_class:x.asset_class,symbol:x.symbol,base_asset:x.base_asset??null,quote_asset:x.quote_asset??null,provider:x.provider,market_type:x.market_type??null,timeframe:x.timeframe,quote_currency:x.quote_currency??null,enabled:x.enabled,metadata:{...(x.metadata??{}),notes:x.notes??x.metadata?.notes??null}});
async function persistPending(keys){await mkdir(dirname(PENDING),{recursive:true});await writeFile(PENDING,JSON.stringify([...keys],null,2),"utf8");}
async function loadPending(){try{const x=JSON.parse(await readFile(PENDING,"utf8"));if(!Array.isArray(x))throw new Error("Pending file must contain an array.");return new Set(x);}catch(e){if(e.code==="ENOENT")throw new Error("Pending file not found. Run a normal collection first.");throw e;}}
async function register(items){
 const rows=items.map(instrumentRow);
 console.log("INSTRUMENT REGISTRATION START",rows.length,"rows; batch size 250");
 for(let i=0;i<rows.length;i+=250){
  const batch=rows.slice(i,i+250),batchNo=Math.floor(i/250)+1;
  console.log("INSTRUMENT REGISTRATION BATCH",batchNo,"of",Math.ceil(rows.length/250),"started");
  await retry("Instrument registration batch "+batchNo,async()=>{const{error}=await supabase.from("market_instruments").upsert(batch,{onConflict:"instrument_key"});if(error)throw new Error(error.message);});
  console.log("INSTRUMENT REGISTRATION BATCH",batchNo,"completed");
 }
 console.log("INSTRUMENT REGISTRATION COMPLETED");
}
async function latestClosed(instrument){const{data,error}=await supabase.from("market_candles").select("candle_open_at").eq("instrument_key",instrument.instrument_key).eq("timeframe",instrument.timeframe).eq("is_closed",true).order("candle_open_at",{ascending:false}).limit(1).maybeSingle();if(error)throw new Error(`Latest candle query failed: ${error.message}`);return data?.candle_open_at??null;}
async function saveCandles(rows,key){let saved=0;for(let i=0;i<rows.length;i+=BATCH){const batch=rows.slice(i,i+BATCH);await retry(`${key} candle batch`,async()=>{const{error}=await supabase.from("market_candles").upsert(batch,{onConflict:"instrument_key,timeframe,candle_open_at"});if(error)throw new Error(error.message);});saved+=batch.length;}return saved;}
async function processInstrument(item,runId){const start=Date.now();let fetchedCount=0,validCount=0,savedCount=0;try{
 const minutes=timeframeMinutes(item.timeframe),last=await latestClosed(item);let limit=LOOKBACK,options={};
 if(last&&minutes){const duration=minutes*60000,now=Date.now(),maxBackfill=now-LOOKBACK*duration;options.startTime=Math.max(Date.parse(last)-duration,maxBackfill);options.endTime=now;limit=INCREMENTAL_LIMIT;}
 const fetched=await retry(`${item.instrument_key} provider`,()=>fetchInstrumentCandles(item,limit,options));fetchedCount=fetched.length;
 if(fetchedCount===0){
  console.warn("[SKIPPED]",item.instrument_key,"provider returned an empty candle series; no candles are available for this request.");
  return{success:true,skipped:true,runRow:null};
 }
 const unique=deduplicateCandles(fetched),valid=unique.filter(c=>validateCandle(c).length===0);validCount=valid.length;
 if(!valid.length)throw new Error(`Provider returned ${fetchedCount} candles, but none passed validation.`);
 savedCount=await saveCandles(valid,item.instrument_key);
 return{success:true,runRow:{run_id:runId,instrument_key:item.instrument_key,status:"success",fetched_count:fetchedCount,valid_count:validCount,saved_count:savedCount,duration_ms:Date.now()-start,error_message:null}};
 }catch(e){console.error("[FAILED]",item.instrument_key,e.message);return{success:false,runRow:{run_id:runId,instrument_key:item.instrument_key,status:"failed",fetched_count:fetchedCount,valid_count:validCount,saved_count:savedCount,duration_ms:Date.now()-start,error_message:e.message.slice(0,1000)}};}}
async function saveReports(rows){for(let i=0;i<rows.length;i+=REPORT_BATCH)try{const{error}=await supabase.from("market_ingestion_runs").insert(rows.slice(i,i+REPORT_BATCH));if(error)throw error;}catch(e){console.error("WARNING: ingestion report batch failed:",e.message);}}
async function main(){const runId=randomUUID(),all=await loadEnabledMarketInstruments(),requested=(process.env.MARKET_INSTRUMENT_KEYS||"").split(",").map(x=>x.trim()).filter(Boolean);let items=requested.length?all.filter(x=>requested.includes(x.instrument_key)):all;if(requested.length&&items.length!==requested.length)throw new Error("Some requested instruments were not found or are disabled.");
 const marketTypes=new Set((process.env.MARKET_MARKET_TYPES||"").split(",").map(x=>x.trim()).filter(Boolean));if(marketTypes.size)items=items.filter(x=>marketTypes.has(x.market_type));if(requested.length&&items.length!==requested.length)throw new Error("Some requested instruments were not found, are disabled, or do not match MARKET_MARKET_TYPES.");
 const retryOnly=process.env.MARKET_RETRY_FAILED_ONLY==="true";let pending=retryOnly?await loadPending():new Set(items.map(x=>x.instrument_key));if(retryOnly)items=items.filter(x=>pending.has(x.instrument_key));else await persistPending(pending);
 console.log("OPTIMIZED INCREMENTAL COLLECTION",runId,"selected",items.length,"concurrency",CONCURRENCY,"delay",DELAY,"initial lookback",LOOKBACK,"incremental limit",INCREMENTAL_LIMIT,"retry only",retryOnly);
 if(!items.length){console.log("No pending instruments.");return;}await register(items);
 let next=0,done=0,ok=0,skipped=0,failed=0;const reports=[];let chain=Promise.resolve();
 const worker=async()=>{while(true){const i=next++;if(i>=items.length)return;const item=items[i],result=await processInstrument(item,runId);reports.push(...(result.runRow?[result.runRow]:[]));if(result.success){if(result.skipped)skipped++;else ok++;pending.delete(item.instrument_key);}else failed++;done++;const snapshot=[...pending];chain=chain.then(()=>persistPending(snapshot));await chain;console.log("PROGRESS",done+"/"+items.length,"success",ok,"failed",failed,"remaining",pending.size);await sleep(DELAY);}};
 await Promise.all(Array.from({length:Math.min(CONCURRENCY,items.length)},worker));await chain;await saveReports(reports);
 console.log("COLLECTION FINISHED","processed",done,"success",ok,"skipped_no_data",skipped,"failed",failed,"remaining",pending.size);if(failed)process.exitCode=2;
}
main().catch(e=>{console.error("Market collection aborted:",e.message);process.exitCode=1;});
