/**
 * dry-run.js
 * Runs one engine cycle in simulation mode — no transactions sent.
 * Shows target allocations, drift analysis, and what would be rebalanced.
 *
 * Usage: node script/dry-run.js
 */

import { spawnSync } from "child_process";

console.log("╔══════════════════════════════════════════════════════╗");
console.log("║           Yeeld Engine — Dry Run                    ║");
console.log("╚══════════════════════════════════════════════════════╝");
console.log("Spawning engine with --dry-run --once...\n");

const result = spawnSync("node", ["engine-v2-optimizer.js", "--dry-run", "--once"], {
  stdio: "inherit",
  cwd: process.cwd(),
});

if (result.status !== 0) {
  console.error("\n❌ Dry run exited with code", result.status);
  process.exit(result.status ?? 1);
} else {
  console.log("\n✅ Dry run complete — no transactions were sent");
}
