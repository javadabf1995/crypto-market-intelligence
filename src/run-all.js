import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * اجرای همه مراحل جمع‌آوری به‌ترتیب.
 *
 * شکست یک مرحله مانع اجرای مراحل بعدی نمی‌شود.
 * در پایان گزارش یکپارچه وضعیت هر مرحله چاپ می‌شود.
 *
 * وضعیت‌ها:
 * SUCCESS      کد خروج 0
 * FAILED       کد خروج غیرصفر (شامل اجرای ناقص با خطای بخشی از کار)
 * TIMED_OUT    مرحله از حداکثر زمان مجاز بیشتر طول کشید و متوقف شد
 * KILLED       مرحله با سیگنال خارجی پایان یافت
 * SPAWN_ERROR  اجرای فرایند ممکن نشد
 */

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

// حداکثر زمان مجاز هر مرحله
const STAGE_TIMEOUT = 60 * 60 * 1000;

const STAGES = [
  { name: "tokens", script: "collector.js" },
  { name: "pairs", script: "pairs-collector.js" },
  { name: "snapshots", script: "snapshots-collector.js" },
];

/**
 * اجرای یک مرحله. این تابع هرگز reject نمی‌شود.
 */
function runStage(stage) {
  return new Promise((resolve) => {
    const startedAt = new Date();
    const scriptPath = path.join(SRC_DIR, stage.script);

    let settled = false;
    let timedOut = false;
    let timer = null;

    const finish = (status, exitCode, signal, error) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

      resolve({
        name: stage.name,
        script: stage.script,
        status,
        exitCode,
        signal,
        error,
        startedAt: startedAt.toISOString(),
        durationSeconds: (Date.now() - startedAt.getTime()) / 1000,
      });
    };

    let child;

    try {
      child = spawn(process.execPath, [scriptPath], {
        stdio: "inherit",
        env: process.env,
      });
    } catch (error) {
      finish("SPAWN_ERROR", null, null, error.message);
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;

      console.error(
        `\n[run-all] Stage "${stage.name}" exceeded ` +
          `${STAGE_TIMEOUT / 60_000} minutes and will be stopped.`,
      );

      child.kill();
    }, STAGE_TIMEOUT);

    child.on("error", (error) => {
      finish("SPAWN_ERROR", null, null, error.message);
    });

    child.on("close", (code, signal) => {
      if (timedOut) {
        finish("TIMED_OUT", code, signal, null);
      } else if (signal) {
        finish("KILLED", code, signal, null);
      } else if (code === 0) {
        finish("SUCCESS", code, null, null);
      } else {
        finish("FAILED", code, null, null);
      }
    });
  });
}

async function main() {
  const runStartedAt = new Date();

  console.log("================================");
  console.log("Crypto Pump Scanner - Run All");
  console.log("================================");
  console.log(`Started at: ${runStartedAt.toISOString()}`);

  const results = [];

  for (const [index, stage] of STAGES.entries()) {
    console.log(
      `\n>>> Stage ${index + 1}/${STAGES.length}: ${stage.name} ` +
        `(${stage.script})\n`,
    );

    const result = await runStage(stage);

    results.push(result);

    console.log(
      `\n<<< Stage ${stage.name} finished with status ${result.status}` +
        (result.exitCode !== null ? ` (exit code ${result.exitCode})` : "") +
        ` in ${result.durationSeconds.toFixed(1)}s`,
    );
  }

  const failedStages = results.filter((result) => result.status !== "SUCCESS");

  console.log("\n================================");
  console.log("Consolidated execution report");
  console.log("================================");
  console.log(`Started at: ${runStartedAt.toISOString()}`);
  console.log(`Finished at: ${new Date().toISOString()}`);

  console.table(
    results.map((result) => ({
      stage: result.name,
      status: result.status,
      exit_code: result.exitCode ?? "-",
      signal: result.signal ?? "-",
      duration_seconds: Number(result.durationSeconds.toFixed(1)),
      started_at: result.startedAt,
    })),
  );

  for (const result of results) {
    if (result.error) {
      console.error(`Stage ${result.name} error: ${result.error}`);
    }
  }

  if (failedStages.length === 0) {
    console.log("All stages completed successfully.");
  } else {
    console.log(
      `${failedStages.length} of ${results.length} stages did not ` +
        `complete successfully: ` +
        failedStages.map((result) => result.name).join(", "),
    );
    console.log(
      "A FAILED status means the stage exited with a non-zero code. " +
        "It may be a partial failure; see the stage output above.",
    );

    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("\nRun All failed:", error.message);
  process.exitCode = 1;
});
