import { getJson } from "./http.js";

const API = "https://api.toobit.com";

const TIMEFRAME_MS = {
  "1m": 60_000,
  "3m": 180_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "2h": 7_200_000,
  "4h": 14_400_000,
  "6h": 21_600_000,
  "8h": 28_800_000,
  "12h": 43_200_000,
  "1d": 86_400_000,
  "3d": 259_200_000,
  "1w": 604_800_000,
};

export function normalizeToobitKline(instrument, row, now = Date.now()) {
  if (!Array.isArray(row) || row.length < 6) {
    throw new Error("Invalid Toobit kline row.");
  }

  const duration = TIMEFRAME_MS[instrument.timeframe];
  if (!duration) {
    throw new Error(`Unsupported Toobit timeframe: ${instrument.timeframe}`);
  }

  const openMs = Number(row[0]);
  if (!Number.isFinite(openMs)) throw new Error("Invalid Toobit kline open time.");

  // Toobit's documented index 6 is deprecated, not Binance's close timestamp.
  const closeMs = openMs + duration - 1;

  return {
    instrument_key: instrument.instrument_key,
    provider: "toobit",
    timeframe: instrument.timeframe,
    candle_open_at: new Date(openMs).toISOString(),
    candle_close_at: new Date(closeMs).toISOString(),
    open: Number(row[1]),
    high: Number(row[2]),
    low: Number(row[3]),
    close: Number(row[4]),
    volume: Number(row[5]),
    quote_volume: row[7] == null ? null : Number(row[7]),
    trade_count: row[8] == null ? null : Number(row[8]),
    taker_buy_base_volume: row[9] == null ? null : Number(row[9]),
    taker_buy_quote_volume: row[10] == null ? null : Number(row[10]),
    is_closed: closeMs < now,
    raw_data: row,
  };
}

export async function fetchCandles(instrument, limit = 500, options = {}) {
  const url = new URL(`${API}/quote/v1/klines`);
  url.searchParams.set("symbol", instrument.symbol);
  url.searchParams.set("interval", instrument.timeframe);
  const boundedLimit = Math.min(Math.max(limit, 1), 1000);
  url.searchParams.set("limit", String(boundedLimit));

  const duration = TIMEFRAME_MS[instrument.timeframe];
  if (!duration) throw new Error(`Unsupported Toobit timeframe: ${instrument.timeframe}`);
  const endTime = Number.isFinite(options.endTime) ? options.endTime : Date.now();
  const startTime = Number.isFinite(options.startTime)
    ? options.startTime
    : endTime - duration * boundedLimit;

  // Toobit's docs state that omitting both bounds returns only the latest bar.
  url.searchParams.set("startTime", String(Math.floor(startTime)));
  url.searchParams.set("endTime", String(Math.floor(endTime)));

  const rows = await getJson(url);
  if (!Array.isArray(rows)) {
    throw new Error("Toobit kline response is not an array.");
  }

  return rows.map((row) => normalizeToobitKline(instrument, row));
}
