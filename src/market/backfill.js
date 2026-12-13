import "dotenv/config";
import {randomUUID} from "node:crypto";
import {supabase} from "../supabase.js";
import {loadEnabledMarketInstruments} from "./universe.js";
import {fetchInstrumentCandles} from "./providers/index.js";
import {deduplicateCandles,timeframeMinutes,validateCandle} from "./services/normalize.js";
const DAYS=Number(process.env.MARKET_BACKFILL_DAYS||30),DELAY=Number(process.env.MARKET_REQUEST_DELAY_MS||400);
const LIMIT=1000,WRITE_BATCH=250,CONCURRENCY=Math.max(1,Math.min(Number(process.env.MARKET_BACKFILL_CONCURRENCY||3),5)),DAY=86400000;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function save(rows){let saved=0;for(let i=0;i<rows.length;i+=WRITE_BATCH){const{error}=await supabase.from("market_candles").upsert(rows.slice(i,i+WRITE_BATCH),{onConflict:"instrument_key,timeframe,candle_open_at"});if(error)throw new Error(`Candle upsert failed: ${error.message}`);saved+=Math.min(WRITE_BATCH,rows.length-i);}return saved;}
async function backfill(item,start,end){const minutes=timeframeMinutes(item.timeframe);if(!minutes)throw new Error(`Unsupported timeframe ${item.timeframe}`);let cursorEnd=end,fetched=0,validCount=0,saved=0,requests=0;
 while(cursorEnd>=start){const rows=await fetchInstrumentCandles(item,LIMIT,{startTime:start,endTime:cursorEnd});requests++;fetched+=rows.length;if(!rows.length)break;const sorted=rows.sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at)),closed=sorted.filter(x=>x.is_closed),unique=deduplicateCandles(closed),valid=unique.filter(x=>validateCandle(x).length===0);validCount+=valid.length;if(valid.length)saved+=await save(valid);
  const earliest=Date.parse(sorted[0].candle_open_at),nextEnd=earliest-1;if(!Number.isFinite(nextEnd)||nextEnd>=cursorEnd)throw new Error("Backfill pagination did not move backwards.");cursorEnd=nextEnd;
  console.log(`  ${item.instrument_key} page ${requests}: fetched=${rows.length}, valid=${valid.length}, saved=${saved}`);
  if(rows.length<LIMIT)break;await sleep(DELAY);
 }
 return{fetched,valid:validCount,saved,requests};
}
async function main(){if(!Number.isInteger(DAYS)||DAYS<1||DAYS>365)throw new Error("MARKET_BACKFILL_DAYS must be between 1 and 365.");
 const runId=randomUUID(),end=Date.now(),start=end-DAYS*DAY,allItems=await loadEnabledMarketInstruments();
 const requested=[...new Set((process.env.MARKET_INSTRUMENT_KEYS||"").split(",").map(x=>x.trim()).filter(Boolean))];
 const items=requested.length?allItems.filter(x=>requested.includes(x.instrument_key)):allItems;
 if(requested.length&&items.length!==requested.length){const found=new Set(items.map(x=>x.instrument_key));throw new Error(`Requested instruments are missing or disabled: ${requested.filter(x=>!found.has(x)).join(", ")}`);}
 console.log("MULTI-PROVIDER HISTORICAL BACKFILL",runId,"days",DAYS,"instruments",items.length,"filtered",requested.length>0,"concurrency",CONCURRENCY);
 let next=0,done=0,success=0,failed=0;const reports=[];
 const worker=async()=>{while(true){const i=next++;if(i>=items.length)return;const item=items[i],started=Date.now();try{const r=await backfill(item,start,end);reports.push({run_id:runId,instrument_key:item.instrument_key,status:"success",fetched_count:r.fetched,valid_count:r.valid,saved_count:r.saved,duration_ms:Date.now()-started,error_message:null});success++;console.log("BACKFILL OK",item.instrument_key,r);}catch(e){reports.push({run_id:runId,instrument_key:item.instrument_key,status:"failed",fetched_count:0,valid_count:0,saved_count:0,duration_ms:Date.now()-started,error_message:e.message.slice(0,1000)});failed++;console.error("BACKFILL FAILED",item.instrument_key,e.message);}done++;console.log("BACKFILL PROGRESS",done+"/"+items.length,"success",success,"failed",failed);await sleep(DELAY);}};
 await Promise.all(Array.from({length:Math.min(CONCURRENCY,items.length)},worker));
 for(let i=0;i<reports.length;i+=WRITE_BATCH){const{error}=await supabase.from("market_ingestion_runs").insert(reports.slice(i,i+WRITE_BATCH));if(error)console.error("Ingestion report insert failed:",error.message);}
 console.log("BACKFILL COMPLETE","success",success,"failed",failed,"instruments",items.length);if(failed)process.exitCode=2;
}
main().catch(e=>{console.error("Backfill aborted:",e.message);process.exitCode=1;});