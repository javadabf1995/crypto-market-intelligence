import "dotenv/config";
import { supabase } from "./supabase.js";

const CONFIG = {
  CHAIN: "solana",

  POLL_INTERVAL_MS: 15_000,
  REQUEST_DELAY_MS: 300,
  REQUEST_TIMEOUT_MS: 15_000,

  PAGE_SIZE: 500,

  MAX_MONITOR_AGE_MINUTES: 1450,
  INITIAL_DEADLINE_MINUTES: 1.5,
};

const CHECKPOINTS = [
  { key: "1m", minute: 1, deadline: 2.5 },
  { key: "5m", minute: 5, deadline: 7 },
  { key: "15m", minute: 15, deadline: 17 },
  { key: "30m", minute: 30, deadline: 32 },
  { key: "60m", minute: 60, deadline: 65 },
  { key: "120m", minute: 120, deadline: 130 },
  { key: "240m", minute: 240, deadline: 250 },
  { key: "480m", minute: 480, deadline: 490 },
  { key: "720m", minute: 720, deadline: 730 },
  { key: "1440m", minute: 1440, deadline: 1450 },
];

// Process-level caches
const missedLogged = new Set();
const completedSignals = new Set();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function getSignalAge(signal) {
  return (Date.now() - new Date(signal.evaluated_at).getTime()) / 60_000;
}

// --------------------------------------------------
// FETCH ACTIVE SIGNALS
// --------------------------------------------------

async function fetchActiveSignals() {
  const signals = [];

  const cutoff = new Date(
    Date.now() - CONFIG.MAX_MONITOR_AGE_MINUTES * 60_000,
  ).toISOString();

  let from = 0;

  while (true) {
    const { data, error } = await supabase
      .from("signal_evaluations")
      .select(
        `
        id,
        chain_id,
        pair_address,
        evaluated_at,
        current_price_usd
      `,
      )
      .eq("is_signal", true)
      .eq("chain_id", CONFIG.CHAIN)
      .gte("evaluated_at", cutoff)
      .order("evaluated_at", { ascending: true })
      .range(from, from + CONFIG.PAGE_SIZE - 1);

    if (error) {
      throw new Error(`Signal query failed: ${error.message}`);
    }

    signals.push(...(data || []));

    if (!data || data.length < CONFIG.PAGE_SIZE) {
      break;
    }

    from += CONFIG.PAGE_SIZE;
  }

  // Exclude signals completed in this process.
  return signals.filter((signal) => !completedSignals.has(String(signal.id)));
}

// --------------------------------------------------
// FETCH SAVED CHECKPOINTS
// --------------------------------------------------

async function fetchSavedCheckpoints(signalId) {
  const { data, error } = await supabase
    .from("signal_monitor_observations")
    .select("checkpoint_key")
    .eq("signal_evaluation_id", signalId);

  if (error) {
    throw new Error(`Checkpoint query failed: ${error.message}`);
  }

  return new Set(
    (data || []).map((item) => item.checkpoint_key).filter(Boolean),
  );
}

// --------------------------------------------------
// COMPLETION DETECTION
// --------------------------------------------------

function isSignalComplete(ageMinutes, savedKeys) {
  const initialResolved =
    savedKeys.has("initial") || ageMinutes > CONFIG.INITIAL_DEADLINE_MINUTES;

  const checkpointsResolved = CHECKPOINTS.every(
    (checkpoint) =>
      savedKeys.has(checkpoint.key) || ageMinutes > checkpoint.deadline,
  );

  return initialResolved && checkpointsResolved;
}

// --------------------------------------------------
// FETCH MARKET DATA
// --------------------------------------------------

async function fetchPairPrice(pairAddress) {
  const url = `https://api.dexscreener.com/latest/dex/pairs/solana/${pairAddress}`;

  const response = await fetch(url, {
    signal: AbortSignal.timeout(CONFIG.REQUEST_TIMEOUT_MS),
  });

  if (!response.ok) {
    throw new Error(`DexScreener HTTP ${response.status}`);
  }

  const data = await response.json();

  const pair = (data.pairs || []).find(
    (item) =>
      item.chainId === CONFIG.CHAIN &&
      item.pairAddress?.toLowerCase() === pairAddress.toLowerCase(),
  );

  if (!pair) return null;

  const price = Number(pair.priceUsd);

  if (!Number.isFinite(price) || price <= 0) {
    return null;
  }

  const toNumberOrNull = (value) => {
    if (value === null || value === undefined) {
      return null;
    }

    const number = Number(value);

    return Number.isFinite(number) ? number : null;
  };

  return {
    price_usd: price,
    liquidity_usd: toNumberOrNull(pair.liquidity?.usd),
    volume_m5: toNumberOrNull(pair.volume?.m5),
    buys_m5: toNumberOrNull(pair.txns?.m5?.buys),
    sells_m5: toNumberOrNull(pair.txns?.m5?.sells),
  };
}

// --------------------------------------------------
// MISSED CHECKPOINT LOGGING
// --------------------------------------------------

