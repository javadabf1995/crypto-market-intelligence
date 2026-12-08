import "dotenv/config";
import {supabase} from "../supabase.js";
const {data,error}=await supabase.rpc("update_market_signal_outcomes");
if(error){console.error("Paper outcome update failed:",error.message);process.exitCode=1;}else{const r=Array.isArray(data)?data[0]:data;console.log("PAPER OUTCOME UPDATE");console.log("New:",r?.out_created,"Entered:",r?.out_entered,"Completed:",r?.out_completed);console.log("No orders are sent. Costs are fixed research assumptions.");}