import "dotenv/config";
import { randomUUID } from "node:crypto";
import { supabase } from "../supabase.js";

const requested = (process.env.MARKET_INSTRUMENT_KEYS || "")
  .split(",").map((value) => value.trim()).filter(Boolean);
const marketTypes = new Set((process.env.MARKET_MARKET_TYPES || "")
  .split(",").map((value) => value.trim()).filter(Boolean));
const PAGE = 1000;
const LOOKBACK_DAYS = Number(process.env.MARKET_QUALITY_LOOKBACK_DAYS || 30);
const CONCURRENCY = Math.max(1, Math.min(Number(process.env.MARKET_QUALITY_CONCURRENCY || 10), 20));

function timeframeMinutes(value) {
  const match = /^(\d+)(m|min|h|d)$/.exec(String(value || ""));
  if (!match) return 5;
  const amount = Number(match[1]);
  return match[2] === "h" ? amount * 60 : match[2] === "d" ? amount * 1440 : amount;
}

async function loadCandles(instrument, since) {
  const rows = [];
  for (let offset = 0; ; offset += PAGE) {
    const { data, error } = await supabase.from("market_candles")
      .select("candle_open_at,candle_close_at,volume,is_closed")
      .eq("instrument_key", instrument.instrument_key)
      .eq("timeframe", instrument.timeframe)
      .eq("is_closed", true)
      .gte("candle_open_at", since)
      .order("candle_open_at", { ascending: true })
      .range(offset, offset + PAGE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data || []));
    if (!data || data.length < PAGE) break;
  }
  return rows;
}

