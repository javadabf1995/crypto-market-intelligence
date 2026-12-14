import "dotenv/config";
import { randomUUID } from "node:crypto";
import { supabase } from "./supabase.js";
import {
  mkdir,
  writeFile,
  readdir,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";

const CONFIG = {
  CHAIN: "solana",

  LOOKBACK_HOURS: 24,
  MAX_LATEST_AGE_MINUTES: 10,
  MAX_SNAPSHOT_GAP_MINUTES: 20,
  MAX_PRICE_CHANGE_PCT: 30,

  MIN_LIQUIDITY_USD: 5000,
  MIN_EARLY_PRICE_CHANGE_PCT: 0.3,
  MAX_EARLY_PRICE_CHANGE_PCT: 3,
  MIN_VOLUME_SURGE: 1.5,

  SIGNAL_SCORE_THRESHOLD: 55,

  DATABASE_PAGE_SIZE: 1000,
  INSERT_BATCH_SIZE: 100,

  BACKUP_DIR: "data/pending-evaluations",
  ARCHIVE_DIR: "data/completed-evaluations",
};

// ============================================
// Utility
// ============================================

function toNumber(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  const number = Number(value);

  return Number.isFinite(number) ? number : null;
}

// ============================================
// Fetch snapshots
// ============================================

async function fetchRecentSnapshots() {
  const allSnapshots = [];
  let from = 0;

  const since = new Date(
    Date.now() - CONFIG.LOOKBACK_HOURS * 60 * 60 * 1000,
  ).toISOString();

  while (true) {
    const to = from + CONFIG.DATABASE_PAGE_SIZE - 1;

    const { data, error } = await supabase
      .from("pair_snapshots")
      .select(
        `
        id,
        chain_id,
        pair_address,
        captured_at,
        price_usd,
        liquidity_usd,
        volume_m5,
        buys_m5,
        sells_m5
      `,
      )
      .eq("chain_id", CONFIG.CHAIN)
      .gte("captured_at", since)
      .order("pair_address", { ascending: true })
      .order("captured_at", { ascending: false })
      .order("id", { ascending: false })
      .range(from, to);

    if (error) {
      throw new Error(`Failed to fetch snapshots: ${error.message}`);
    }

    allSnapshots.push(...(data || []));

    if (!data || data.length < CONFIG.DATABASE_PAGE_SIZE) {
      break;
    }

    from += CONFIG.DATABASE_PAGE_SIZE;
  }

  return allSnapshots;
}

// ============================================
// Group snapshots
// ============================================

function groupSnapshotsByPair(snapshots) {
  const grouped = new Map();

  for (const snapshot of snapshots) {
    if (!grouped.has(snapshot.pair_address)) {
      grouped.set(snapshot.pair_address, []);
    }

    const pairSnapshots = grouped.get(snapshot.pair_address);

    if (pairSnapshots.length < 2) {
      pairSnapshots.push(snapshot);
    }
  }

  return grouped;
}

// ============================================
// Scoring
// ============================================

function calculateScore(metrics) {
  let score = 0;
  const reasons = [];
  const add = (points, reason) => {
    score += points;
    reasons.push({ points, reason });
  };

  // Early momentum: reward a controlled move, not an already completed pump.
  if (metrics.priceChangePct >= 0.3 && metrics.priceChangePct <= 1.5) {
    add(12, "Early positive price momentum");
  } else if (metrics.priceChangePct > 1.5 && metrics.priceChangePct <= 3) {
    add(6, "Moderate positive price momentum");
  }

  if (metrics.volumeSurgeRatio !== null) {
    if (metrics.volumeSurgeRatio >= 3) add(25, "Strong 5-minute volume acceleration");
    else if (metrics.volumeSurgeRatio >= 2) add(20, "High 5-minute volume acceleration");
    else if (metrics.volumeSurgeRatio >= 1.5) add(10, "Increasing 5-minute volume");
  }

  if (metrics.buyPressurePct >= 75) add(20, "Strong buying pressure");
  else if (metrics.buyPressurePct >= 65) add(15, "Positive buying pressure");
  else if (metrics.buyPressurePct >= 55) add(8, "Moderate buying pressure");

  const totalTrades = metrics.buys + metrics.sells;
  if (totalTrades >= 30) add(10, "High trading activity");
  else if (totalTrades >= 15) add(7, "Good trading activity");
  else if (totalTrades >= 10) add(5, "Sustained trading activity");

  if (metrics.liquidityUsd >= 50000) add(15, "Liquidity above $50,000");
  else if (metrics.liquidityUsd >= 20000) add(12, "Liquidity above $20,000");
  else if (metrics.liquidityUsd >= 10000) add(8, "Liquidity above $10,000");
  else if (metrics.liquidityUsd >= 5000) add(4, "Liquidity above $5,000");

  return { score: Math.min(score, 100), reasons };
}
// ============================================
// Evaluate pair
// ============================================

function evaluatePair(pairSnapshots, now) {
  const reject = (reason) => ({
    eligible: false,
    reason,
  });

  if (pairSnapshots.length < 2) {
    return reject("NOT_ENOUGH_SNAPSHOTS");
  }

  const [current, previous] = pairSnapshots;

  const currentTime = new Date(current.captured_at).getTime();
  const previousTime = new Date(previous.captured_at).getTime();

  if (!Number.isFinite(currentTime) || !Number.isFinite(previousTime)) {
    return reject("INVALID_TIMESTAMP");
  }

  const currentAgeMinutes = (now - currentTime) / 60000;
  const gapSeconds = (currentTime - previousTime) / 1000;

  if (
    currentAgeMinutes < 0 ||
    currentAgeMinutes > CONFIG.MAX_LATEST_AGE_MINUTES
  ) {
    return reject("STALE_OR_FUTURE_SNAPSHOT");
  }

  if (gapSeconds <= 0) {
    return reject("INVALID_SNAPSHOT_GAP");
  }

  if (gapSeconds > CONFIG.MAX_SNAPSHOT_GAP_MINUTES * 60) {
    return reject("SNAPSHOT_GAP_TOO_LARGE");
  }

  const currentPrice = toNumber(current.price_usd);
  const previousPrice = toNumber(previous.price_usd);
  const liquidity = toNumber(current.liquidity_usd);

  const volume = toNumber(current.volume_m5);
  const previousVolume = toNumber(previous.volume_m5);

  const buys = toNumber(current.buys_m5);
  const sells = toNumber(current.sells_m5);

  if (
    currentPrice === null ||
    previousPrice === null ||
    liquidity === null ||
    volume === null ||
    buys === null ||
    sells === null
  ) {
    return reject("NULL_REQUIRED_METRIC");
  }

  if (currentPrice <= 0 || previousPrice <= 0) {
    return reject("INVALID_PRICE");
  }

  if (liquidity < CONFIG.MIN_LIQUIDITY_USD) {
    return reject("LOW_LIQUIDITY");
  }

  if (volume < 0 || buys < 0 || sells < 0) {
    return reject("INVALID_ACTIVITY_DATA");
  }

  const priceChangePct = (currentPrice / previousPrice - 1) * 100;

  // Reject corrupted/stale price jumps instead of turning them into pump signals.
  if (
    !Number.isFinite(priceChangePct) ||
    priceChangePct > CONFIG.MAX_PRICE_CHANGE_PCT ||
    priceChangePct < -50
  ) {
    return reject("PRICE_OUTLIER");
  }

  const volumeSurgeRatio =
    previousVolume !== null && previousVolume > 0
      ? volume / previousVolume
      : null;

  const totalTrades = buys + sells;

  const buyPressurePct = totalTrades > 0 ? (buys / totalTrades) * 100 : 0;

  const metrics = {
    priceChangePct,
    volumeSurgeRatio,
    buyPressurePct,
    buys,
    sells,
    liquidityUsd: liquidity,
  };

  const { score, reasons } = calculateScore(metrics);

  const totalTradesForSignal = buys + sells;
  const isSignal =
    score >= CONFIG.SIGNAL_SCORE_THRESHOLD &&
    priceChangePct >= CONFIG.MIN_EARLY_PRICE_CHANGE_PCT &&
    priceChangePct <= CONFIG.MAX_EARLY_PRICE_CHANGE_PCT &&
    volumeSurgeRatio !== null &&
    volumeSurgeRatio >= 2 &&
    buyPressurePct >= 65 &&
    totalTradesForSignal >= 10 &&
    liquidity >= 10_000;

  return {
    eligible: true,

    result: {
      chain_id: CONFIG.CHAIN,
      pair_address: current.pair_address,

      current_snapshot_id: current.id,
      previous_snapshot_id: previous.id,

      snapshot_gap_seconds: gapSeconds,

      current_price_usd: currentPrice,
      previous_price_usd: previousPrice,
      price_change_pct: priceChangePct,

      liquidity_usd: liquidity,

      volume_m5: volume,
      previous_volume_m5: previousVolume,
      volume_surge_ratio: volumeSurgeRatio,

      buys_m5: buys,
      sells_m5: sells,
      buy_pressure_pct: buyPressurePct,

      score,
      is_signal: isSignal,
      reasons,
    },
  };
}

// ============================================
// Validate evaluation rows
// ============================================

function validateEvaluations(rows) {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("Invalid or empty evaluations.");
  }

  const scanIds = new Set(rows.map((row) => row.scan_id));

  if (scanIds.size !== 1 || !rows[0].scan_id) {
    throw new Error(
      "Evaluations contain invalid or inconsistent scan_id values.",
    );
  }

  const pairAddresses = rows.map((row) => row.pair_address);

  if (
    pairAddresses.some(
      (address) => typeof address !== "string" || !address.trim(),
    )
  ) {
    throw new Error("Evaluations contain an invalid pair_address.");
  }

  const uniquePairs = new Set(pairAddresses);

  if (uniquePairs.size !== rows.length) {
    throw new Error("Duplicate pair_address found in evaluations.");
  }

  return rows[0].scan_id;
}

