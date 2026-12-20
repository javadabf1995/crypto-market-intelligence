import { atr,detectRsiDivergence,ema,macd,marketStructure,rsi } from "./indicators.js";
import { timeframeMinutes } from "./normalize.js";
const PROFILES={
 crypto:{minBars:55,minMovePct:.6,minScore:68,preMoveScore:58,requireVolume:true,minVolumeRatio:1.4,staleBars:3},
 equity:{minBars:55,minMovePct:.4,minScore:66,preMoveScore:58,requireVolume:true,minVolumeRatio:1.25,staleBars:3},
 forex:{minBars:55,minMovePct:.08,minScore:64,preMoveScore:58,requireVolume:false,minVolumeRatio:1,staleBars:4},
 index:{minBars:55,minMovePct:.3,minScore:66,preMoveScore:58,requireVolume:false,minVolumeRatio:1,staleBars:4},
 commodity:{minBars:55,minMovePct:.3,minScore:66,preMoveScore:58,requireVolume:false,minVolumeRatio:1,staleBars:4}
};
const mean=v=>v.length?v.reduce((a,b)=>a+b,0)/v.length:null;
const std=v=>{if(v.length<2)return 0;const m=mean(v);return Math.sqrt(mean(v.map(x=>(x-m)**2)));};
const latest=v=>{for(let i=v.length-1;i>=0;i--)if(Number.isFinite(v[i]))return v[i];return null;};
function volumeFeatures(c){const prev=c.slice(-21,-1).map(x=>x.volume).filter(Number.isFinite),cur=c.at(-1).volume;if(!Number.isFinite(cur)||prev.length<10)return{volumeRatio:null,volumeZscore:null};const m=mean(prev),d=std(prev);return{volumeRatio:m>0?cur/m:null,volumeZscore:d>0?(cur-m)/d:null};}
function candleShape(c){const r=c.high-c.low;if(r<=0)return{bodyPct:0,closeLocation:.5,upperWickPct:0,lowerWickPct:0};return{bodyPct:Math.abs(c.close-c.open)/r,closeLocation:(c.close-c.low)/r,upperWickPct:(c.high-Math.max(c.open,c.close))/r,lowerWickPct:(Math.min(c.open,c.close)-c.low)/r};}
function trendFor(c){if(!c||c.length<20)return{state:"INSUFFICIENT_HISTORY",ema20:null,ema50:null};const close=c.at(-1).close,e20=latest(ema(c.map(x=>x.close),20)),e50=latest(ema(c.map(x=>x.close),50));return{state:close>e20&&(e50==null||e20>e50)?"BULLISH":close<e20&&(e50==null||e20<e50)?"BEARISH":"MIXED",ema20:e20,ema50:e50};}
export function evaluateCandles(instrument,input,{higherTimeframes={},derivatives=null,now=Date.now()}={}){
 const p=PROFILES[instrument.asset_class];if(!p)return{eligible:false,reason:"UNSUPPORTED_ASSET_CLASS"};
 const c=input.filter(x=>x.is_closed!==false).sort((a,b)=>Date.parse(a.candle_open_at)-Date.parse(b.candle_open_at));
 if(c.length<p.minBars)return{eligible:false,reason:"NOT_ENOUGH_CANDLES"};
 const cur=c.at(-1),prev=c.at(-2),mins=timeframeMinutes(instrument.timeframe),closeTime=Date.parse(cur.candle_close_at||cur.candle_open_at);
 if(instrument.asset_class==="crypto"&&mins&&Number.isFinite(closeTime)&&now-closeTime>mins*p.staleBars*60000)return{eligible:false,reason:"STALE_CANDLES"};
 const closes=c.map(x=>x.close),priorHigh=c.slice(-21,-1).map(x=>x.high),priorLow=c.slice(-21,-1).map(x=>x.low);
 const rangeHigh=priorHigh.length?Math.max(...priorHigh):null,rangeLow=priorLow.length?Math.min(...priorLow):null;
 const momentum=(cur.close/closes.at(-6)-1)*100,momentum20=closes.length>=21?(cur.close/closes.at(-21)-1)*100:null;
 const returns=closes.slice(-21).slice(1).map((v,i)=>(v/closes.slice(-21)[i]-1)*100),volatility=std(returns);
 const e20=latest(ema(closes,20)),e50=latest(ema(closes,50)),e200=latest(ema(closes,200)),rv=rsi(closes),rsi14=latest(rv),atr14=latest(atr(c)),atrPct=atr14?atr14/cur.close*100:null;
 const macdHistogram=latest(macd(closes).histogram),{volumeRatio,volumeZscore}=volumeFeatures(c),structure=marketStructure(c),divergence=detectRsiDivergence(c,rv),shape=candleShape(cur);
 const rangePosition=rangeHigh===rangeLow?.5:rangeHigh==null?.5:(cur.close-rangeLow)/(rangeHigh-rangeLow);
 const closeBreak=rangeHigh!=null&&cur.close>rangeHigh,wickBreak=rangeHigh!=null&&cur.high>rangeHigh;
 const failedBreak=wickBreak&&!closeBreak,weakBreak=closeBreak&&shape.closeLocation<.58&&shape.upperWickPct>Math.max(shape.bodyPct,.18);
 const bullishTrend=e20!=null&&e50!=null&&cur.close>e20&&e20>=e50,bearishTrend=e20!=null&&e50!=null&&cur.close<e20&&e20<=e50;
 const volumeConfirmed=!p.requireVolume||(volumeRatio!=null&&volumeRatio>=p.minVolumeRatio),volumeExpansion=volumeRatio!=null&&volumeRatio>=1.4;
 const bullishStructure=structure.state==="BULLISH_HH_HL"||structure.bos==="BULLISH_BOS";
 const bullishCandle=cur.close>cur.open&&cur.close>prev.close&&shape.closeLocation>=.62;
 const mtf=Object.fromEntries(Object.entries(higherTimeframes).map(([tf,bars])=>[tf,trendFor(bars)]));
 const available=Object.values(mtf).filter(x=>x.state!=="INSUFFICIENT_HISTORY"),bull=available.filter(x=>x.state==="BULLISH").length,bear=available.filter(x=>x.state==="BEARISH").length;
 const mtfAlignment=!available.length?"UNAVAILABLE":bull>bear?"BULLISH":bear>bull?"BEARISH":"MIXED";
 const derivativeAge=derivatives?.detail_observed_at?Math.max(0,(now-Date.parse(derivatives.detail_observed_at))/60000):null;
 const derivativeFresh=derivatives?.detail_fresh_30m===true&&derivativeAge!==null&&derivativeAge<=30;
 const oiChange=Number(derivatives?.open_interest_change_pct);
 const oiInterval=Number(derivatives?.oi_change_interval_minutes);
 const oiChangeValid=derivativeFresh&&Number.isFinite(oiChange)&&Number.isFinite(oiInterval)&&oiInterval>=15&&oiInterval<=90;
 const longShort=Number(derivatives?.long_short_ratio);
 const longAccount=Number(derivatives?.long_account);
 const funding=Number(derivatives?.funding_rate);
 const marketAge=derivatives?.market_observed_at?Math.max(0,(now-Date.parse(derivatives.market_observed_at))/60000):null;
 const fundingFresh=derivatives?.market_fresh_30m===true&&marketAge!==null&&marketAge<=30;

 const preMove=momentum>=p.minMovePct*.35&&bullishTrend&&(volumeRatio==null||volumeRatio>=1.15)&&!failedBreak;
 const earlyMove=momentum>=p.minMovePct&&bullishTrend&&volumeConfirmed&&(volumeExpansion||!p.requireVolume);
 const confirmed=closeBreak&&bullishCandle&&volumeConfirmed&&(bullishStructure||bullishTrend),fakeout=failedBreak||weakBreak;
 let score=0;const reasons=[],add=(points,reason)=>{score+=points;reasons.push({points,reason});};
 if(momentum>=p.minMovePct*2.5)add(18,"STRONG_SHORT_TERM_MOMENTUM");else if(momentum>=p.minMovePct*1.5)add(13,"POSITIVE_SHORT_TERM_MOMENTUM");else if(momentum>=p.minMovePct*.5)add(7,"EARLY_POSITIVE_MOMENTUM");
 if(bullishTrend)add(12,"EMA_TREND_ALIGNMENT");if(e200!=null&&cur.close>e200)add(5,"ABOVE_EMA200");
 if(closeBreak)add(18,"CLOSE_CONFIRMED_RANGE_BREAKOUT");else if(rangePosition>=.88)add(7,"NEAR_RANGE_RESISTANCE");
 if(p.requireVolume){if(volumeRatio>=3)add(18,"VOLUME_EXPANSION_3X");else if(volumeRatio>=2)add(15,"VOLUME_EXPANSION_2X");else if(volumeRatio>=p.minVolumeRatio)add(10,"VOLUME_EXPANSION");}else add(7,"CENTRALIZED_VOLUME_NOT_AVAILABLE");
 if(bullishStructure)add(10,"BULLISH_MARKET_STRUCTURE");if(bullishCandle)add(8,"BULLISH_CANDLE_CONFIRMATION");if(mtfAlignment==="BULLISH")add(8,"HIGHER_TIMEFRAME_ALIGNMENT");if(divergence==="BULLISH_REGULAR")add(6,"BULLISH_RSI_DIVERGENCE");if(rsi14>50&&rsi14<78)add(5,"RSI_BULLISH_MOMENTUM_ZONE");
 if(oiChangeValid){if(oiChange>=1.5)add(8,"OPEN_INTEREST_EXPANSION_FRESH_15_90M");else if(oiChange>=.5)add(4,"OPEN_INTEREST_RISING");else if(oiChange<=-1.5){score-=5;reasons.push({points:-5,reason:"OPEN_INTEREST_CONTRACTION"});}}
 if(derivativeFresh&&Number.isFinite(longShort)){if(longShort>=2.5){score-=7;reasons.push({points:-7,reason:"EXTREME_LONG_CROWDING"});}else if(longShort>=1.8){score-=3;reasons.push({points:-3,reason:"ELEVATED_LONG_CROWDING"});}else if(oiChangeValid&&oiChange>=.5&&longShort<=1.5)add(4,"OI_GROWTH_WITHOUT_LONG_CROWDING");}
 if(derivativeFresh&&Number.isFinite(longAccount)&&longAccount>=.7){score-=4;reasons.push({points:-4,reason:"HIGH_LONG_ACCOUNT_CONCENTRATION"});}
 if(fundingFresh&&Number.isFinite(funding)&&funding>=.0005){score-=4;reasons.push({points:-4,reason:"ELEVATED_POSITIVE_FUNDING"});}

 if(fakeout){score-=28;reasons.push({points:-28,reason:failedBreak?"FAILED_BREAKOUT_REJECTION":"WEAK_BREAKOUT_UPPER_WICK"});}if(bearishTrend){score-=12;reasons.push({points:-12,reason:"BEARISH_EMA_TREND"});}if(mtfAlignment==="BEARISH"){score-=8;reasons.push({points:-8,reason:"HIGHER_TIMEFRAME_BEARISH_ALIGNMENT"});}
 score=Math.max(0,Math.min(100,Math.round(score)));
 const signalStage=fakeout?"FAKEOUT":confirmed?"CONFIRMED":earlyMove?"EARLY_MOVE":preMove?"PRE_MOVE":"NONE";
 const isSignal=signalStage==="PRE_MOVE" ? score>=p.preMoveScore : score>=p.minScore&&(signalStage==="CONFIRMED"||(signalStage==="EARLY_MOVE"&&score>=p.minScore+5));
 return{eligible:true,result:{instrument_key:instrument.instrument_key,asset_class:instrument.asset_class,provider:instrument.provider,timeframe:instrument.timeframe,observed_at:cur.candle_close_at||cur.candle_open_at,current_price:cur.close,previous_price:prev.close,momentum_pct:momentum,volume_ratio:volumeRatio,realized_volatility_pct:volatility,range_position:rangePosition,score,is_signal:isSignal,reasons,candle_open_at:cur.candle_open_at,signal_stage:signalStage,signal_quality:score>=82?"HIGH":score>=68?"MEDIUM":"LOW",trend_state:bearishTrend?"BEARISH":bullishTrend?"BULLISH":"MIXED",rsi14,atr_pct:atrPct,ema20:e20,ema50:e50,ema200:e200,macd_histogram:macdHistogram,volume_zscore:volumeZscore,breakout_level:rangeHigh,structure_state:structure.state,divergence,mtf_alignment:mtfAlignment,invalidation_price:atr14?cur.close-1.5*atr14:null,target_price:atr14?cur.close+2*atr14:null,features:{momentum20_pct:momentum20,atr14,structure,candle_shape:shape,volume_ratio:volumeRatio,volume_zscore:volumeZscore,higher_timeframes:mtf,derivatives:{status:derivativeFresh?"FRESH":derivatives?"STALE_OR_INCOMPLETE":"UNAVAILABLE",detail_age_minutes:derivativeAge,market_age_minutes:marketAge,open_interest_change_1h_pct:oiChangeValid?oiChange:null,oi_change_interval_minutes:oiChangeValid?oiInterval:null,long_short_ratio:derivativeFresh&&Number.isFinite(longShort)?longShort:null,funding_rate:fundingFresh&&Number.isFinite(funding)?funding:null},failed_breakout:failedBreak,weak_breakout:weakBreak,pre_move:preMove,early_move:earlyMove,confirmed_breakout:confirmed}}};
}
export const signalProfiles=PROFILES;