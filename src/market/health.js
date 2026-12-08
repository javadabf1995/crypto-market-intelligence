import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadInstruments } from "./config.js";

async function countCandles(filters = []) {
  let query = supabase.from("market_candles").select("id", { count: "exact", head: true });
  for (const [field, value] of filters) query = query.eq(field, value);
  const { count, error } = await query;
  if (error) throw new Error(error.message);
  return count ?? 0;
}

async function main() {
  const configured = await loadInstruments();
  const enabledConfigured = configured.filter((item) => item.enabled);
  const { count: toobitInstruments, error: instrumentError } = await supabase
    .from("market_instruments")
    .select("instrument_key", { count: "exact", head: true })
    .eq("provider", "toobit")
    .eq("enabled", true);
  if (instrumentError) throw new Error(instrumentError.message);

  console.log("Configured instruments:", configured.length);
  console.log("Enabled configured instruments:", enabledConfigured.length);
  console.log("Enabled discovered Toobit Spot instruments:", toobitInstruments ?? 0);

  for (const instrument of enabledConfigured) {
    const count = await countCandles([
      ["instrument_key", instrument.instrument_key],
      ["timeframe", instrument.timeframe],
    ]);
    console.log(`ENABLED ${instrument.instrument_key} candles=${count} provider=${instrument.provider}`);
  }

  const toobitCandles = await countCandles([["provider", "toobit"]]);
  console.log(`TOOBIT total stored candles=${toobitCandles}`);
}

main().catch((error) => {
  console.error("Health check failed:", error.message);
  process.exitCode = 1;
});
