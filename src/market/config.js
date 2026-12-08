import { readFile } from "node:fs/promises";
import path from "node:path";

export async function loadInstruments() {
  const file = path.resolve("config/instruments.json");
  const parsed = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(parsed.instruments)) {
    throw new Error("config/instruments.json must contain an instruments array.");
  }
  const keys = new Set();
  for (const item of parsed.instruments) {
    for (const field of ["instrument_key", "asset_class", "symbol", "provider", "timeframe"]) {
      if (!item[field]) throw new Error(`Instrument is missing ${field}.`);
    }
    if (keys.has(item.instrument_key)) throw new Error(`Duplicate instrument_key: ${item.instrument_key}`);
    keys.add(item.instrument_key);
  }
  return parsed.instruments;
}