async function main() {
  if (!requested.length && !marketTypes.size) {
    throw new Error("Set MARKET_INSTRUMENT_KEYS or MARKET_MARKET_TYPES to scope the quality audit.");
  }
  let instrumentQuery = supabase.from("market_instruments")
    .select("instrument_key,asset_class,provider,timeframe,market_type")
    .eq("enabled", true);
  if (requested.length) instrumentQuery = instrumentQuery.in("instrument_key", requested);
  if (marketTypes.size) instrumentQuery = instrumentQuery.in("market_type", [...marketTypes]);
  const { data: instruments, error: instrumentError } = await instrumentQuery.order("instrument_key");
  if (instrumentError) throw new Error(instrumentError.message);
  if (requested.length && (instruments || []).length !== new Set(requested).size) {
    throw new Error("One or more requested instruments are missing, disabled, or outside MARKET_MARKET_TYPES.");
  }
  if (!instruments?.length) throw new Error("No enabled instruments matched the quality audit scope.");

  const runId = randomUUID();
  const startedAt = new Date().toISOString();
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString();
  const { error: runError } = await supabase.from("market_quality_runs")
    .insert({ run_id: runId, started_at: startedAt, status: "running",
      metadata: { scope: requested, market_types: [...marketTypes], lookback_days: LOOKBACK_DAYS, mode: "scoped_incremental" } });
  if (runError) throw new Error(runError.message);

  let candlesChecked = 0;
  let issueCount = 0;
  const gapEvents = new Map();
  const pendingGapIssues = [];
  const healthRows = [];
  const instrumentGapMap = new Map();
  try {
    let nextInstrument = 0;
    const workers = Array.from({ length: Math.min(CONCURRENCY, instruments.length) }, async () => {
      while (true) {
        const index = nextInstrument++;
        if (index >= instruments.length) return;
        const instrument = instruments[index];
      const candles = await loadCandles(instrument, since);
      candlesChecked += candles.length;
      const interval = timeframeMinutes(instrument.timeframe);
      let gapCount = 0;
      let maxGapMinutes = null;
      const instrumentGapTimestamps = [];
      let nullVolumeCount = 0;
      for (let i = 0; i < candles.length; i++) {
        if (candles[i].volume == null) nullVolumeCount++;
        if (i === 0) continue;
        const gap = (Date.parse(candles[i].candle_open_at) - Date.parse(candles[i - 1].candle_open_at)) / 60000;
        if (gap > interval * 1.5) {
          gapCount++;
          maxGapMinutes = Math.max(maxGapMinutes ?? 0, gap);
          const gapKey = candles[i].candle_open_at;
          instrumentGapTimestamps.push(gapKey);
          if (!gapEvents.has(gapKey)) gapEvents.set(gapKey, new Set());
          gapEvents.get(gapKey).add(instrument.instrument_key);
        }
      }
      const lastClosedAt = candles.length
        ? candles.reduce((latest, row) => Date.parse(row.candle_close_at) > Date.parse(latest) ? row.candle_close_at : latest, candles[0].candle_close_at)
        : null;
      const ageMinutes = lastClosedAt ? (Date.now() - Date.parse(lastClosedAt)) / 60000 : null;
      const staleAfter = Math.max(15, interval * 3);
      const status = !candles.length ? "NO_DATA"
        : ageMinutes > staleAfter ? "STALE"
        : gapCount > 0 ? "GAPS" : "HEALTHY";
      instrumentGapMap.set(instrument.instrument_key, instrumentGapTimestamps);
      const health = {
        instrument_key: instrument.instrument_key, asset_class: instrument.asset_class,
        provider: instrument.provider, timeframe: instrument.timeframe,
        candle_count: candles.length, last_closed_at: lastClosedAt, age_minutes: ageMinutes,
        gap_count: gapCount, max_gap_minutes: maxGapMinutes, null_volume_count: nullVolumeCount,
        quality_status: status, checked_at: new Date().toISOString(),
        details: { audit_run_id: runId, lookback_days: LOOKBACK_DAYS, scoped: true }
      };
      healthRows.push(health);

      const issues = [];
      if (!candles.length) issues.push({ check_code: "NO_CLOSED_CANDLES", severity: "critical",
        details: { timeframe: instrument.timeframe, lookback_days: LOOKBACK_DAYS } });
      if (candles.length && ageMinutes > staleAfter) issues.push({ check_code: "STALE_CANDLES", severity: "warning",
        details: { last_closed_at: lastClosedAt, age_minutes: Number(ageMinutes.toFixed(2)), stale_after_minutes: staleAfter } });
      if (gapCount) pendingGapIssues.push({
        run_id: runId, instrument_key: instrument.instrument_key,
        check_code: "TIME_GAPS", severity: "warning",
        details: { gap_count: gapCount, max_gap_minutes: maxGapMinutes, timeframe: instrument.timeframe, gap_timestamps: instrumentGapTimestamps }
      });
      if (nullVolumeCount && ["crypto", "equity"].includes(instrument.asset_class)) issues.push({
        check_code: "MISSING_VOLUME", severity: "info", details: { null_volume_count: nullVolumeCount }
      });
      if (issues.length) {
        const { error: issueError } = await supabase.from("market_candle_quality_issues")
          .insert(issues.map((issue) => ({ run_id: runId, instrument_key: instrument.instrument_key, ...issue })));
        if (issueError) throw new Error(issueError.message);
        issueCount += issues.length;
      }
      console.log("QUALITY", instrument.instrument_key, "bars", candles.length,
        "gaps", gapCount, "age_min", ageMinutes == null ? "n/a" : ageMinutes.toFixed(1), "status", status);
      }
    });
    await Promise.all(workers);
    const systemicThreshold = Math.max(5, Math.ceil(instruments.length * 0.2));
    const systemicGapKeys = [...gapEvents.entries()]
      .filter(([, affected]) => affected.size >= systemicThreshold)
      .map(([gapAt]) => gapAt);
    const systemicGapSet = new Set(systemicGapKeys);
    for (const health of healthRows) {
      if (health.quality_status === "GAPS") {
        const timestamps = instrumentGapMap.get(health.instrument_key) || [];
        health.quality_status = timestamps.length && timestamps.every((timestamp) => systemicGapSet.has(timestamp))
          ? "SYSTEMIC_GAPS" : "GAPS";
      }
    }
    for (let offset = 0; offset < healthRows.length; offset += 100) {
      const { error: healthError } = await supabase.from("market_instrument_health")
        .upsert(healthRows.slice(offset, offset + 100), { onConflict: "instrument_key" });
      if (healthError) throw new Error(healthError.message);
    }
    const gapIssueRows = pendingGapIssues.map((issue) => ({
      ...issue,
      check_code: (issue.details.gap_timestamps || []).some((timestamp) => systemicGapSet.has(timestamp))
        ? "SYSTEMIC_TIME_GAPS" : "TIME_GAPS",
      details: {
        ...issue.details,
        systemic_gap_count: systemicGapKeys.length,
        systemic_gap_threshold_instruments: systemicThreshold,
        systemic_gap_timestamps: systemicGapKeys.slice(0, 20)
      }
    }));
    if (gapIssueRows.length) {
      const { error: gapIssueError } = await supabase.from("market_candle_quality_issues").insert(gapIssueRows);
      if (gapIssueError) throw new Error(gapIssueError.message);
      issueCount += gapIssueRows.length;
    }
    console.log("QUALITY GAP CLASSIFICATION", {
      commonGapTimestamps: systemicGapKeys.length,
      thresholdInstruments: systemicThreshold,
      affectedInstruments: Math.max(0, ...systemicGapKeys.map((key) => gapEvents.get(key)?.size || 0)),
    });
    const { error: finishError } = await supabase.from("market_quality_runs").update({
      completed_at: new Date().toISOString(), status: "success",
      instruments_checked: instruments.length, candles_checked: candlesChecked, issues_count: issueCount
    }).eq("run_id", runId);
    if (finishError) throw new Error(finishError.message);
    console.log("QUALITY AUDIT COMPLETED", runId, "instruments", instruments.length, "concurrency", CONCURRENCY,
      "candles", candlesChecked, "issues", issueCount);
  } catch (error) {
    await supabase.from("market_quality_runs").update({
      completed_at: new Date().toISOString(), status: "failed",
      metadata: { scope: requested, market_types: [...marketTypes], error: error.message }
    }).eq("run_id", runId);
    throw error;
  }
}

main().catch((error) => {
  console.error("Market quality audit failed:", error.message);
  process.exitCode = 1;
});
