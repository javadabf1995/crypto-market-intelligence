import {aggregateCandles} from "./indicators.js";
import {timeframeMinutes} from "./normalize.js";
export function buildHigherTimeframeSeries(instrument,candles){
 const base=timeframeMinutes(instrument.timeframe);if(!base)return{};
 const targets=base===5?[15,60,240]:base===15?[60,240]:base===60?[240]:[];
 return Object.fromEntries(targets.map(m=>[`${m}m`,aggregateCandles(candles,base,m)]));
}
export function higherTimeframesAt(series,observedAt){
 const time=Date.parse(observedAt);if(!Number.isFinite(time))return{};
 return Object.fromEntries(Object.entries(series).map(([tf,bars])=>[tf,bars.filter(bar=>Date.parse(bar.candle_close_at)<=time)]));
}