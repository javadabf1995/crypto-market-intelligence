import { getJson } from "./http.js";

const API = "https://api.binance.com/api/v3/klines";

export async function fetchCandles(instrument, limit = 500, options = {}) {
  const url = new URL(API);

  url.searchParams.set("symbol", instrument.symbol);
  url.searchParams.set("interval", instrument.timeframe);
  url.searchParams.set("limit", String(Math.min(Math.max(limit, 1), 1000)));

  if (Number.isFinite(options.startTime)) {
    url.searchParams.set("startTime", String(Math.floor(options.startTime)));
  }

  if (Number.isFinite(options.endTime)) {
    url.searchParams.set("endTime", String(Math.floor(options.endTime)));
  }

  const rows = await getJson(url);

  if (!Array.isArray(rows)) {
    throw new Error("Binance kline response is not an array.");
  }

  return rows.map((r) => ({
    instrument_key: instrument.instrument_key,
    provider: "binance",
    timeframe: instrument.timeframe,
    candle_open_at: new Date(Number(r[0])).toISOString(),
    candle_close_at: new Date(Number(r[6])).toISOString(),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
    quote_volume: Number(r[7]),
    trade_count: Number(r[8]),
    taker_buy_base_volume: Number(r[9]),
    taker_buy_quote_volume: Number(r[10]),
    is_closed: Number(r[6]) < Date.now(),
    raw_data: r,
  }));
}