// ============================================
// Fetch all saved pair addresses for a scan
// ============================================

async function fetchSavedPairAddresses(scanId) {
  const pairAddresses = new Set();
  let from = 0;

  while (true) {
    const to = from + CONFIG.DATABASE_PAGE_SIZE - 1;

    const { data, error } = await supabase
      .from("signal_evaluations")
      .select("pair_address")
      .eq("scan_id", scanId)
      .range(from, to);

    if (error) {
      throw new Error(`Could not read saved evaluations: ${error.message}`);
    }

    for (const row of data || []) {
      pairAddresses.add(row.pair_address);
    }

    if (!data || data.length < CONFIG.DATABASE_PAGE_SIZE) {
      break;
    }

    from += CONFIG.DATABASE_PAGE_SIZE;
  }

  return pairAddresses;
}

// ============================================
// Archive completed backup
// ============================================

async function archiveBackup(backupFile) {
  const archiveDir = path.resolve(CONFIG.ARCHIVE_DIR);

  await mkdir(archiveDir, { recursive: true });

  const archiveFile = path.join(archiveDir, path.basename(backupFile));

  try {
    await rename(backupFile, archiveFile);
  } catch (error) {
    // Handle an existing archive file safely.
    if (error.code !== "EEXIST" && error.code !== "EPERM") {
      throw error;
    }

    let archivedContent;

    try {
      archivedContent = await readFile(archiveFile, "utf8");
    } catch {
      throw error;
    }

    const pendingContent = await readFile(backupFile, "utf8");

    if (archivedContent !== pendingContent) {
      throw new Error(
        `Archive conflict. Pending backup preserved: ${backupFile}`,
      );
    }

    await unlink(backupFile);
  }

  console.log(`Backup archived: ${archiveFile}`);
}

