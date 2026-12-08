import "dotenv/config";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

const args = Object.fromEntries(process.argv.slice(2).reduce((a,v,i,arr)=>{
  if (v.startsWith("--")) a.push([v.slice(2),arr[i+1] && !arr[i+1].startsWith("--") ? arr[i+1] : "true"]);
  return a;
},[]));
const symbol = (args.symbol || "BTCUSDT").toUpperCase();
const interval = args.interval || "1m";
const limit = Math.min(Math.max(Number(args.limit || 500),1),1000);
const selected = (args.exchanges || "toobit,binance,bybit,okx,gate,kucoin").split(",").map(x=>x.trim().toLowerCase());
const timeout = Number(process.env.MARKET_REQUEST_TIMEOUT_MS || 15000);

async function json(url) {
  const response = await fetch(url,{headers:{"user-agent":"market-intelligence-research/2.0"},signal:AbortSignal.timeout(timeout)});
  if(!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}`);
  return response.json();
}
function timeframeMs(value) {
  const m = value.match(/^(\\d+)(m|h|d)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  return n * ({m:60000,h:3600000,d:86400000})[m[2].toLowerCase()];
}
function norm(exchange, r) {
  let t,o,h,l,c,v,quoteVolume;
  if(exchange==="binance" || exchange==="toobit") {
    [t,o,h,l,c,v]=r; quoteVolume=Number(r[7]);
  } else if(exchange==="bybit") {
    [t,o,h,l,c,v,quoteVolume]=r;
  } else if(exchange==="okx") {
    [t,o,h,l,c,v,quoteVolume]=r;
  } else if(exchange==="gate") {
    // Gate spot candles: [timestamp, volume, close, high, low, open, quote amount]
    [t,v,c,h,l,o,quoteVolume]=r;
    t=Number(t)*1000;
  } else if(exchange==="kucoin") {
    // KuCoin: [timestamp seconds, open, close, high, low, volume, turnover]
    [t,o,c,h,l,v,quoteVolume]=r;
    t=Number(t)*1000;
  }
  const openMs = Number(t);
  const duration = timeframeMs(interval);
  const isClosed = duration ? openMs + duration <= Date.now() : null;
  return {exchange,open_time:new Date(openMs).toISOString(),open:Number(o),high:Number(h),low:Number(l),close:Number(c),volume:Number(v),quote_volume:Number(quoteVolume),is_closed:isClosed};
}
function intervalMap(exchange, value) {
  if(exchange==="bybit") return ({ "1m":"1","3m":"3","5m":"5","15m":"15","30m":"30","1h":"60","4h":"240","1d":"D" })[value] || value;
  if(exchange==="kucoin") return ({ "1m":"1min","3m":"3min","5m":"5min","15m":"15min","30m":"30min","1h":"1hour","4h":"4hour","1d":"1day" })[value] || value;
  return value;
}
function exchangeSymbol(exchange, s) {
  if(exchange==="okx" || exchange==="kucoin") return s.replace(/([A-Z0-9]+)(USDT|USDC|BTC|ETH)$/,(m,b,q)=>`${b}-${q}`);
  if(exchange==="gate") return s.replace(/([A-Z0-9]+)(USDT|USDC|BTC|ETH)$/,(m,b,q)=>`${b}_${q}`);
  return s;
}
async function fetchExchange(exchange) {
  const sym=exchangeSymbol(exchange,symbol);
  let url, rows;
  const iv=intervalMap(exchange,interval);
  if(exchange==="binance") {
    url=new URL("https://data-api.binance.vision/api/v3/klines");
    url.searchParams.set("symbol",sym);url.searchParams.set("interval",iv);url.searchParams.set("limit",String(limit));
    rows=await json(url);
  } else if(exchange==="toobit") {
    // Confirm the exact spot symbol exists before requesting candles.
    const info=await json("https://api.toobit.com/api/v1/exchangeInfo");
    const match=(info.symbols||[]).find(x=>x.symbol===sym);
    if(!match) throw new Error(`Exact spot symbol ${sym} is not listed by Toobit exchangeInfo.`);
    url=new URL("https://api.toobit.com/quote/v1/klines");
    url.searchParams.set("symbol",sym);url.searchParams.set("interval",iv);url.searchParams.set("limit",String(limit));
    const duration=timeframeMs(interval);
    if(duration){url.searchParams.set("startTime",String(Date.now()-duration*limit));url.searchParams.set("endTime",String(Date.now()));}
    rows=await json(url);
  } else if(exchange==="bybit") {
    url=new URL("https://api.bybit.com/v5/market/kline");
    url.searchParams.set("category","spot");url.searchParams.set("symbol",sym);url.searchParams.set("interval",iv);url.searchParams.set("limit",String(Math.min(limit,1000)));
    const result=await json(url);if(result.retCode!==0) throw new Error(result.retMsg);rows=result.result?.list||[];
  } else if(exchange==="okx") {
    url=new URL("https://www.okx.com/api/v5/market/candles");
    url.searchParams.set("instId",sym);url.searchParams.set("bar",iv);url.searchParams.set("limit",String(Math.min(limit,300)));
    const result=await json(url);if(result.code!=="0") throw new Error(result.msg);rows=result.data||[];
  } else if(exchange==="gate") {
    url=new URL("https://api.gateio.ws/api/v4/spot/candlesticks");
    url.searchParams.set("currency_pair",sym);url.searchParams.set("interval",iv);url.searchParams.set("limit",String(Math.min(limit,1000)));
    rows=await json(url);
  } else if(exchange==="kucoin") {
    url=new URL("https://api.kucoin.com/api/v1/market/candles");
    url.searchParams.set("symbol",sym);url.searchParams.set("type",iv);
    const result=await json(url);if(result.code!=="200000") throw new Error(result.msg);rows=(result.data||[]).slice(0,limit);
  } else throw new Error("Unsupported exchange.");
  if(!Array.isArray(rows)||!rows.length) throw new Error("No candle data returned.");
  const candles=rows.map(r=>norm(exchange,r)).filter(c=>Number.isFinite(Date.parse(c.open_time))&&[c.open,c.high,c.low,c.close].every(x=>Number.isFinite(x)&&x>0));
  candles.sort((a,b)=>Date.parse(a.open_time)-Date.parse(b.open_time));
  return {exchange,requested_symbol:symbol,exchange_symbol:sym,interval,returned:candles.length,first_open:candles[0]?.open_time,last_open:candles.at(-1)?.open_time,candles};
}
async function main(){
  console.log(`Cross-exchange OHLCV research: ${symbol} ${interval} (${selected.join(", ")})`);
  const results=await Promise.all(selected.map(async exchange=>{
    try {const result=await fetchExchange(exchange);console.log(`OK ${exchange}: ${result.returned} candles | ${result.first_open} -> ${result.last_open}`);return result;}
    catch(error){console.error(`FAIL ${exchange}: ${error.message}`);return {exchange,status:"failed",error:error.message};}
  }));
  const successful=results.filter(x=>x.candles?.length);
  const report={generated_at:new Date().toISOString(),requested_symbol:symbol,interval,warning:"Symbols and quote currencies must be identity-checked before comparing price levels. This report compares returned OHLCV only and does not infer pump causes.",results};
  const outDir=path.resolve("data/exchange-research");await mkdir(outDir,{recursive:true});
  const file=path.join(outDir,`${symbol}_${interval}_${Date.now()}.json`);
  await writeFile(file,JSON.stringify(report,null,2),"utf8");
  console.log(`\nSuccessful exchanges: ${successful.length}/${selected.length}`);
  console.log(`Report: ${file}`);
  if(!successful.length) process.exitCode=2;
}
main().catch(error=>{console.error(error.message);process.exitCode=1;});
