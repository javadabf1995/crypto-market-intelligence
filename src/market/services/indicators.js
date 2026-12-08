const mean = (v) => v.length ? v.reduce((a,b)=>a+b,0)/v.length : null;
export function ema(values, period) {
  const out=Array(values.length).fill(null); if(values.length<period)return out;
  out[period-1]=mean(values.slice(0,period)); const alpha=2/(period+1);
  for(let i=period;i<values.length;i++)out[i]=values[i]*alpha+out[i-1]*(1-alpha);
  return out;
}
export function rsi(values,period=14){
  const out=Array(values.length).fill(null);if(values.length<=period)return out;
  let gain=0,loss=0;for(let i=1;i<=period;i++){const d=values[i]-values[i-1];gain+=Math.max(d,0);loss+=Math.max(-d,0);}
  gain/=period;loss/=period;out[period]=loss===0?100:100-100/(1+gain/loss);
  for(let i=period+1;i<values.length;i++){const d=values[i]-values[i-1];gain=(gain*(period-1)+Math.max(d,0))/period;loss=(loss*(period-1)+Math.max(-d,0))/period;out[i]=loss===0?100:100-100/(1+gain/loss);}
  return out;
}
export function atr(candles,period=14){
  const tr=candles.map((c,i)=>i===0?c.high-c.low:Math.max(c.high-c.low,Math.abs(c.high-candles[i-1].close),Math.abs(c.low-candles[i-1].close)));
  return ema(tr,period);
}
export function macd(values,fast=12,slow=26,signal=9){
  const f=ema(values,fast),s=ema(values,slow),line=values.map((_,i)=>f[i]==null||s[i]==null?null:f[i]-s[i]);
  const start=line.findIndex(v=>v!=null), compact=line.slice(start).filter(v=>v!=null), sig=ema(compact,signal), signalLine=Array(values.length).fill(null);
  sig.forEach((v,i)=>signalLine[start+i]=v);
  return {line,signal:signalLine,histogram:line.map((v,i)=>v==null||signalLine[i]==null?null:v-signalLine[i])};
}
export function pivots(candles,left=2,right=2){
  const highs=[],lows=[];for(let i=left;i<candles.length-right;i++){let hi=true,lo=true;for(let j=i-left;j<=i+right;j++){if(j===i)continue;if(candles[j].high>=candles[i].high)hi=false;if(candles[j].low<=candles[i].low)lo=false;}if(hi)highs.push({index:i,price:candles[i].high});if(lo)lows.push({index:i,price:candles[i].low});}
  return {highs,lows};
}
export function marketStructure(candles){
  const p=pivots(candles),h=p.highs.slice(-2),l=p.lows.slice(-2);let state="UNDEFINED";
  if(h.length===2&&l.length===2){state=h[1].price>h[0].price&&l[1].price>l[0].price?"BULLISH_HH_HL":h[1].price<h[0].price&&l[1].price<l[0].price?"BEARISH_LH_LL":"RANGE_OR_TRANSITION";}
  const last=candles.at(-1),resistance=h.at(-1)?.price??null,support=l.at(-1)?.price??null;
  return {state,bos:resistance!=null&&last.close>resistance?"BULLISH_BOS":support!=null&&last.close<support?"BEARISH_BOS":"NONE",support,resistance};
}
export function detectRsiDivergence(candles,values){
  const p=pivots(candles),l=p.lows.filter(x=>Number.isFinite(values[x.index])).slice(-2),h=p.highs.filter(x=>Number.isFinite(values[x.index])).slice(-2);
  if(l.length===2){const[a,b]=l;if(b.price<a.price&&values[b.index]>values[a.index])return "BULLISH_REGULAR";if(b.price>a.price&&values[b.index]<values[a.index])return "BULLISH_HIDDEN";}
  if(h.length===2){const[a,b]=h;if(b.price>a.price&&values[b.index]<values[a.index])return "BEARISH_REGULAR";if(b.price<a.price&&values[b.index]>values[a.index])return "BEARISH_HIDDEN";}
  return "NONE";
}
export function aggregateCandles(candles,baseMinutes,targetMinutes){
  if(!baseMinutes||!targetMinutes||targetMinutes<=baseMinutes||targetMinutes%baseMinutes)return [];
  const expected=targetMinutes/baseMinutes,groups=new Map();
  for(const c of candles){const t=Date.parse(c.candle_open_at);if(!Number.isFinite(t))continue;const bucket=Math.floor(t/(targetMinutes*60000))*targetMinutes*60000;if(!groups.has(bucket))groups.set(bucket,[]);groups.get(bucket).push(c);}
  const out=[];for(const[bucket,g]of [...groups].sort((a,b)=>a[0]-b[0])){g.sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));if(g.length!==expected)continue;let ok=true;for(let i=1;i<g.length;i++)if(Date.parse(g[i].candle_open_at)-Date.parse(g[i-1].candle_open_at)!==baseMinutes*60000)ok=false;if(!ok)continue;out.push({instrument_key:g[0].instrument_key,timeframe:`${targetMinutes}m`,candle_open_at:new Date(bucket).toISOString(),candle_close_at:g.at(-1).candle_close_at,open:g[0].open,high:Math.max(...g.map(x=>x.high)),low:Math.min(...g.map(x=>x.low)),close:g.at(-1).close,volume:g.every(x=>Number.isFinite(x.volume))?g.reduce((a,x)=>a+x.volume,0):null,is_closed:g.every(x=>x.is_closed!==false)});}
  return out;
}