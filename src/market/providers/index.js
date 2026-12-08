import {fetchCandles as binance} from "./binance.js";
import {fetchCandles as twelveData} from "./twelvedata.js";
import {fetchCandles as toobit} from "./toobit.js";
const providers={binance,twelvedata:twelveData,toobit};
export async function fetchInstrumentCandles(instrument,limit,options={}){const fn=providers[instrument.provider];if(!fn)throw new Error(`Unsupported provider "${instrument.provider}".`);return fn(instrument,limit,options);}