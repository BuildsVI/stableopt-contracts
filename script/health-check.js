/**
 * health-check.js
 * Verifies the health of the Yeeld engine and all 9 vaults.
 *
 * Checks:
 *  1. RPC connectivity on all 3 chains
 *  2. PM2 process status (yeeld-engine, yeeld-bot)
 *  3. Engine wallet nonce sync (pending == latest)
 *  4. All 9 vaults not paused
 *  5. Last cycle < 1 hour ago (reads rebalance-alerts.json timestamp)
 *  6. Last 100 PM2 log lines: no unhandled errors
 *
 * Usage: node script/health-check.js
 * Exit code: 0 = healthy, 1 = issues found
 */

import { ethers }  from "ethers";
import { execSync, spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const VAULTS = {
  base: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  ethereum: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  arbitrum: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
};

const VAULT_ABI = [
  "function paused() view returns (bool)",
  "function totalAssets() view returns (uint256)",
  "function lastRebalanceTime() view returns (uint256)",
];

const issues = [];
const ok = (msg) => console.log(`  ✅ ${msg}`);
const warn = (msg) => { console.log(`  ⚠️  ${msg}`); issues.push(msg); };
const fail = (msg) => { console.log(`  ❌ ${msg}`); issues.push(msg); };

async function main() {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║           Yeeld Health Check                        ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`Time: ${new Date().toISOString()}\n`);

  // ── 1. RPC connectivity ──
  console.log("1. RPC Connectivity");
  const providers = {};
  for (const [chain, rpc] of Object.entries(RPCS)) {
    try {
      const p = new ethers.JsonRpcProvider(rpc, null, { batchMaxCount: 1 });
      const bn = await p.getBlockNumber();
      ok(`${chain.padEnd(10)} block #${bn}`);
      providers[chain] = p;
    } catch (e) {
      fail(`${chain.padEnd(10)} RPC failed: ${e.message.slice(0, 60)}`);
    }
  }

  // ── 2. PM2 process status ──
  console.log("\n2. PM2 Process Status");
  try {
    const pm2Out = execSync("pm2 jlist", { encoding: "utf8" });
    const procs = JSON.parse(pm2Out);
    for (const name of ["yeeld-engine", "yeeld-bot"]) {
      const proc = procs.find(p => p.name === name);
      if (!proc) {
        warn(`${name} not found in PM2`);
      } else if (proc.pm2_env?.status !== "online") {
        fail(`${name} status: ${proc.pm2_env?.status} (expected: online)`);
      } else {
        const restarts = proc.pm2_env?.restart_time ?? 0;
        const uptime   = Math.floor((Date.now() - proc.pm2_env?.pm_uptime) / 60000);
        ok(`${name} online — uptime ${uptime}min, restarts ${restarts}`);
        if (restarts > 5) warn(`${name} has restarted ${restarts} times — investigate logs`);
      }
    }
  } catch {
    warn("PM2 not available or jlist failed — processes may be running standalone");
  }

  // ── 3. Engine wallet nonce sync ──
  console.log("\n3. Engine Wallet Nonce Sync");
  const pk = process.env.PRIVATE_KEY;
  if (!pk) {
    warn("PRIVATE_KEY not set — skipping nonce check");
  } else {
    const wallet = new ethers.Wallet(pk);
    for (const [chain, provider] of Object.entries(providers)) {
      try {
        const [pending, latest] = await Promise.all([
          provider.getTransactionCount(wallet.address, "pending"),
          provider.getTransactionCount(wallet.address, "latest"),
        ]);
        if (pending !== latest) {
          warn(`${chain}: ${pending - latest} pending tx(s) stuck in mempool`);
        } else {
          ok(`${chain}: nonce ${latest} (no stuck txs)`);
        }
      } catch (e) {
        warn(`${chain}: nonce check failed: ${e.message.slice(0, 60)}`);
      }
    }
  }

  // ── 4. Vault health ──
  console.log("\n4. Vault Health (paused / totalAssets)");
  for (const [chain, tiers] of Object.entries(VAULTS)) {
    const provider = providers[chain];
    if (!provider) { warn(`${chain}: skipped (RPC unavailable)`); continue; }

    for (const [tier, addr] of Object.entries(tiers)) {
      try {
        const vault = new ethers.Contract(addr, VAULT_ABI, provider);
        const [paused, total, lastReb] = await Promise.all([
          vault.paused(),
          vault.totalAssets(),
          vault.lastRebalanceTime(),
        ]);
        const totalUsd = (Number(total) / 1e6).toFixed(2);
        const minsAgo  = Math.floor((Date.now() / 1000 - Number(lastReb)) / 60);
        const label    = `${chain}/${tier}`;
        if (paused) {
          fail(`${label}: PAUSED`);
        } else {
          ok(`${label}: active, $${totalUsd}, last rebalance ${minsAgo}min ago`);
        }
      } catch (e) {
        fail(`${chain}/${tier}: read error: ${e.message.slice(0, 60)}`);
      }
    }
  }

  // ── 5. Last cycle age (from rebalance-alerts.json) ──
  console.log("\n5. Last Engine Activity");
  const ALERTS_FILE = "./rebalance-alerts.json";
  if (!existsSync(ALERTS_FILE)) {
    warn("rebalance-alerts.json not found — engine may never have rebalanced (OK if vaults are new/empty)");
  } else {
    try {
      const lines  = readFileSync(ALERTS_FILE, "utf8").trim().split("\n").filter(Boolean);
      const last   = JSON.parse(lines[lines.length - 1]);
      const minsAgo = Math.floor((Date.now() - last.timestamp) / 60000);
      if (minsAgo > 120) {
        warn(`Last rebalance alert was ${minsAgo}min ago — engine may be stuck`);
      } else {
        ok(`Last rebalance: ${minsAgo}min ago (${last.chain}/${last.tier})`);
      }
    } catch {
      warn("Could not parse rebalance-alerts.json");
    }
  }

  // ── 6. PM2 log error scan ──
  console.log("\n6. PM2 Log Scan (last 100 lines of yeeld-engine)");
  try {
    const logs = execSync("pm2 logs yeeld-engine --lines 100 --nostream 2>&1", {
      encoding: "utf8",
      timeout: 5000,
    });
    const lines = logs.split("\n");
    const errorLines = lines.filter(l =>
      /(?:fatal|uncaught|panic|cannot|ECONNRESET|ETIMEDOUT)/i.test(l) &&
      !/simulation revert/i.test(l)  // simulation reverts are expected/handled
    );
    if (errorLines.length > 0) {
      warn(`Found ${errorLines.length} error-like lines in engine logs:`);
      for (const l of errorLines.slice(-5)) console.log(`    ${l.trim()}`);
    } else {
      ok("No unhandled errors in last 100 log lines");
    }
  } catch {
    warn("Could not read PM2 logs (pm2 may not be available)");
  }

  // ── Summary ──
  console.log("\n" + "═".repeat(56));
  if (issues.length === 0) {
    console.log("✅ All checks passed — system is healthy");
    process.exit(0);
  } else {
    console.log(`⚠️  ${issues.length} issue(s) found:`);
    for (const i of issues) console.log(`  • ${i}`);
    process.exit(1);
  }
}

main().catch(e => { console.error("Health check error:", e.message); process.exit(1); });
