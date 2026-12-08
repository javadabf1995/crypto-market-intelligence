import "dotenv/config";
import {supabase} from "../supabase.js";
const {data,error}=await supabase.rpc("run_market_quality_audit");
if(error){console.error("Market quality audit failed:",error.message);process.exitCode=1;}else{const r=Array.isArray(data)?data[0]:data;console.log("MARKET DATA QUALITY AUDIT");console.log("Run:",r?.out_run_id);console.log("Instruments:",r?.out_instruments_checked);console.log("Candles:",r?.out_candles_checked);console.log("Issues:",r?.out_issues_count);}