// ============================================
// Save evaluations safely
// ============================================

async function saveEvaluations(rows) {
  if (!rows.length) {
    console.log("No evaluations to save.");
    return 0;
  }

  const scanId = validateEvaluations(rows);

  const backupDir = path.resolve(CONFIG.BACKUP_DIR);

  const backupFile = path.join(backupDir, `scan-${scanId}.json`);

  // Step 1: Save local backup first
  await mkdir(backupDir, { recursive: true });

  await writeFile(backupFile, JSON.stringify(rows, null, 2), "utf8");

  console.log(`Local backup created: ${backupFile}`);
  console.log(`Backup rows: ${rows.length}`);

  // Step 2: Check existing database records
  const existingPairs = await fetchSavedPairAddresses(scanId);

  const remaining = rows.filter((row) => !existingPairs.has(row.pair_address));

  console.log(`Already saved: ${existingPairs.size}`);
  console.log(`Remaining to save: ${remaining.length}`);

  // Step 3: Insert only missing records
  for (
    let start = 0;
    start < remaining.length;
    start += CONFIG.INSERT_BATCH_SIZE
  ) {
    const batch = remaining.slice(start, start + CONFIG.INSERT_BATCH_SIZE);

    const { error } = await supabase.from("signal_evaluations").upsert(batch, {
      onConflict: "scan_id,pair_address",
      ignoreDuplicates: true,
    });

    if (error) {
      throw new Error(
        `Save failed. Backup preserved: ${backupFile}. ${error.message}`,
      );
    }
  }

  // Step 4: Verify all database records
  const verifiedPairs = await fetchSavedPairAddresses(scanId);

  const missing = rows.filter((row) => !verifiedPairs.has(row.pair_address));

  if (missing.length > 0 || verifiedPairs.size !== rows.length) {
    throw new Error(
      `Verification incomplete: ${verifiedPairs.size}/${rows.length}. Backup preserved: ${backupFile}`,
    );
  }

  console.log(
    `Verified database records: ${verifiedPairs.size}/${rows.length}`,
  );

  console.log("All evaluations safely saved.");

  // Step 5: Archive only after successful verification
  await archiveBackup(backupFile);

  return verifiedPairs.size;
}

