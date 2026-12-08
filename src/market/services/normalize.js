export function validateCandle(c) {
  const errors = [];
  const time = Date.parse(c.candle_open_at);
  if (!Number.isFinite(time)) errors.push("INVALID_TIME");
  for (const field of ["open", "high", "low", "close"]) {
    if (!Number.isFinite(c[field]) || c[field] <= 0) errors.push(`INVALID_${field.toUpperCase()}`);
  }
  if (c.high < Math.max(c.open, c.close, c.low)) errors.push("INVALID_HIGH");
  if (c.low > Math.min(c.open, c.close, c.high)) errors.push("INVALID_LOW");
  if (c.volume !== null && (!Number.isFinite(c.volume) || c.volume < 0)) errors.push("INVALID_VOLUME");
  return errors;
}

export function deduplicateCandles(rows) {
  const map = new Map();
  for (const row of rows) map.set(`${row.instrument_key}|${row.timeframe}|${row.candle_open_at}`, row);
  return [...map.values()].sort((a,b) => Date.parse(a.candle_open_at) - Date.parse(b.candle_open_at));
}
