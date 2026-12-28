/**
 * script/migrate-ownership.js
 *
 * Migrates ownership of all 12 Yeeld contracts to a new deployer wallet.
 * OLD_DEPLOYER signs all transactions and pays gas.
 *
 * All contracts use single-step Ownable: transferOwnership() takes effect immediately.
 * No accept step required.
 *
 * Usage:
 *   node script/migrate-ownership.js --dry-run       # Preview owners, balances, gas estimates
 *   node script/migrate-ownership.js                 # Full migration: Base → Arbitrum → Ethereum
 *   node script/migrate-ownership.js --eth-only      # Only Ethereum (run after Base/Arb done)
 *   node script/migrate-ownership.js --base-arb-only # Skip Ethereum (defer if gas high)
 *
 * PRIVATE_KEY in .env must be the OLD_DEPLOYER key.
 */

import { ethers }    from "ethers";
import dotenv        from "dotenv";
import { writeFileSync, existsSync, mkdirSync } from "fs";
dotenv.config();

// ── Config ─────────────────────────────────────────────────────────────────

const DRY_RUN      = process.argv.includes("--dry-run");
const ETH_ONLY     = process.argv.includes("--eth-only");
const BASE_ARB_ONLY = process.argv.includes("--base-arb-only");

const OLD_DEPLOYER = "0x0000000000000000000000000000000000000000";
const NEW_DEPLOYER = "0x0000000000000000000000000000000000000000";

const ETH_GAS_LIMIT_GWEI = 100;   // pause Ethereum processing above this
const GAS_WAIT_MS        = 15 * 60 * 1000; // 15 min

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

