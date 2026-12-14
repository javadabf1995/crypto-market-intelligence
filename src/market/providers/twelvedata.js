import {getJson} from "./http.js";
const API="https://api.twelvedata.com/time_series";
const INTERVAL_MS={"1min":60000,"5min":300000,"15min":900000,"30min":1800000,"45min":2700000,"1h":3600000,"2h":7200000,"4h":14400000,"1day":86400000};
const REQUEST_GAP_MS=Math.max(9000,Number(process.env.TWELVEDATA_REQUEST_GAP_MS||9000));
const MAX_RATE_LIMIT_RETRIES=3;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
let requestQueue=Promise.resolve();
let lastRequestAt=0;
async function throttledGetJson(url){
  const task=requestQueue.then(async()=>{
    let attempt=0;
    while(true){
      const wait=Math.max(0,REQUEST_GAP_MS-(Date.now()-lastRequestAt));
      if(wait)await sleep(wait);
      lastRequestAt=Date.now();
      try{return await getJson(url);}
      catch(error){
        const message=error.message||String(error);
        if(!/HTTP 429\\b/.test(message)||attempt>=MAX_RATE_LIMIT_RETRIES)throw error;
        attempt++;
        const retryDelay=65000;
        console.warn(`Twelve Data rate limit reached; retry ${attempt}/${MAX_RATE_LIMIT_RETRIES} in ${retryDelay}ms.`);
        await sleep(retryDelay);
      }
    }
  });
  requestQueue=task.catch(()=>{});
  return task;
}
function formatDate(ms){return new Date(ms).toISOString().replace("T"," ").slice(0,19);}
export async function fetchCandles(instrument,limit=500,options={}){
 const key=process.env.TWELVEDATA_API_KEY;if(!key)throw new Error("TWELVEDATA_API_KEY is not configured.");
 const url=new URL(API);url.searchParams.set("symbol",instrument.symbol);url.searchParams.set("interval",instrument.timeframe);url.searchParams.set("outputsize",String(Math.min(Math.max(limit,1),5000)));url.searchParams.set("timezone","UTC");url.searchParams.set("apikey",key);
 if(Number.isFinite(options.startTime))url.searchParams.set("start_date",formatDate(options.startTime));
 if(Number.isFinite(options.endTime))url.searchParams.set("end_date",formatDate(options.endTime));
 const result=await throttledGetJson(url);if(result.status==="error"||!Array.isArray(result.values))throw new Error(result.message||"Unexpected Twelve Data response.");
 const duration=INTERVAL_MS[instrument.timeframe];if(!duration)throw new Error(`Unsupported Twelve Data timeframe: ${instrument.timeframe}`);
 return result.values.map(r=>{const openAt=new Date(`${r.datetime.replace(" ","T")}Z`),closeAt=new Date(openAt.getTime()+duration),volume=r.volume===undefined?null:Number(r.volume);return{instrument_key:instrument.instrument_key,provider:"twelvedata",timeframe:instrument.timeframe,candle_open_at:openAt.toISOString(),candle_close_at:closeAt.toISOString(),open:Number(r.open),high:Number(r.high),low:Number(r.low),close:Number(r.close),volume:Number.isFinite(volume)?volume:null,quote_volume:null,trade_count:null,taker_buy_base_volume:null,taker_buy_quote_volume:null,is_closed:closeAt.getTime()<=Date.now(),raw_data:r};}).sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));
}
