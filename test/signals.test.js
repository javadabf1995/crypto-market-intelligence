import test from "node:test";import assert from "node:assert/strict";
import {ema,rsi,aggregateCandles} from "../src/market/services/indicators.js";
import {evaluateCandles} from "../src/market/services/signals.js";
import {validateCandle,deduplicateCandles,inspectCandleSeries} from "../src/market/services/normalize.js";
function candles({count=80,trend="flat",volume=100,tf="5m"}={}){const step=tf==="15min"?15:5;return Array.from({length:count},(_,i)=>{const close=trend==="up"?100+i*.3:trend==="down"?140-i*.3:100+Math.sin(i)*.05,open=close-(trend==="up"?.12:.02);return{instrument_key:"TEST:ABC",timeframe:tf,candle_open_at:new Date(Date.UTC(2026,0,1,0,i*step)).toISOString(),candle_close_at:new Date(Date.UTC(2026,0,1,0,i*step+step)-1).toISOString(),open,high:Math.max(open,close)+.15,low:Math.min(open,close)-.15,close,volume:i===count-1?volume*3:volume,is_closed:true};});}
test("EMA warmup",()=>{const v=ema([1,2,3,4,5],3);assert.equal(v[0],null);assert.equal(v[2],2);});
test("RSI monotonic rise",()=>assert.equal(rsi(Array.from({length:20},(_,i)=>100+i)).at(-1),100));
test("aggregate only complete contiguous bars",()=>assert.equal(aggregateCandles(candles({count:6,trend:"up"}),5,15).length,2));
test("validation catches OHLC and future timestamps",()=>{const c=candles()[0];assert.deepEqual(validateCandle(c,{now:Date.parse(c.candle_close_at)+1000}),[]);assert.ok(validateCandle({...c,high:1}).includes("INVALID_HIGH"));assert.ok(validateCandle({...c,candle_open_at:new Date(Date.now()+120000).toISOString()}).includes("FUTURE_CANDLE"));});
test("dedupe prefers closed version",()=>{const c=candles()[0],v=deduplicateCandles([c,{...c,is_closed:false}]);assert.equal(v.length,1);assert.equal(v[0].is_closed,true);});
test("series inspection detects gaps",()=>{const c=candles({count:3}),v=[c[0],{...c[2],candle_open_at:new Date(Date.parse(c[2].candle_open_at)+300000).toISOString()}];assert.equal(inspectCandleSeries(v,"5m").gapCount,1);});
test("confirmed breakout is classified but not emitted as an early signal",()=>{const c=candles({trend:"up"}),r=evaluateCandles({instrument_key:"TEST:ABC",asset_class:"crypto",provider:"toobit",timeframe:"5m"},c,{now:Date.parse(c.at(-1).candle_close_at)+1000});assert.equal(r.eligible,true);assert.notEqual(r.result.signal_stage,"PRE_MOVE");assert.equal(r.result.is_signal,false);});
test("FX volume may be null",()=>{const c=candles({trend:"up",tf:"15min"}).map(x=>({...x,volume:null})),r=evaluateCandles({instrument_key:"FX:EURUSD",asset_class:"forex",provider:"twelvedata",timeframe:"15min"},c,{now:Date.parse(c.at(-1).candle_close_at)+1000});assert.equal(r.eligible,true);assert.equal(r.result.volume_ratio,null);});
test("fresh derivatives influence score but stale derivatives do not",()=>{
 const c=candles({trend:"up"}),instrument={instrument_key:"TEST:ABC",asset_class:"crypto",provider:"toobit",timeframe:"5m"},now=Date.parse(c.at(-1).candle_close_at)+1000;
 const base=evaluateCandles(instrument,c,{now});
 const fresh={detail_fresh_30m:true,market_fresh_30m:true,detail_observed_at:new Date(now-2*60000).toISOString(),market_observed_at:new Date(now-2*60000).toISOString(),open_interest_change_pct:2,oi_change_interval_minutes:60,long_short_ratio:1.3,long_account:.56,funding_rate:.0001};
 const enriched=evaluateCandles(instrument,c,{now,derivatives:fresh});
 const stale=evaluateCandles(instrument,c,{now,derivatives:{...fresh,detail_fresh_30m:false}});
 assert.ok(enriched.result.score>base.result.score);
 assert.equal(stale.result.score,base.result.score);
 assert.ok(enriched.result.reasons.some(x=>x.reason==="OPEN_INTEREST_EXPANSION_FRESH_15_90M"));
});

test("crypto pre-move signal is blocked when volume data is missing",()=>{const c=candles({trend:"up"}).map(x=>({...x,volume:null})),r=evaluateCandles({instrument_key:"TEST:ABC",asset_class:"crypto",provider:"toobit",timeframe:"5m"},c,{now:Date.parse(c.at(-1).candle_close_at)+1000});assert.equal(r.eligible,true);assert.equal(r.result.volume_ratio,null);assert.notEqual(r.result.signal_stage,"PRE_MOVE");assert.equal(r.result.is_signal,false);});