function logMissed(signalId, checkpointKey, ageMinutes) {
  const logKey = `${signalId}:${checkpointKey}`;

  if (missedLogged.has(logKey)) return;

  console.warn(
    `  MISSED [${checkpointKey}] | ` +
      `Signal ${signalId} | ` +
      `Age: ${ageMinutes.toFixed(2)}m`,
  );

  missedLogged.add(logKey);
}

// --------------------------------------------------
// SELECT DUE CHECKPOINT
// --------------------------------------------------

function selectDueCheckpoint(signalId, ageMinutes, savedKeys) {
  if (!savedKeys.has("initial")) {
    if (ageMinutes <= CONFIG.INITIAL_DEADLINE_MINUTES) {
      return {
        key: "initial",
        minute: 0,
        deadline: CONFIG.INITIAL_DEADLINE_MINUTES,
        late: ageMinutes > 0.5,
      };
    }

    logMissed(signalId, "initial", ageMinutes);
  }

  for (const checkpoint of CHECKPOINTS) {
    if (savedKeys.has(checkpoint.key)) {
      continue;
    }

    if (ageMinutes > checkpoint.deadline) {
      logMissed(signalId, checkpoint.key, ageMinutes);
      continue;
    }

    if (ageMinutes >= checkpoint.minute) {
      return {
        ...checkpoint,
        late: ageMinutes > checkpoint.minute + 0.5,
      };
    }
  }

  return null;
}

// --------------------------------------------------
// PERFORMANCE EXTREMES
// --------------------------------------------------

async function getPerformanceExtremes(signalId) {
  const { data, error } = await supabase
    .from("signal_monitor_observations")
    .select("return_pct")
    .eq("signal_evaluation_id", signalId);

  if (error) {
    throw new Error(`Performance query failed: ${error.message}`);
  }

  const returns = (data || [])
    .map((item) => Number(item.return_pct))
    .filter(Number.isFinite);

  if (!returns.length) return null;

  return {
    mfe: Math.max(...returns),
    mae: Math.min(...returns),
    count: returns.length,
  };
}

// --------------------------------------------------
// SAVE OBSERVATION
// --------------------------------------------------

async function saveObservation(signal, marketData, checkpoint) {
  const observedAt = new Date();
  const signalTime = new Date(signal.evaluated_at);

  const minutesSinceSignal =
    (observedAt.getTime() - signalTime.getTime()) / 60_000;

  const entryPrice = Number(signal.current_price_usd);

  if (
    !Number.isFinite(entryPrice) ||
    entryPrice <= 0 ||
    !Number.isFinite(minutesSinceSignal) ||
    minutesSinceSignal < 0
  ) {
    return false;
  }

  const returnPct = (marketData.price_usd / entryPrice - 1) * 100;

  const observation = {
    signal_evaluation_id: signal.id,
    checkpoint_key: checkpoint.key,

    observed_at: observedAt.toISOString(),
    minutes_since_signal: minutesSinceSignal,

    price_usd: marketData.price_usd,
    return_pct: returnPct,

    liquidity_usd: marketData.liquidity_usd,
    volume_m5: marketData.volume_m5,
    buys_m5: marketData.buys_m5,
    sells_m5: marketData.sells_m5,
  };

  const { error } = await supabase
    .from("signal_monitor_observations")
    .insert(observation);

  if (error) {
    if (error.code === "23505") {
      console.log(`  Duplicate checkpoint ignored: ${checkpoint.key}`);

      return false;
    }

    throw new Error(`Observation save failed: ${error.message}`);
  }

  console.log(
    `  SAVED [${checkpoint.key}] | ` +
      `Elapsed: ${minutesSinceSignal.toFixed(2)}m | ` +
      `Price: $${marketData.price_usd} | ` +
      `Return: ${returnPct >= 0 ? "+" : ""}` +
      `${returnPct.toFixed(2)}%` +
      (checkpoint.late ? " | LATE" : ""),
  );

  const extremes = await getPerformanceExtremes(signal.id);

  if (extremes) {
    console.log(
      `  Sampled MFE: ${extremes.mfe >= 0 ? "+" : ""}` +
        `${extremes.mfe.toFixed(2)}% | ` +
        `Sampled MAE: ${extremes.mae >= 0 ? "+" : ""}` +
        `${extremes.mae.toFixed(2)}% | ` +
        `Observations: ${extremes.count}`,
    );
  }

  return true;
}

// --------------------------------------------------
// MONITOR ONE SIGNAL
// --------------------------------------------------

