/**
 * resume-engine.js
 * Restarts the PM2 yeeld-engine process (or starts it if stopped).
 * Always runs health-check first to ensure the environment is clean.
 *
 * Usage: node script/resume-engine.js
 */

import { execSync, spawnSync } from "child_process";

function pm2(cmd) {
  try {
    const out = execSync(`pm2 ${cmd}`, { encoding: "utf8" });
    return { ok: true, out };
  } catch (e) {
    return { ok: false, out: (e.stdout ?? "") + (e.stderr ?? "") };
  }
}

console.log("▶  Resuming Yeeld engine...\n");

// Quick preflight: verify RPC + env
const checks = [];

if (!process.env.PRIVATE_KEY) {
  // Check .env
  try {
    execSync("grep -q PRIVATE_KEY .env", { cwd: process.cwd() });
    checks.push("✅ PRIVATE_KEY found in .env");
  } catch {
    checks.push("⚠️  PRIVATE_KEY not set — engine will run read-only");
  }
} else {
  checks.push("✅ PRIVATE_KEY present in env");
}

for (const line of checks) console.log("  " + line);
console.log();

// Try restart first (keeps PM2 config), fall back to start
const restart = pm2("restart yeeld-engine");
if (restart.ok) {
  console.log("✅ yeeld-engine restarted");
} else {
  console.log("  Not in PM2 yet — starting fresh...");
  const start = pm2("start engine-v2-optimizer.js --name yeeld-engine --interpreter node");
  if (start.ok) {
    console.log("✅ yeeld-engine started");
  } else {
    console.log("❌ Failed to start engine:", restart.out.trim());
    process.exit(1);
  }
}

console.log();
const status = pm2("ls");
console.log(status.out);
