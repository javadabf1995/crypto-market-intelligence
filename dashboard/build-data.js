import { createClient } from "@supabase/supabase-js";
import { writeFile, unlink } from "node:fs/promises";
const url=process.env.SUPABASE_URL, key=process.env.SUPABASE_SECRET_KEY;
if(!url||!key) throw new Error("Missing Supabase credentials for dashboard build");
const requestTimeoutMs=Math.max(5000,Number(process.env.SUPABASE_REQUEST_TIMEOUT_MS||60000));
const fetchWithTimeout=(input,init={})=>{const timeoutSignal=AbortSignal.timeout(requestTimeoutMs);const signal=init.signal?AbortSignal.any([init.signal,timeoutSignal]):timeoutSignal;return fetch(input,{...init,signal});};
const db=createClient(url,key,{auth:{persistSession:false},global:{fetch:fetchWithTimeout}});
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function queryWithRetry(label,fn){let lastError;for(let attempt=0;attempt<4;attempt++){try{const result=await fn();if(!result.error)return result;lastError=result.error;}catch(error){lastError=error;}const message=describeError(lastError);if(attempt===3)throw new Error(label+": "+message);const delay=1000*2**attempt;console.warn(label,"transient database error; retry",attempt+1,"in",delay,"ms:",message);await wait(delay);}throw new Error(label+": "+describeError(lastError));}
function describeError(error){return [error?.message,error?.details,error?.hint,error?.code].filter(Boolean).join(" | ")||JSON.stringify(error)||"Unknown Supabase API error"}
async function count(table,filters=[],countMode="exact"){const {count}=await queryWithRetry(table,()=>{let q=db.from(table).select("*",{count:countMode,head:true});for(const [k,v] of filters)q=q.eq(k,v);return q;});return count||0}
async function rows(table,select,order,limit=20){const {data}=await queryWithRetry(table,()=>db.from(table).select(select).order(order,{ascending:false}).limit(limit));return data||[]}
async function allRows(table,select,order,pageSize=1000){const out=[];for(let from=0;;from+=pageSize){const {data}=await queryWithRetry(table,()=>db.from(table).select(select).order(order,{ascending:false}).range(from,from+pageSize-1));out.push(...(data||[]));if(!data||data.length<pageSize)break;}return out}
async function scanSignals(scanId){if(!scanId)return [];const {data}=await queryWithRetry("market_signal_evaluations",()=>db.from("market_signal_evaluations").select("instrument_key,provider,score,is_signal,signal_stage,signal_quality,current_price,evaluated_at,reasons,momentum_pct,volume_ratio,trend_state,mtf_alignment,invalidation_price,target_price,features").eq("scan_id",scanId).eq("is_signal",true).order("evaluated_at",{ascending:false}).limit(25));return data||[]}
async function preMovePerformance(){const {data}=await queryWithRetry("PRE_MOVE paper outcomes",()=>db.from("market_signal_outcomes").select("asset_class,provider,timeframe,horizon_minutes,status,gross_return_pct,net_return_pct,mfe_pct,mae_pct,market_signal_evaluations!inner(signal_stage,is_signal)").eq("market_signal_evaluations.signal_stage","PRE_MOVE").eq("market_signal_evaluations.is_signal",true).limit(10000));const groups=new Map();for(const row of data||[]){const key=[row.asset_class,row.provider,row.timeframe,row.horizon_minutes].join("|");if(!groups.has(key))groups.set(key,{asset_class:row.asset_class,provider:row.provider,timeframe:row.timeframe,horizon_minutes:row.horizon_minutes,completed_outcomes:0,winning_outcomes:0,pending_outcomes:0,censored_outcomes:0,gross:[],net:[],mfe:[],mae:[]});const g=groups.get(key);if(row.status==="COMPLETED"){g.completed_outcomes++;if(Number(row.net_return_pct)>0)g.winning_outcomes++;for(const [field,value] of [["gross",row.gross_return_pct],["net",row.net_return_pct],["mfe",row.mfe_pct],["mae",row.mae_pct]])if(value!=null&&Number.isFinite(Number(value)))g[field].push(Number(value));}else if(String(row.status||"").startsWith("PENDING"))g.pending_outcomes++;else if(row.status==="CENSORED")g.censored_outcomes++;}return [...groups.values()].map(g=>{const avg=a=>a.length?a.reduce((sum,v)=>sum+v,0)/a.length:null;const sorted=[...g.net].sort((a,b)=>a-b),mid=Math.floor(sorted.length/2);return{asset_class:g.asset_class,provider:g.provider,timeframe:g.timeframe,horizon_minutes:g.horizon_minutes,completed_outcomes:g.completed_outcomes,winning_outcomes:g.winning_outcomes,win_rate_pct:g.completed_outcomes?100*g.winning_outcomes/g.completed_outcomes:null,avg_gross_return_pct:avg(g.gross),avg_net_return_pct:avg(g.net),median_net_return_pct:sorted.length?(sorted.length%2?sorted[mid]:(sorted[mid-1]+sorted[mid])/2):null,avg_mfe_pct:avg(g.mfe),avg_mae_pct:avg(g.mae),pending_outcomes:g.pending_outcomes,censored_outcomes:g.censored_outcomes};}).sort((a,b)=>a.horizon_minutes-b.horizon_minutes);}
const [instruments,candles,scanRuns,healthRows,performanceRows,reasonRows,eventFactorRows,eventRows]=await Promise.all([
 count("market_instruments",[["enabled",true]]),
 count("market_candles",[["is_closed",true]],"estimated"),
 rows("market_scan_runs","scan_id,started_at,completed_at,status,instruments_seen,instruments_evaluated,signals_found,errors_count,metadata","started_at",30),
 allRows("market_instrument_health","instrument_key,quality_status,checked_at","checked_at"),
 preMovePerformance(),
 rows("v_market_signal_reason_performance","asset_class,provider,timeframe,horizon_minutes,reason,completed_outcomes,winning_outcomes,losing_outcomes,win_rate_pct,avg_net_return_pct,avg_mfe_pct,avg_mae_pct","completed_outcomes",100),
 rows("v_market_move_event_factor_comparison","horizon_minutes,factor,factor_value,event_samples,control_samples,avg_event_return_pct,avg_control_return_pct","event_samples",100),
 rows("market_move_event_studies","instrument_key,provider,market_type,horizon_minutes,window_start_at,window_end_at,forward_return_pct,features,sample_type","forward_return_pct",250)
]);
const latestScan=scanRuns.find(x=>x.status==="success"&&(Number(x.instruments_seen)>=500||(x.metadata?.market_types||[]).includes("futures")))||scanRuns[0]||null;
const latestSignals=await scanSignals(latestScan?.scan_id);
const {data:preMoveObservations}=await queryWithRetry("pre-move candidates",()=>db.from("market_signal_evaluations").select("id,instrument_key,provider,asset_class,timeframe,evaluated_at,observed_at,current_price,score,signal_quality,reasons,momentum_pct,volume_ratio,trend_state,mtf_alignment,invalidation_price,target_price,features").eq("is_signal",true).eq("signal_stage","PRE_MOVE").order("evaluated_at",{ascending:true}).limit(2000));
const episodes=new Map();
for(const x of (preMoveObservations||[])){const key=x.instrument_key+"|"+x.timeframe,list=episodes.get(key)||[],last=list.at(-1);if(!last||Date.parse(x.evaluated_at)-Date.parse(last.evaluated_at)>30*60*1000)list.push(x);episodes.set(key,list);}
const preMoveCandidates=[...episodes.values()].flat().sort((a,b)=>Date.parse(b.evaluated_at)-Date.parse(a.evaluated_at)).slice(0,100);
const candidateIds=preMoveCandidates.map(x=>x.id);let candidateOutcomes=[];
if(candidateIds.length){const {data}=await queryWithRetry("pre-move outcomes",()=>db.from("market_signal_outcomes").select("signal_evaluation_id,horizon_minutes,status,entry_at,entry_price,exit_at,exit_price,net_return_pct,mfe_pct,mae_pct,censor_reason").in("signal_evaluation_id",candidateIds));candidateOutcomes=data||[];}
const candidateOutcomeMap=new Map();for(const o of candidateOutcomes){const a=candidateOutcomeMap.get(o.signal_evaluation_id)||[];a.push(o);candidateOutcomeMap.set(o.signal_evaluation_id,a);}
const preMoveRows=preMoveCandidates.map(x=>({...x,symbol:(x.instrument_key||"").split(":").pop().replace(/-SWAP-USDT$/i,"").replace(/USDT$/i,"").replace(/[^A-Z0-9]/gi,"").toUpperCase(),outcomes:candidateOutcomeMap.get(x.id)||[]}));
const health={total:healthRows.length,healthy:healthRows.filter(x=>x.quality_status==="HEALTHY").length,stale:healthRows.filter(x=>x.quality_status==="STALE"||x.quality_status==="NO_DATA").length,issues:healthRows.filter(x=>!["HEALTHY"].includes(x.quality_status)).length,checked_at:healthRows.reduce((a,x)=>!a||Date.parse(x.checked_at)>Date.parse(a)?x.checked_at:a,null)};
const performance=performanceRows.map(x=>({...x,completed_outcomes:Number(x.completed_outcomes||0),pending_outcomes:Number(x.pending_outcomes||0),censored_outcomes:Number(x.censored_outcomes||0),winning_outcomes:Number(x.winning_outcomes||0)}));
const moveMap=new Map();
for(const e of eventRows.filter(x=>x.sample_type==="EVENT")){
 const raw=(e.instrument_key||"").split(":").pop()||e.instrument_key;
 const symbol=raw.replace(/-SWAP-USDT$/i,"").replace(/USDT$/i,"").replace(/[^A-Z0-9]/gi,"").toUpperCase();
 const key=symbol+"|"+e.horizon_minutes;
 const old=moveMap.get(key);
 if(!old||Number(e.forward_return_pct)>Number(old.forward_return_pct))moveMap.set(key,{...e,symbol});
}
const eventMoves=[...moveMap.values()].sort((a,b)=>Number(b.forward_return_pct)-Number(a.forward_return_pct)).slice(0,90);
const data={generated_at:new Date().toISOString(),metrics:{instruments,candles},latestScan,health,paper:performance,paper_cohort:"PRE_MOVE_ONLY",signals:latestSignals,reasonPerformance:reasonRows,eventFactorComparison:eventFactorRows,eventMoves,preMoveCandidates:preMoveRows,runs:[]};
if(process.env.GITHUB_TOKEN){const res=await fetch("https://api.github.com/repos/"+process.env.GITHUB_REPOSITORY+"/actions/runs?per_page=8",{headers:{Authorization:"Bearer "+process.env.GITHUB_TOKEN,Accept:"application/vnd.github+json","X-GitHub-Api-Version":"2022-11-28"}});if(res.ok){const j=await res.json();data.runs=(j.workflow_runs||[]).map(x=>({name:x.name,status:x.status,conclusion:x.conclusion,created_at:x.created_at,url:x.html_url}));}}
const serialized=JSON.stringify(data);
await writeFile(new URL("./data.json",import.meta.url),serialized);
let storageError=null;
for(let attempt=0;attempt<4;attempt++){
 const result=await db.storage.from("amis-dashboard").upload("data.json",serialized,{contentType:"application/json",cacheControl:"60",upsert:true});
 storageError=result.error;
 if(!storageError)break;
 if(attempt<3){const delay=1000*2**attempt;console.warn("Private dashboard storage is temporarily unavailable; retry",attempt+1,"in",delay,"ms:",describeError(storageError));await wait(delay);}
}
if(storageError) throw new Error("Private dashboard upload failed after retries: "+describeError(storageError));
await unlink(new URL("./data.json",import.meta.url));
console.log("Private dashboard data uploaded",JSON.stringify({bytes:Buffer.byteLength(serialized),metrics:data.metrics,latestScan,health,paper:data.paper,signals:latestSignals.length}));
