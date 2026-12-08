import test from "node:test";
import assert from "node:assert/strict";
import { evaluateCandles } from "../src/market/services/signals.js";
import { deduplicateCandles, validateCandle } from "../src/market/services/normalize.js";

function candles({ count=40, rising=false, volume=100 }={}) {
  return Array.from({length:count},(_,i)=>{
    const close = rising ? 100 + i*0.45 : 100 + Math.sin(i)*0.08;
    return {
      instrument_key:"TEST:ABC", timeframe:"5m",
      candle_open_at:new Date(Date.UTC(2026,0,1,0,i*5)).toISOString(),
      candle_close_at:new Date(Date.UTC(2026,0,1,0,i*5+5)).toISOString(),
      open:close-0.05, high:close+0.12, low:close-0.12, close,
      volume: i===count-1 ? volume*3 : volume, is_closed:true
    };
  });
}

test("validates OHLC candle integrity",()=>{
  const c=candles()[0];
  assert.deepEqual(validateCandle(c),[]);
  assert.ok(validateCandle({...c,high:1}).includes("INVALID_HIGH"));
});

test("deduplicates by instrument, timeframe and open time",()=>{
  const rows=candles({count:2});
  assert.equal(deduplicateCandles([...rows,rows[0]]).length,2);
});

test("rejects insufficient candle history",()=>{
  const result=evaluateCandles({asset_class:"crypto",instrument_key:"TEST",timeframe:"5m"},candles({count:12}));
  assert.equal(result.eligible,false);
  assert.equal(result.reason,"NOT_ENOUGH_CANDLES");
});

test("evaluates FX without assuming centralized traded volume",()=>{
  const instrument={asset_class:"forex",instrument_key:"FX:EURUSD",provider:"twelvedata",timeframe:"5min"};
  const series=candles({count:40,rising:true,volume:0}).map(c=>({...c,volume:null}));
  const result=evaluateCandles(instrument,series);
  assert.equal(result.eligible,true);
  assert.equal(result.result.volume_ratio,null);
  assert.equal(result.result.is_signal,true);
});