async function monitorSignal(signal) {
  const ageMinutes = getSignalAge(signal);
  const signalId = String(signal.id);

  if (
    !Number.isFinite(ageMinutes) ||
    ageMinutes < 0 ||
    ageMinutes > CONFIG.MAX_MONITOR_AGE_MINUTES
  ) {
    return { status: "expired" };
  }

  if (completedSignals.has(signalId)) {
    return { status: "completed" };
  }

  const savedKeys = await fetchSavedCheckpoints(signal.id);

  // Resolve all saved or missed checkpoints.
  if (isSignalComplete(ageMinutes, savedKeys)) {
    completedSignals.add(signalId);

    // Log missed checkpoints once when completion is detected.
    if (!savedKeys.has("initial")) {
      logMissed(signal.id, "initial", ageMinutes);
    }

    for (const checkpoint of CHECKPOINTS) {
      if (!savedKeys.has(checkpoint.key)) {
        logMissed(signal.id, checkpoint.key, ageMinutes);
      }
    }

    console.log(
      `\nCOMPLETED | Signal ${signal.id} | ` + `Age: ${ageMinutes.toFixed(2)}m`,
    );

    console.log(`  Saved checkpoints: ${[...savedKeys].join(", ") || "None"}`);

    return { status: "completed" };
  }

  const checkpoint = selectDueCheckpoint(signal.id, ageMinutes, savedKeys);

  if (!checkpoint) {
    return { status: "waiting" };
  }

  console.log(`\nMonitoring: ${signal.pair_address}`);
  console.log(`Signal ID: ${signal.id}`);
  console.log(`Checkpoint: ${checkpoint.key}`);
  console.log(`Signal age: ${ageMinutes.toFixed(2)}m`);
  console.log(`Entry price: $${signal.current_price_usd}`);

  const marketData = await fetchPairPrice(signal.pair_address);

  if (!marketData) {
    console.log("  Pair data unavailable. Will retry.");
    return { status: "retry" };
  }

  const saved = await saveObservation(signal, marketData, checkpoint);

  return {
    status: saved ? "saved" : "skipped",
  };
}

// --------------------------------------------------
// MONITOR CYCLE
// --------------------------------------------------

async function monitorCycle() {
  const signals = await fetchActiveSignals();

  console.log(`\nActive signals: ${signals.length}`);

  const stats = {
    saved: 0,
    waiting: 0,
    retry: 0,
    skipped: 0,
    failed: 0,
    expired: 0,
    completed: 0,
  };

  for (const signal of signals) {
    try {
      const result = await monitorSignal(signal);

      stats[result.status] = (stats[result.status] || 0) + 1;
    } catch (error) {
      stats.failed++;

      console.error(`  Monitor error [Signal ${signal.id}]:`, error.message);
    }

    await sleep(CONFIG.REQUEST_DELAY_MS);
  }

  console.log("\nMonitor cycle summary:");
  console.log(`Saved: ${stats.saved}`);
  console.log(`Waiting: ${stats.waiting}`);
  console.log(`Retry: ${stats.retry}`);
  console.log(`Skipped: ${stats.skipped}`);
  console.log(`Failed: ${stats.failed}`);
  console.log(`Expired: ${stats.expired}`);
  console.log(`Completed: ${stats.completed}`);
  console.log(`Cached completed signals: ${completedSignals.size}`);
}

// --------------------------------------------------
// MAIN
// --------------------------------------------------

async function main() {
  const runOnce = process.argv.includes("--once");
  const durationArg = process.argv.find((arg) => arg.startsWith("--duration-minutes="));
  const durationMinutes = durationArg
    ? Number(durationArg.split("=")[1])
    : null;
  const deadline =
    Number.isFinite(durationMinutes) && durationMinutes > 0
      ? Date.now() + durationMinutes * 60_000
      : null;

  console.log("================================");
  console.log("Crypto Pump Scanner - Signal Monitor");
  console.log("================================");

  console.log(`Polling interval: ${CONFIG.POLL_INTERVAL_MS / 1000} seconds`);

  console.log(
    `Maximum monitoring age: ${CONFIG.MAX_MONITOR_AGE_MINUTES} minutes`,
  );

  console.log(`Initial deadline: ${CONFIG.INITIAL_DEADLINE_MINUTES} minutes`);

  console.log("Checkpoints:");
  console.log("Initial, 1m, 5m, 15m, 30m, 1h, 2h, 4h, 8h, 12h, 24h");

  console.log("Mode: CONTINUOUS");
  console.log("Completed signals will be excluded from future cycles.");

  while (true) {
    try {
      await monitorCycle();
    } catch (error) {
      console.error("\nMonitor cycle failed:", error.message);
    }

    if (runOnce) {
      console.log("\nSingle monitoring cycle completed (--once).");
      break;
    }

    if (deadline && Date.now() >= deadline) {
      console.log(`\nMonitoring window completed (${durationMinutes} minutes).`);
      break;
    }

    const remainingMs = deadline ? Math.max(0, deadline - Date.now()) : CONFIG.POLL_INTERVAL_MS;
    const sleepMs = Math.min(CONFIG.POLL_INTERVAL_MS, remainingMs);
    console.log(
      `\nNext monitoring cycle in ${Math.round(sleepMs / 1000)} seconds...`,
    );

    if (sleepMs > 0) await sleep(sleepMs);
  }
}

main().catch((error) => {
  console.error("Signal Monitor failed:", error.message);
  process.exitCode = 1;
});
