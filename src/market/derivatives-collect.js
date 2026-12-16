import "dotenv/config";
import { supabase } from "../supabase.js";
import { getJson } from "./providers/http.js";

const API = "https://api.toobit.com";
const PERIOD = process.env.TOOBIT_LONG_SHORT_PERIOD || "5m";
const CANDIDATE_LIMIT = Math.max(10, Math.min(Number(process.env.TOOBIT_DERIVATIVES_CANDIDATES || 50), 100));
const CONCURRENCY = Math.max(1, Math.min(Number(process.env.TOOBIT_DERIVATIVES_CONCURRENCY || 3), 5));
const ROTATION_SIZE = Math.max(50, Math.min(Number(process.env.TOOBIT_DERIVATIVES_ROTATION_SIZE || 250), 500));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const num = (...values) => {
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
};
const rowsOf = (value, key) => Array.isArray(value) ? value : Array.isArray(value?.[key]) ? value[key] : Array.isArray(value?.data) ? value.data : [];
async function endpoint(path, params = {}) {
  const url = new URL(path, API);
  for (const [key, value] of Object.entries(params)) if (value != null) url.searchParams.set(key, String(value));
  return getJson(url);
}
async function endpointWithRetry(path, params, extract, label) {
  let lastError = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const body = await endpoint(path, params);
      const value = extract(body);
      if (value === null || value === undefined) throw new Error(label + " returned no usable data");
      return value;
    } catch (error) {
      lastError = error;
      const message = String(error?.message || error);
      const status = Number(message.match(/HTTP (\\d{3})/)?.[1] || 0);
      const retryable = !status || [408, 425, 429, 500, 502, 503, 504].includes(status);
      if (!retryable || attempt === 3) break;
      await sleep((status === 429 ? 2500 : 1200) * (2 ** attempt));
    }
  }
  throw lastError || new Error(label + " failed");
}
async function loadContracts() {
  const { data, error } = await supabase.from("market_instruments")
    .select("instrument_key,symbol").eq("provider", "toobit")
    .eq("market_type", "futures").eq("enabled", true).order("instrument_key");
  if (error) throw new Error(error.message);
  return data || [];
}
async function main() {
  const contracts = await loadContracts();
  if (!contracts.length) throw new Error("No enabled Toobit futures contracts found.");
  const bySymbol = new Map(contracts.map((item) => [item.symbol, item]));
  const [fundingBody, markBody, tickerBody] = await Promise.all([
    endpoint("/api/v1/futures/fundingRate"),
    endpoint("/quote/v1/markPrice"),
    endpoint("/quote/v1/contract/ticker/24hr"),
  ]);
  const symbolOf = (x) => x?.symbol ?? x?.symbolId ?? x?.s ?? x?.si ?? null;
  const funding = new Map(rowsOf(fundingBody).map((x) => [symbolOf(x), x]).filter(([symbol]) => symbol));
  const marks = new Map(rowsOf(markBody).map((x) => [symbolOf(x), x]).filter(([symbol]) => symbol));
  const tickers = rowsOf(tickerBody).filter((x) => bySymbol.has(symbolOf(x)));
  const tickerBySymbol = new Map(tickers.map((x) => [symbolOf(x), x]));
  const turnover = (x) => num(x.quoteVolume, x.quote_volume, x.turnover, x.qv) || 0;
  // Toobit pcp is a decimal ratio (e.g. -0.0163 = -1.63%), not a percent number.
  const change = (x) => {
    const explicit = num(x.priceChangePercent, x.priceChangePct, x.price_change_percent);
    return explicit ?? (num(x.pcp) === null ? 0 : num(x.pcp) * 100);
  };
  // Keep the high-activity/high-momentum contracts, while rotating through the
  // entire enabled universe so lower-volume contracts are not starved forever.
  const eligibleSymbols = contracts.map((item) => item.symbol);
  const rotationSize = Math.min(ROTATION_SIZE, eligibleSymbols.length);
  // Read successful historical detail snapshots and prioritize contracts never
  // covered, then contracts whose last successful detail is oldest.
  const { data: detailHistory, error: detailHistoryError } = await supabase
    .from("market_derivatives_detail_snapshots")
    .select("instrument_key,observed_at")
    .or("open_interest.not.is.null,long_short_ratio.not.is.null")
    .order("observed_at", { ascending: false })
    .limit(10000);
  if (detailHistoryError) throw new Error("Could not load derivatives coverage history: " + detailHistoryError.message);
  const lastDetailAt = new Map();
  for (const row of detailHistory || []) {
    if (!lastDetailAt.has(row.instrument_key)) lastDetailAt.set(row.instrument_key, Date.parse(row.observed_at) || 0);
  }
  const rotatingSymbols = [...eligibleSymbols].sort((a, b) => {
    const aKey = bySymbol.get(a)?.instrument_key, bKey = bySymbol.get(b)?.instrument_key;
    const aTime = lastDetailAt.get(aKey) || 0, bTime = lastDetailAt.get(bKey) || 0;
    return aTime - bTime || String(aKey).localeCompare(String(bKey));
  }).slice(0, rotationSize);
  const selected = new Set([
    ...[...tickers].sort((a,b) => turnover(b)-turnover(a)).slice(0,CANDIDATE_LIMIT).map(symbolOf),
    ...[...tickers].sort((a,b) => Math.abs(change(b))-Math.abs(change(a))).slice(0,Math.ceil(CANDIDATE_LIMIT/2)).map(symbolOf),
    ...rotatingSymbols,
  ]);
  const extra = new Map();
  const symbols = [...selected];
  let cursor = 0, succeeded = 0, failed = 0;
  await Promise.all(Array.from({length:Math.min(CONCURRENCY,symbols.length)},async()=>{
    while(true){
      const symbol=symbols[cursor++];
      if(!symbol)return;
      // Keep requests sequential per symbol to avoid burst-triggering Toobit's rate limit.
      const oiResult = await Promise.resolve().then(() => endpointWithRetry("/quote/v1/openInterest",{symbol},body=>{
        const row=rowsOf(body,"openInterestList")[0]||body?.openInterestList?.[0]||body;
        return num(row?.size,row?.openInterest,row?.open_interest)===null?null:row;
      },"open interest")).then(value=>({status:"fulfilled",value}),reason=>({status:"rejected",reason}));
      await sleep(350);
      const ratioResult = await Promise.resolve().then(() => endpointWithRetry("/quote/v1/globalLongShortAccountRatio",{symbol,period:PERIOD,limit:1},body=>{
        const row=rowsOf(body)[0]||null;
        return num(row?.longShortRatio,row?.long_short_ratio)===null?null:row;
      },"long/short ratio")).then(value=>({status:"fulfilled",value}),reason=>({status:"rejected",reason}));
      const oi=oiResult.status==="fulfilled"?oiResult.value:null;
      const ratio=ratioResult.status==="fulfilled"?ratioResult.value:null;
      const detail = {
        open_interest:num(oi?.size,oi?.openInterest,oi?.open_interest),
        long_short_ratio:num(ratio?.longShortRatio,ratio?.long_short_ratio),
        long_account:num(ratio?.longAccount,ratio?.long_account),
        short_account:num(ratio?.shortAccount,ratio?.short_account),
        oi_error:oiResult.status==="rejected"?String(oiResult.reason?.message||oiResult.reason):null,
        ratio_error:ratioResult.status==="rejected"?String(ratioResult.reason?.message||ratioResult.reason):null,
      };
      extra.set(symbol,detail);
      if(detail.open_interest!==null || detail.long_short_ratio!==null) succeeded++; else failed++;
      await sleep(500);
    }
  }));
  const observedAt=new Date().toISOString();
  const snapshots=contracts.map(contract=>{
    const ticker=tickerBySymbol.get(contract.symbol)||{},mark=marks.get(contract.symbol)||{},rate=funding.get(contract.symbol)||{},detail=extra.get(contract.symbol)||{};
    const nextFunding=num(rate.nextFundingTime);
    return {
      instrument_key:contract.instrument_key,observed_at:observedAt,
      mark_price:num(mark.markPrice,mark.mark_price,mark.price),
      funding_rate:num(rate.rate,rate.fundingRate),funding_period:rate.period||null,
      next_funding_at:nextFunding?new Date(nextFunding).toISOString():null,
      price_change_24h_pct:change(ticker)||null,quote_volume_24h:turnover(ticker)||null,
      trade_count_24h:(()=>{const count=num(ticker.count,ticker.tradeCount,ticker.trade_count,ticker.op);return count===null?null:Math.max(0,Math.trunc(count));})(),
      source_metadata:{selected_for_derivatives_detail:selected.has(contract.symbol)},
    };
  });
  const detailSnapshots = symbols.map(symbol => {
    const contract = bySymbol.get(symbol), detail = extra.get(symbol);
    if (!contract || !detail || (detail.open_interest === null && detail.long_short_ratio === null)) return null;
    return {
      instrument_key: contract.instrument_key, observed_at: observedAt,
      open_interest: detail.open_interest, long_short_ratio: detail.long_short_ratio,
      long_account: detail.long_account, short_account: detail.short_account,
      source_metadata: { oi_error: detail.oi_error, ratio_error: detail.ratio_error, period: PERIOD },
    };
  }).filter(Boolean);
  for (let i=0; i<detailSnapshots.length; i+=250) {
    const { error } = await supabase.from("market_derivatives_detail_snapshots")
      .upsert(detailSnapshots.slice(i,i+250), { onConflict: "instrument_key,observed_at" });
    if (error) throw new Error("Derivatives detail write failed: " + error.message);
  }
  let saved=0;
  for(let i=0;i<snapshots.length;i+=250){
    const {error}=await supabase.from("market_derivatives_snapshots").upsert(snapshots.slice(i,i+250),{onConflict:"instrument_key,observed_at"});
    if(error)throw new Error("Derivatives snapshot write failed: "+error.message);
    saved+=Math.min(250,snapshots.length-i);
  }
  console.log("TOOBIT DERIVATIVES SNAPSHOT",{
    contracts:contracts.length,saved,selectedForOpenInterestAndLongShort:selected.size,detailRowsSaved:detailSnapshots.length,
    detailSucceeded:succeeded,detailFailed:failed,rotationSize,previouslyCovered:lastDetailAt.size,
    fundingAvailable:snapshots.filter(x=>x.funding_rate!==null).length,
    markPriceAvailable:snapshots.filter(x=>x.mark_price!==null).length,
    tickerAvailable:snapshots.filter(x=>x.quote_volume_24h!==null).length,
    oiErrorSamples:[...new Set([...extra.values()].map(x=>x.oi_error).filter(Boolean))].slice(0,5),
    ratioErrorSamples:[...new Set([...extra.values()].map(x=>x.ratio_error).filter(Boolean))].slice(0,5),
    observedAt,
  });
}
main().catch(error=>{console.error("Toobit derivatives collection failed:",error.message);process.exitCode=1;});
