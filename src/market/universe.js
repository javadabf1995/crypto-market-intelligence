import "dotenv/config";
import {supabase} from "../supabase.js";
import {loadInstruments} from "./config.js";
import {getJson} from "./providers/http.js";
import {fileURLToPath} from "node:url";
import {normalizeToobitSpotSymbols,normalizeToobitFuturesContracts} from "./services/toobit-normalize.js";
const API="https://api.toobit.com";
const row=x=>({instrument_key:x.instrument_key,asset_class:x.asset_class,symbol:x.symbol,base_asset:x.base_asset??null,quote_asset:x.quote_asset??null,provider:x.provider,market_type:x.market_type??null,timeframe:x.timeframe,quote_currency:x.quote_currency??null,enabled:x.enabled,metadata:{...(x.metadata??{}),notes:x.notes??x.metadata?.notes??null}});
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function transientDatabaseError(error){const message=String(error?.message||error||"").toLowerCase();return /timeout|timed out|temporar|connection terminated|connection reset|fetch failed|502|503|504|429|57p03/.test(message);}
async function upsert(rows,size=100){let n=0;for(let i=0;i<rows.length;i+=size){let lastError;for(let attempt=0;attempt<4;attempt++){try{const{error}=await supabase.from("market_instruments").upsert(rows.slice(i,i+size),{onConflict:"instrument_key"});if(!error){lastError=null;break;}lastError=error;if(!transientDatabaseError(error))break;}catch(error){lastError=error;if(!transientDatabaseError(error))break;}if(attempt<3)await wait(1000*2**attempt);}if(lastError)throw new Error(`Instrument upsert failed after retries: ${lastError.message||lastError}`);n+=Math.min(size,rows.length-i);}return n;}
export async function syncConfiguredInstruments(){const cfg=await loadInstruments(),enable=process.env.ENABLE_TWELVEDATA_MARKETS==="true"&&!!process.env.TWELVEDATA_API_KEY;const rows=cfg.map(x=>row({...x,enabled:x.provider==="twelvedata"?(enable&&x.enabled):x.enabled}));return{saved:await upsert(rows),twelveDataEnabled:enable};}
async function syncToobitMarketType(items, marketType) {
 if(!items.length) throw new Error(`No tradable Toobit ${marketType} instruments returned.`);
 const saved=await upsert(items.map(row),25),keys=new Set(items.map(x=>x.instrument_key));
 const{data:old,error}=await supabase.from("market_instruments").select("instrument_key")
  .eq("provider","toobit").eq("market_type",marketType).eq("enabled",true);
 if(error) throw new Error(error.message);
 const stale=(old||[]).map(x=>x.instrument_key).filter(x=>!keys.has(x));
 for(let i=0;i<stale.length;i+=250){
  const{error:e}=await supabase.from("market_instruments").update({enabled:false}).in("instrument_key",stale.slice(i,i+250));
  if(e) throw new Error(e.message);
 }
 return{discovered:items.length,saved,disabled:stale.length};
}
export async function syncToobitUniverse(){
 const info=await getJson(new URL(`${API}/api/v1/exchangeInfo`));
 const quotes=new Set((process.env.TOOBIT_QUOTE_ASSETS||"USDT").split(",").map(x=>x.trim().toUpperCase()).filter(Boolean));
 const spot=normalizeToobitSpotSymbols(info,quotes);
 const futures=normalizeToobitFuturesContracts(info,quotes);
 const spotResult=await syncToobitMarketType(spot,"spot");
 const futuresResult=await syncToobitMarketType(futures,"futures");
 return{spot:spotResult,futures:futuresResult};
}
export async function loadEnabledMarketInstruments(){const rows=[];let from=0;while(true){const{data,error}=await supabase.from("market_instruments").select("instrument_key,asset_class,symbol,base_asset,quote_asset,provider,market_type,timeframe,quote_currency,enabled,metadata").eq("enabled",true).order("instrument_key").range(from,from+999);if(error)throw new Error(error.message);rows.push(...(data||[]));if(!data||data.length<1000)break;from+=1000;}return rows;}
async function main(){const c=await syncConfiguredInstruments(),t=await syncToobitUniverse();console.log("Configured",c.saved,"TwelveData enabled",c.twelveDataEnabled,"Toobit spot",t.spot.discovered,"futures",t.futures.discovered);}
if(process.argv[1]&&fileURLToPath(import.meta.url)===process.argv[1])main().catch(e=>{console.error(e.message);process.exitCode=1;});
