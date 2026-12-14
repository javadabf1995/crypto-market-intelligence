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


export function normalizeToobitFuturesContracts(exchangeInfo, quoteAssets = ["USDT"]) {
  if (!exchangeInfo || !Array.isArray(exchangeInfo.contracts)) {
    throw new Error("Unexpected Toobit exchangeInfo response: contracts array is missing.");
  }
  const allowedQuotes = quoteAssets instanceof Set ? quoteAssets : new Set(quoteAssets);
  return exchangeInfo.contracts
    .filter((item) => item?.status === "TRADING")
    .filter((item) => item?.symbol && item?.underlying && item?.quoteAsset)
    .filter((item) => item?.inverse === false)
    .filter((item) => allowedQuotes.has(String(item.quoteAsset).toUpperCase()))
    .map((item) => ({
      instrument_key: `TOOBIT:FUTURES:${item.symbol}`,
      asset_class: "crypto",
      symbol: item.symbol,
      base_asset: item.underlying,
      quote_asset: item.quoteAsset,
      provider: "toobit",
      market_type: "futures",
      timeframe: process.env.TOOBIT_FUTURES_TIMEFRAME || "5m",
      quote_currency: item.quoteAsset,
      enabled: true,
      metadata: {
        exchange_status: item.status,
        contract_multiplier: item.contractMultiplier ?? null,
        min_trade_precision: item.minTradePrecision ?? null,
        margin_token: item.marginToken ?? null,
        inverse: item.inverse ?? null,
        index: item.index ?? null,
        categories: item.categories ?? [],
        filters: item.filters ?? [],
        discovered_by: "toobit_exchange_info",
      },
    }));
}
