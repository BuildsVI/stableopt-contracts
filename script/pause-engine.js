/**
 * pause-engine.js
 * Stops the PM2 yeeld-engine process. Safe to run at any time — the engine
 * is stateless between cycles (no in-flight txs are interrupted since each
 * tx.wait() completes before the next action).
 *
 * Usage: node script/pause-engine.js
 */

import { execSync } from "child_process";

function pm2(cmd) {
  try {
    const out = execSync(`pm2 ${cmd}`, { encoding: "utf8" });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: e.stdout + e.stderr };
  }
}

console.log("⏸  Pausing Yeeld engine...\n");

const { ok, out } = pm2("stop yeeld-engine");

if (ok || out.includes("process name: yeeld-engine")) {
  console.log("✅ yeeld-engine stopped");
  console.log("   To resume:  node script/resume-engine.js");
  console.log("   To check:   pm2 ls");
} else {
  // Not running under PM2 — check if it's running at all
  console.log("ℹ️  yeeld-engine not found in PM2 (may already be stopped or running standalone)");
  console.log("   PM2 output:", out.trim());
}

console.log();
const status = pm2("ls");
console.log(status.out);
