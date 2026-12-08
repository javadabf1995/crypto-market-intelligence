import "dotenv/config";
import { supabase } from "../supabase.js";
import { loadInstruments } from "./config.js";
import { getJson } from "./providers/http.js";
import { fileURLToPath } from "node:url";
import { normalizeToobitSpotSymbols } from "./services/toobit-normalize.js";

const TOOBIT_API = "https://api.toobit.com";
const DEFAULT_QUOTE_ASSETS = ["USDT"];

function quoteAssetsFromEnv() {
  const configured = (process.env.TOOBIT_QUOTE_ASSETS || "USDT")
    .split(",")
    .map((value) => value.trim().toUpperCase())
    .filter(Boolean);
  return new Set(configured.length ? configured : DEFAULT_QUOTE_ASSETS);
}


async function upsertBatches(rows, size = 25) {
  let saved = 0;

  for (let index = 0; index < rows.length; index += size) {
    const batch = rows.slice(index, index + size);

    console.log(
      `Saving Toobit instruments: ${index + 1}-${index + batch.length} of ${rows.length}`,
    );

    let lastError;

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const { error } = await supabase
          .from("market_instruments")
          .upsert(batch, { onConflict: "instrument_key" });

        if (error) {
          throw new Error(error.message);
        }

        saved += batch.length;
        lastError = null;
        break;
      } catch (error) {
        lastError = error;

        console.error(
          `Batch failed (attempt ${attempt}/3):`,
          error.cause?.message || error.message,
        );

        if (attempt < 3) {
          await new Promise((resolve) => setTimeout(resolve, 1500 * attempt));
        }
      }
    }

    if (lastError) {
      throw new Error(
        `Toobit upsert failed at batch ${index + 1}: ${
          lastError.cause?.message || lastError.message
        }`,
      );
    }
  }

  return saved;
}


export async function syncToobitUniverse() {
  const url = new URL(`${TOOBIT_API}/api/v1/exchangeInfo`);
  const exchangeInfo = await getJson(url);
  const quoteAssets = quoteAssetsFromEnv();
  const instruments = normalizeToobitSpotSymbols(exchangeInfo, quoteAssets);

  if (!instruments.length) {
    throw new Error(`No TRADING Toobit Spot symbols found for quote assets: ${[...quoteAssets].join(", ")}`);
  }

  const saved = await upsertBatches(instruments);

  // Disable previously discovered symbols that are no longer tradable or no
  // longer belong to the configured quote-asset universe.
  const currentKeys = new Set(instruments.map((item) => item.instrument_key));
  const { data: existing, error: existingError } = await supabase
    .from("market_instruments")
    .select("instrument_key")
    .eq("provider", "toobit")
    .eq("enabled", true);
  if (existingError) throw new Error(`Could not load previous Toobit universe: ${existingError.message}`);

  const staleKeys = (existing || [])
    .map((item) => item.instrument_key)
    .filter((key) => !currentKeys.has(key));
  let disabled = 0;
  for (let index = 0; index < staleKeys.length; index += 250) {
    const batch = staleKeys.slice(index, index + 250);
    const { data, error } = await supabase
      .from("market_instruments")
      .update({ enabled: false })
      .in("instrument_key", batch)
      .select("instrument_key");
    if (error) throw new Error(`Could not disable stale Toobit symbols: ${error.message}`);
    disabled += data?.length ?? 0;
  }

  return { discovered: instruments.length, saved, disabled, quoteAssets: [...quoteAssets], instruments };
}

export async function loadEnabledMarketInstruments() {
  const configured = (await loadInstruments()).filter((item) => item.enabled);
  const discovered = [];
  let from = 0;
  const pageSize = 1000;

  while (true) {
    const { data, error } = await supabase
      .from("market_instruments")
      .select("instrument_key,asset_class,symbol,base_asset,quote_asset,provider,market_type,timeframe,quote_currency,enabled,metadata")
      .eq("enabled", true)
      .eq("provider", "toobit")
      .order("instrument_key", { ascending: true })
      .range(from, from + pageSize - 1);

    if (error) throw new Error(`Could not load discovered Toobit instruments: ${error.message}`);
    discovered.push(...(data || []));
    if (!data || data.length < pageSize) break;
    from += pageSize;
  }

  const keys = new Set(configured.map((item) => item.instrument_key));
  return [...configured, ...discovered.filter((item) => !keys.has(item.instrument_key))];
}

async function main() {
  console.log("====================================");
  console.log("TOOBIT SPOT UNIVERSE DISCOVERY");
  console.log("====================================");
  const result = await syncToobitUniverse();
  console.log(`Quote assets: ${result.quoteAssets.join(", ")}`);
  console.log(`Tradable Spot symbols discovered: ${result.discovered}`);
  console.log(`Instrument rows upserted: ${result.saved}`);
  console.log(`Previously enabled symbols disabled: ${result.disabled}`);
  console.log(`Timeframe for discovered instruments: ${process.env.TOOBIT_TIMEFRAME || "5m"}`);
  console.log("No orders are sent. Discovery only.");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error("Toobit universe discovery failed:", error.message);
    process.exitCode = 1;
  });
}
