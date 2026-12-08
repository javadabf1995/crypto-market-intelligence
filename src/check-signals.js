import { supabase } from "./supabase.js";

const { data, error } = await supabase
  .from("signal_evaluations")
  .select("id, scan_id, evaluated_at, pair_address, score, is_signal")
  .gte("evaluated_at", "2026-11-17T00:00:00Z")
  .order("evaluated_at", { ascending: false });

if (error) {
  console.error("READ ERROR:", error.message);
  process.exit(1);
}

console.log("Rows found:", data.length);
console.log(JSON.stringify(data, null, 2));
