import { getJson } from "./http.js";

const API = "https://api.twelvedata.com/time_series";

export async function fetchCandles(instrument, limit = 500) {
  const apiKey = process.env.TWELVEDATA_API_KEY;
  if (!apiKey) throw new Error("TWELVEDATA_API_KEY is not configured.");
  const url = new URL(API);
  url.searchParams.set("symbol", instrument.symbol);
  url.searchParams.set("interval", instrument.timeframe);
  url.searchParams.set("outputsize", String(Math.min(Math.max(limit, 1), 5000)));
  url.searchParams.set("timezone", "UTC");
  url.searchParams.set("apikey", apiKey);
  const result = await getJson(url);
  if (result.status === "error" || !Array.isArray(result.values)) {
    throw new Error(result.message || "Unexpected Twelve Data response.");
  }
  const timeframeMs = ({ "1min": 60_000, "5min": 300_000, "15min": 900_000, "30min": 1_800_000, "45min": 2_700_000, "1h": 3_600_000, "2h": 7_200_000, "4h": 14_400_000, "1day": 86_400_000 })[instrument.timeframe];
  if (!timeframeMs) throw new Error(`Unsupported Twelve Data timeframe: ${instrument.timeframe}`);
  return result.values.map((r) => {
    const openAt = new Date(`${r.datetime.replace(" ", "T")}Z`);
    const closeAt = new Date(openAt.getTime() + timeframeMs);
    const volume = r.volume === undefined ? null : Number(r.volume);
    return {
      instrument_key: instrument.instrument_key,
      provider: "twelvedata",
      timeframe: instrument.timeframe,
      candle_open_at: openAt.toISOString(),
      candle_close_at: closeAt.toISOString(),
      open: Number(r.open), high: Number(r.high), low: Number(r.low), close: Number(r.close),
      volume: Number.isFinite(volume) ? volume : null,
      quote_volume: null, trade_count: null, taker_buy_base_volume: null,
      taker_buy_quote_volume: null, is_closed: closeAt.getTime() <= Date.now(), raw_data: r
    };
  });
}