// Contracts ordered: LockedSleeveManager is intentionally LAST on Ethereum
// (vaults reference its address; if LSM migration fails, vaults still work)
const CHAINS = {
  base: {
    name:    "Base",
    chainId: 8453,
    gasLimitGwei: null,
    contracts: [
      { name: "Base Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Base Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Base Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  arbitrum: {
    name:    "Arbitrum",
    chainId: 42161,
    gasLimitGwei: null,
    contracts: [
      { name: "Arb Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Arb Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Arb Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  ethereum: {
    name:    "Ethereum",
    chainId: 1,
    gasLimitGwei: ETH_GAS_LIMIT_GWEI,
    contracts: [
      { name: "ETH Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "ETH Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "ETH Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
      { name: "mStable Adapter",        addr: "0x0000000000000000000000000000000000000000" },
      { name: "Sky (sUSDS) Adapter",    addr: "0x0000000000000000000000000000000000000000" },
      { name: "LockedSleeveManager",    addr: "0x0000000000000000000000000000000000000000" }, // MUST BE LAST
    ],
  },
};

const OWNER_ABI = [
  "function owner() view returns (address)",
  "function transferOwnership(address newOwner) external",
  "function pendingOwner() view returns (address)",
  "function acceptOwnership() external",
];

// ── Helpers ─────────────────────────────────────────────────────────────────

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function banner(text) {
  const line = "═".repeat(62);
  console.log(`\n╔${line}╗`);
  console.log(`║  ${text.padEnd(60)}║`);
  console.log(`╚${line}╝`);
}

function fmt(addr) { return `${addr.slice(0,10)}...${addr.slice(-6)}`; }

async function getGasGwei(provider) {
  const fd = await provider.getFeeData();
  return { gasPrice: fd.gasPrice, gweiStr: Number(ethers.formatUnits(fd.gasPrice, "gwei")).toFixed(2) };
}

// Check if contract has pendingOwner (Ownable2Step).
// Our contracts are single-step but we probe defensively.
async function probeOwnable2Step(contract) {
  try {
    await contract.pendingOwner.staticCall();
    return true;
  } catch {
    return false;
  }
}

// Wait until gas drops below maxGwei (up to 2 retries, 15 min apart).
// Returns { ok, gweiNow }.
async function waitForGas(provider, maxGwei) {
  for (let i = 0; i < 2; i++) {
    const { gweiStr, gasPrice } = await getGasGwei(provider);
    const gwei = parseFloat(gweiStr);
    if (gwei <= maxGwei) return { ok: true, gasPrice, gwei };
    console.log(`  ⚠️  Gas = ${gweiStr} gwei (limit: ${maxGwei}). Waiting 15 min...`);
    if (DRY_RUN) {
      console.log("  [DRY RUN] Skipping actual wait.");
      break;
    }
    await sleep(GAS_WAIT_MS);
  }
  const { gasPrice, gweiStr, gwei } = { ...await getGasGwei(provider), gwei: null };
  const finalGwei = parseFloat((await getGasGwei(provider)).gweiStr);
  const finalFd   = await getGasGwei(provider);
  return { ok: finalGwei <= maxGwei, gasPrice: finalFd.gasPrice, gwei: finalGwei };
}

// Send transferOwnership with retry on nonce errors.
// Returns { txHash, gasUsed, costWei }.
async function sendOwnershipTransfer(nonceMgr, contract, provider, maxRetries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const { gasPrice } = await getGasGwei(provider);
      const bumped = (gasPrice * 12n) / 10n; // 1.2x bump

      // Static-call gate: skip if guaranteed revert
      await contract.transferOwnership.staticCall(NEW_DEPLOYER);

      const tx = await contract.transferOwnership(NEW_DEPLOYER, {
        gasLimit: 100_000,
        gasPrice: bumped,
      });
      console.log(`    → TX sent: ${tx.hash}`);
      const receipt = await tx.wait(1);
      const costWei = receipt.gasUsed * bumped;
      return { txHash: tx.hash, gasUsed: receipt.gasUsed, costWei };
    } catch (err) {
      lastErr = err;
      const msg = err.message ?? "";
      const isNonce = msg.includes("nonce") || msg.includes("NONCE") || err.code === "NONCE_EXPIRED";
      if (isNonce && typeof nonceMgr.reset === "function") {
        console.log(`    ↻ Nonce error, resetting (attempt ${attempt + 1})...`);
        await nonceMgr.reset();
        await sleep(2000 * (attempt + 1));
        continue;
      }
      if (attempt < maxRetries - 1) {
        console.log(`    ↻ Error: ${msg.slice(0, 80)}. Retrying (${attempt + 1}/${maxRetries})...`);
        await sleep(3000 * (attempt + 1));
        continue;
      }
    }
  }
  throw lastErr;
}

// ── Chain processor ──────────────────────────────────────────────────────────

async function processChain(key, chainCfg, baseWallet, report) {
  const { name, gasLimitGwei, contracts } = chainCfg;

  banner(`${name}  (${contracts.length} contracts)`);

  const provider = new ethers.JsonRpcProvider(RPCS[key], null, { batchMaxCount: 1 });
  const chainReport = { name, status: "PENDING", contracts: [], totalCostEth: "0" };
  report.chains[key] = chainReport;

  // Gas gate (Ethereum only)
  if (gasLimitGwei) {
    const gasOk = await waitForGas(provider, gasLimitGwei);
    if (!gasOk.ok) {
      console.log(`  ❌ Gas still ${gasOk.gwei?.toFixed(1)} gwei after retries. Skipping ${name}.`);
      console.log(`  Re-run with --eth-only once gas drops below ${gasLimitGwei} gwei.`);
      chainReport.status = "SKIPPED_HIGH_GAS";
      chainReport.gasGwei = gasOk.gwei;
      return;
    }
    console.log(`  ✓ Gas OK: ${gasOk.gwei?.toFixed(1)} gwei`);
  }

  // Balance check
  const balance  = await provider.getBalance(OLD_DEPLOYER);
  const balEth   = Number(ethers.formatEther(balance));
  const { gasPrice, gweiStr } = await getGasGwei(provider);
  const estCostWei = gasPrice * 100_000n * BigInt(contracts.length); // 100k gas/tx estimate
  const estCostEth = Number(ethers.formatEther(estCostWei));

  console.log(`  OLD_DEPLOYER balance : ${balEth.toFixed(6)} ETH`);
  console.log(`  Gas price            : ${gweiStr} gwei`);
  console.log(`  Estimated total cost : ~${estCostEth.toFixed(6)} ETH`);

  if (balance < estCostWei) {
    console.log(`  ❌ Insufficient ETH! Need ~${estCostEth.toFixed(6)}, have ${balEth.toFixed(6)}.`);
    chainReport.status  = "INSUFFICIENT_BALANCE";
    chainReport.balance = balEth.toFixed(6);
    report.hasErrors = true;
    return;
  }

  // Per-contract loop
  let totalCostWei = 0n;
  const nonceMgr  = DRY_RUN ? null : new ethers.NonceManager(baseWallet.connect(provider));

  for (const c of contracts) {
    console.log(`\n  ─── ${c.name} (${c.addr})`);
    const roContract = new ethers.Contract(c.addr, OWNER_ABI, provider);

    // Read current owner
    let currentOwner;
    try {
      currentOwner = await roContract.owner();
    } catch (err) {
      console.log(`  ⚠️  owner() call failed: ${err.message.slice(0, 80)}. Skipping.`);
      chainReport.contracts.push({ ...c, status: "ERROR_READ_OWNER", error: err.message });
      report.hasErrors = true;
      continue;
    }

    // Already migrated?
    if (currentOwner.toLowerCase() === NEW_DEPLOYER.toLowerCase()) {
      console.log(`  ✓ Already owned by NEW_DEPLOYER. Skipping.`);
      chainReport.contracts.push({ ...c, status: "ALREADY_DONE", owner: currentOwner });
      continue;
    }

    // Unexpected owner?
    if (currentOwner.toLowerCase() !== OLD_DEPLOYER.toLowerCase()) {
      console.log(`  ⚠️  Unexpected owner: ${currentOwner}. Skipping (manual review required).`);
      chainReport.contracts.push({ ...c, status: "UNEXPECTED_OWNER", owner: currentOwner });
      report.hasErrors = true;
      continue;
    }

    const twoStep = await probeOwnable2Step(roContract);
    console.log(`  Current owner: ${fmt(currentOwner)}  |  type: ${twoStep ? "Ownable2Step" : "Ownable"}`);

    if (DRY_RUN) {
      const estGas  = await roContract.transferOwnership.estimateGas(NEW_DEPLOYER, { from: OLD_DEPLOYER }).catch(() => 80_000n);
      const estCost = Number(ethers.formatEther(estGas * gasPrice));
      console.log(`  [DRY RUN] Would call transferOwnership(NEW). Est gas: ${estGas} (~$${estCost.toFixed(4)} ETH)`);
      chainReport.contracts.push({ ...c, status: "DRY_RUN_PENDING", currentOwner, twoStep, estGas: estGas.toString() });
      continue;
    }

    // Execute
    const txContract = new ethers.Contract(c.addr, OWNER_ABI, nonceMgr);
    let txResult;
    try {
      txResult = await sendOwnershipTransfer(nonceMgr, txContract, provider);
    } catch (err) {
      console.log(`  ❌ TX FAILED: ${err.message.slice(0, 120)}`);
      chainReport.contracts.push({ ...c, status: "TX_FAILED", currentOwner, error: err.message });
      report.hasErrors = true;
      continue;
    }

    // Verify
    let verifiedOwner, verifiedPending;
    try {
      verifiedOwner   = await roContract.owner();
      verifiedPending = twoStep ? await roContract.pendingOwner().catch(() => null) : null;
    } catch {
      verifiedOwner = null;
    }

    const confirmed = twoStep
      ? verifiedPending?.toLowerCase() === NEW_DEPLOYER.toLowerCase()
      : verifiedOwner?.toLowerCase()   === NEW_DEPLOYER.toLowerCase();

    totalCostWei += txResult.costWei;
    const costEth = Number(ethers.formatEther(txResult.costWei));

    console.log(`  ${confirmed ? "✅" : "❓ UNVERIFIED"} TX: ${txResult.txHash}`);
    console.log(`     Gas used: ${txResult.gasUsed}  Cost: ${costEth.toFixed(6)} ETH`);
    if (twoStep) console.log(`     ⚠️  Ownable2Step: NEW_DEPLOYER must call acceptOwnership()`);

    chainReport.contracts.push({
      ...c,
      status:        confirmed ? (twoStep ? "PENDING_ACCEPT" : "DONE") : "UNVERIFIED",
      txHash:        txResult.txHash,
      gasUsed:       txResult.gasUsed.toString(),
      costEth:       costEth.toFixed(6),
      twoStep,
      ownerAfter:    verifiedOwner,
      pendingAfter:  verifiedPending,
    });

    if (!confirmed) report.hasErrors = true;
  }

  chainReport.totalCostEth = Number(ethers.formatEther(totalCostWei)).toFixed(6);
  chainReport.status = DRY_RUN ? "DRY_RUN" : "COMPLETE";

  console.log(`\n  ─── ${name} done. Total gas cost: ${chainReport.totalCostEth} ETH`);
}

// ── Markdown report ──────────────────────────────────────────────────────────

function buildMarkdown(report) {
  const lines = [];
  lines.push("# Ownership Migration Report");
  lines.push(`\n**Date**: ${report.timestamp}`);
  lines.push(`**Mode**: ${report.dryRun ? "DRY RUN (no txs sent)" : "LIVE"}`);
  lines.push(`**Old deployer**: \`${report.oldDeployer}\``);
  lines.push(`**New deployer**: \`${report.newDeployer}\``);

  lines.push("\n## Summary\n");
  let total = 0, done = 0, skipped = 0, failed = 0;
  for (const [, ch] of Object.entries(report.chains)) {
    for (const c of ch.contracts) {
      total++;
      if (c.status === "DONE" || c.status === "ALREADY_DONE") done++;
      else if (c.status?.startsWith("SKIPPED") || c.status === "DRY_RUN_PENDING") skipped++;
      else if (c.status === "TX_FAILED" || c.status === "ERROR_READ_OWNER") failed++;
    }
  }
  lines.push(`| Metric | Value |`);
  lines.push(`|--------|-------|`);
  lines.push(`| Total contracts | ${total} |`);
  lines.push(`| Migrated ✅ | ${done} |`);
  lines.push(`| Pending/Skipped | ${skipped} |`);
  lines.push(`| Failed ❌ | ${failed} |`);
  lines.push(`| Errors found | ${report.hasErrors ? "YES — review below" : "None"} |`);

  for (const [key, ch] of Object.entries(report.chains)) {
    lines.push(`\n## ${ch.name}\n`);
    lines.push(`**Status**: ${ch.status}`);
    if (ch.totalCostEth && ch.totalCostEth !== "0") {
      lines.push(`**Gas cost**: ${ch.totalCostEth} ETH`);
    }
    if (ch.status === "SKIPPED_HIGH_GAS") {
      lines.push(`**Gas at skip time**: ${ch.gasGwei?.toFixed(1)} gwei (limit: ${ETH_GAS_LIMIT_GWEI})`);
      lines.push(`\n> Re-run with \`--eth-only\` once gas drops.\n`);
    }
    if (ch.contracts.length === 0) continue;

    lines.push("\n| Contract | Address | Status | TX Hash |");
    lines.push("|----------|---------|--------|---------|");
    for (const c of ch.contracts) {
      const txLink = c.txHash ? `[\`${c.txHash.slice(0, 12)}...\`](${explorerUrl(key, c.txHash)})` : "—";
      const statusIcon = { DONE: "✅", ALREADY_DONE: "✓", TX_FAILED: "❌", UNVERIFIED: "❓",
        PENDING_ACCEPT: "⏳", DRY_RUN_PENDING: "🔍", UNEXPECTED_OWNER: "⚠️",
        ERROR_READ_OWNER: "💥", INSUFFICIENT_BALANCE: "💸" }[c.status] ?? c.status;
      lines.push(`| ${c.name} | \`${c.addr.slice(0,10)}...\` | ${statusIcon} ${c.status} | ${txLink} |`);
    }
  }

  lines.push("\n## Next Steps\n");
  const needsAccept = Object.values(report.chains)
    .flatMap(ch => ch.contracts)
    .filter(c => c.status === "PENDING_ACCEPT");

  if (needsAccept.length > 0) {
    lines.push("### Ownable2Step — Accept Ownership Required\n");
    lines.push("Add `TEMP_NEW_PRIVATE_KEY=<new key>` to `.env`, then run:");
    lines.push("```\nnode script/accept-ownership.js\n```");
    lines.push("\nContracts pending accept:");
    for (const c of needsAccept) lines.push(`- ${c.name}: \`${c.addr}\``);
  } else {
    lines.push("- All contracts use single-step Ownable. No `acceptOwnership()` call needed.");
  }

  lines.push("\n### Update .env (manual)");
  lines.push("```");
  lines.push(`PRIVATE_KEY=<new private key>          # Replace with NEW_DEPLOYER key`);
  lines.push(`OLD_DEPLOYER_ADDRESS=${report.oldDeployer}  # Historical reference`);
  lines.push(`DEPLOYER_ADDRESS=${report.newDeployer}`);
  lines.push("```");

  lines.push("\n### Restart Engine");
  lines.push("```bash");
  lines.push("pm2 restart yeeld-engine yeeld-bot --update-env");
  lines.push("pm2 logs yeeld-engine --lines 50");
  lines.push("```");
  lines.push("\nVerify the first log line shows: `Engine wallet: 0x3269F722...`");

  return lines.join("\n");
}

function explorerUrl(chain, txHash) {
  const explorers = {
    base:     "https://basescan.org/tx/",
    ethereum: "https://etherscan.io/tx/",
    arbitrum: "https://arbiscan.io/tx/",
  };
  return (explorers[chain] ?? "https://etherscan.io/tx/") + txHash;
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  banner("Yeeld — Ownership Migration");
  console.log(`Mode        : ${DRY_RUN ? "DRY RUN" : "LIVE EXECUTION"}`);
  console.log(`Old deployer: ${OLD_DEPLOYER}`);
  console.log(`New deployer: ${NEW_DEPLOYER}`);
  console.log(`Flags       : ${ETH_ONLY ? "--eth-only" : BASE_ARB_ONLY ? "--base-arb-only" : "all chains"}`);

  // Use OLD_DEPLOYER_PRIVATE_KEY if set (preferred when .env already has new key).
  // Falls back to PRIVATE_KEY for backward compatibility.
  const signingKey = process.env.OLD_DEPLOYER_PRIVATE_KEY || process.env.PRIVATE_KEY;

  if (!signingKey && !DRY_RUN) {
    throw new Error(
      "No signing key found. Set OLD_DEPLOYER_PRIVATE_KEY=<old key> in .env.\n" +
      "(Use OLD_DEPLOYER_PRIVATE_KEY so you don't need to overwrite the new PRIVATE_KEY.)"
    );
  }

  let baseWallet = null;
  if (!DRY_RUN) {
    baseWallet = new ethers.Wallet(signingKey);
    if (baseWallet.address.toLowerCase() !== OLD_DEPLOYER.toLowerCase()) {
      throw new Error(
        `Signing key resolves to ${baseWallet.address}, expected OLD_DEPLOYER ${OLD_DEPLOYER}.\n` +
        "Set OLD_DEPLOYER_PRIVATE_KEY to the OLD wallet's private key and retry."
      );
    }
    console.log(`\nSigner verified: ${baseWallet.address} ✅`);
  }

  const report = {
    timestamp:   new Date().toISOString(),
    dryRun:      DRY_RUN,
    oldDeployer: OLD_DEPLOYER,
    newDeployer: NEW_DEPLOYER,
    chains:      {},
    hasErrors:   false,
  };

  // Determine which chains to process
  const chainsToRun = [];
  if (!BASE_ARB_ONLY) {
    if (ETH_ONLY) {
      chainsToRun.push(["ethereum", CHAINS.ethereum]);
    } else {
      chainsToRun.push(
        ["base",     CHAINS.base],
        ["arbitrum", CHAINS.arbitrum],
        ["ethereum", CHAINS.ethereum],
      );
    }
  } else {
    chainsToRun.push(
      ["base",     CHAINS.base],
      ["arbitrum", CHAINS.arbitrum],
    );
  }

  for (const [key, cfg] of chainsToRun) {
    await processChain(key, cfg, baseWallet, report);
  }

  // Write outputs
  if (!existsSync("./deployments")) mkdirSync("./deployments");

  const jsonPath = "./deployments/ownership-migration.json";
  const mdPath   = "./MIGRATION_REPORT.md";

  writeFileSync(jsonPath, JSON.stringify(report, null, 2));
  writeFileSync(mdPath,   buildMarkdown(report));

  banner("Migration Complete");
  console.log(`Report (JSON) : ${jsonPath}`);
  console.log(`Report (MD)   : ${mdPath}`);

  // Final summary
  let totalDone = 0, totalFailed = 0, totalPending = 0;
  for (const ch of Object.values(report.chains)) {
    for (const c of ch.contracts) {
      if (c.status === "DONE" || c.status === "ALREADY_DONE") totalDone++;
      else if (c.status === "TX_FAILED" || c.status === "ERROR_READ_OWNER") totalFailed++;
      else totalPending++;
    }
  }

  console.log(`\nResults:`);
  console.log(`  ✅ Migrated   : ${totalDone}`);
  console.log(`  ⏳ Pending    : ${totalPending}`);
  console.log(`  ❌ Failed     : ${totalFailed}`);

  if (totalFailed > 0) {
    console.log("\n⚠️  Some transactions failed. Review MIGRATION_REPORT.md for details.");
    process.exit(1);
  }

  if (!DRY_RUN && totalDone > 0) {
    console.log("\n─── Next steps ─────────────────────────────────────────────────────");
    console.log("1. Edit .env manually:");
    console.log(`   PRIVATE_KEY=<new private key>`);
    console.log(`   DEPLOYER_ADDRESS=${NEW_DEPLOYER}`);
    console.log(`   OLD_DEPLOYER_ADDRESS=${OLD_DEPLOYER}`);
    console.log("2. Restart engine:");
    console.log("   pm2 restart yeeld-engine yeeld-bot --update-env");
    console.log("   pm2 logs yeeld-engine --lines 50");
    console.log("3. Verify first log shows: Engine wallet: 0x3269F722...");
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error("\n💥 Fatal error:", err.message);
  process.exit(1);
});
