export function normalizeToobitSpotSymbols(exchangeInfo, quoteAssets = DEFAULT_QUOTE_ASSETS) {
  if (!exchangeInfo || !Array.isArray(exchangeInfo.symbols)) {
    throw new Error("Unexpected Toobit exchangeInfo response: symbols array is missing.");
  }

  const allowedQuotes = quoteAssets instanceof Set ? quoteAssets : new Set(quoteAssets);

  return exchangeInfo.symbols
    .filter((item) => item?.status === "TRADING")
    .filter((item) => item?.symbol && item?.baseAsset && item?.quoteAsset)
    .filter((item) => allowedQuotes.has(String(item.quoteAsset).toUpperCase()))
    .map((item) => ({
      instrument_key: `TOOBIT:${item.symbol}`,
      asset_class: "crypto",
      symbol: item.symbol,
      base_asset: item.baseAsset,
      quote_asset: item.quoteAsset,
      provider: "toobit",
      market_type: "spot",
      timeframe: process.env.TOOBIT_TIMEFRAME || "5m",
      quote_currency: item.quoteAsset,
      enabled: true,
      metadata: {
        exchange_status: item.status,
        symbol_name: item.symbolName ?? null,
        base_asset_name: item.baseAssetName ?? null,
        quote_asset_name: item.quoteAssetName ?? null,
        base_asset_precision: item.baseAssetPrecision ?? null,
        quote_precision: item.quotePrecision ?? null,
        filters: item.filters ?? [],
        discovered_by: "toobit_exchange_info",
      },
    }));
}

