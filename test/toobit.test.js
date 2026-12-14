import test from "node:test";
import assert from "node:assert/strict";
import { normalizeToobitSpotSymbols, normalizeToobitFuturesContracts } from "../src/market/services/toobit-normalize.js";
import { normalizeToobitKline } from "../src/market/providers/toobit.js";

test("Toobit universe includes only tradable spot symbols for allowed quote assets", () => {
  const result = normalizeToobitSpotSymbols({
    symbols: [
      { symbol: "AAAUSDT", status: "TRADING", baseAsset: "AAA", quoteAsset: "USDT" },
      { symbol: "BBBUSDT", status: "OFFLINE", baseAsset: "BBB", quoteAsset: "USDT" },
      { symbol: "CCCUSDC", status: "TRADING", baseAsset: "CCC", quoteAsset: "USDC" },
    ],
  }, ["USDT"]);

  assert.equal(result.length, 1);
  assert.equal(result[0].instrument_key, "TOOBIT:AAAUSDT");
  assert.equal(result[0].provider, "toobit");
  assert.equal(result[0].market_type, "spot");
  assert.equal(result[0].timeframe, "5m");
});

test("Toobit kline normalization calculates close time instead of reading deprecated index 6", () => {
  const instrument = {
    instrument_key: "TOOBIT:AAAUSDT",
    symbol: "AAAUSDT",
    timeframe: "5m",
  };
  const openTime = 1_700_000_000_000;
  const candle = normalizeToobitKline(
    instrument,
    [openTime, "1", "1.2", "0.9", "1.1", "123", 0, "135", 9, "70", "77"],
    openTime + 300_000,
  );

  assert.equal(candle.open, 1);
  assert.equal(candle.high, 1.2);
  assert.equal(candle.low, 0.9);
  assert.equal(candle.close, 1.1);
  assert.equal(candle.volume, 123);
  assert.equal(candle.quote_volume, 135);
  assert.equal(candle.trade_count, 9);
  assert.equal(candle.is_closed, true);
  assert.equal(Date.parse(candle.candle_close_at), openTime + 300_000 - 1);
});

test("Toobit futures universe includes only active linear USDT contracts", () => {
  const result = normalizeToobitFuturesContracts({
    contracts: [
      { symbol: "AAA-SWAP-USDT", status: "TRADING", underlying: "AAA", quoteAsset: "USDT", inverse: false, contractMultiplier: "0.1" },
      { symbol: "BBB-SWAP-USDT", status: "OFFLINE", underlying: "BBB", quoteAsset: "USDT", inverse: false },
      { symbol: "CCC-SWAP", status: "TRADING", underlying: "CCC", quoteAsset: "USDT", inverse: true },
      { symbol: "DDD-SWAP-USDC", status: "TRADING", underlying: "DDD", quoteAsset: "USDC", inverse: false },
    ],
  }, ["USDT"]);

  assert.equal(result.length, 1);
  assert.equal(result[0].instrument_key, "TOOBIT:FUTURES:AAA-SWAP-USDT");
  assert.equal(result[0].symbol, "AAA-SWAP-USDT");
  assert.equal(result[0].base_asset, "AAA");
  assert.equal(result[0].market_type, "futures");
  assert.equal(result[0].metadata.contract_multiplier, "0.1");
});