// ============================================
// Recover pending evaluations
// ============================================

async function recoverPendingEvaluations() {
  const backupDir = path.resolve(CONFIG.BACKUP_DIR);

  await mkdir(backupDir, { recursive: true });

  const files = await readdir(backupDir);

  const pendingFiles = files.filter(
    (file) => file.startsWith("scan-") && file.endsWith(".json"),
  );

  if (pendingFiles.length === 0) {
    console.log("No pending evaluation backups found.");
    return;
  }

  console.log(`Pending backup files found: ${pendingFiles.length}`);

  for (const file of pendingFiles) {
    const backupFile = path.join(backupDir, file);

    console.log(`\nRecovering: ${file}`);

    const content = await readFile(backupFile, "utf8");

    let rows;

    try {
      rows = JSON.parse(content);
    } catch {
      throw new Error(`Invalid JSON backup file: ${file}`);
    }

    if (!Array.isArray(rows) || rows.length === 0) {
      throw new Error(`Invalid or empty backup file: ${file}`);
    }

    const scanId = validateEvaluations(rows);

    const expectedFilename = `scan-${scanId}.json`;

    if (file !== expectedFilename) {
      throw new Error(`Backup filename does not match scan_id: ${file}`);
    }

    const saved = await saveEvaluations(rows);

    console.log(`Recovery verified: ${saved}/${rows.length}`);

    console.log(`Recovery completed for scan: ${scanId}`);
  }
}

// ============================================
// Main
// ============================================

async function main() {
  console.log("================================");
  console.log("Crypto Pump Scanner - Signal Engine");
  console.log("================================\n");

  // Step 1: Recover pending backups
  console.log("Checking pending backups...");

  await recoverPendingEvaluations();

  // Step 2: Start a new scan
  console.log("\nStarting a new scan...");

  const scanId = randomUUID();
  const evaluatedAt = new Date();
  const now = evaluatedAt.getTime();

  console.log("Fetching recent snapshots...");

  const snapshots = await fetchRecentSnapshots();

  console.log(`Snapshots fetched: ${snapshots.length}`);

  // Step 3: Group snapshots
  const grouped = groupSnapshotsByPair(snapshots);

  console.log(`Unique pairs: ${grouped.size}`);

  // Step 4: Evaluate pairs
  const evaluations = [];
  const rejectionReasons = {};

  for (const pairSnapshots of grouped.values()) {
    const evaluation = evaluatePair(pairSnapshots, now);

    if (!evaluation.eligible) {
      rejectionReasons[evaluation.reason] =
        (rejectionReasons[evaluation.reason] || 0) + 1;

      continue;
    }

    evaluations.push({
      scan_id: scanId,
      evaluated_at: evaluatedAt.toISOString(),
      ...evaluation.result,
    });
  }

  const rejectedPairs = Object.values(rejectionReasons).reduce(
    (sum, count) => sum + count,
    0,
  );

  console.log("\nRejection breakdown:");

  for (const [reason, count] of Object.entries(rejectionReasons)) {
    console.log(`${reason}: ${count}`);
  }

  // Step 5: Signal summary
  const signals = evaluations.filter((item) => item.is_signal);

  console.log("\nEvaluation summary:");
  console.log(`Evaluated pairs: ${evaluations.length}`);
  console.log(`Rejected pairs: ${rejectedPairs}`);
  console.log(`Signals detected: ${signals.length}`);

  if (signals.length > 0) {
    console.log("\nDetected signals:");

    for (const signal of signals) {
      console.log("--------------------------------");

      console.log(`Pair: ${signal.pair_address}`);
      console.log(`Score: ${signal.score}/100`);

      console.log(`Price change: ${signal.price_change_pct.toFixed(2)}%`);

      console.log(`Volume surge: ${signal.volume_surge_ratio.toFixed(2)}x`);

      console.log(`Buy pressure: ${signal.buy_pressure_pct.toFixed(1)}%`);

      console.log(`Liquidity: $${signal.liquidity_usd.toFixed(2)}`);

      console.log("Reasons:");

      for (const reason of signal.reasons) {
        console.log(`+${reason.points}: ${reason.reason}`);
      }
    }
  }

  // Step 6: Save evaluations
  console.log("\nSaving evaluations...");

  const saved = await saveEvaluations(evaluations);

  // Step 7: Completion summary
  console.log("\n================================");
  console.log("Signal Engine completed");
  console.log("================================");

  console.log(`Scan ID: ${scanId}`);
  console.log(`Evaluations saved: ${saved}`);
  console.log(`Signals detected: ${signals.length}`);
}

main().catch((error) => {
  console.error("\nSignal Engine failed:", error.message);

  process.exitCode = 1;
});
