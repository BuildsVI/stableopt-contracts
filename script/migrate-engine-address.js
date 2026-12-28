/**
 * script/migrate-engine-address.js
 *
 * Updates the `engine` role on all 9 StableOptVaultV2 vaults to the new deployer wallet.
 * Must be run AFTER ownership migration (new wallet must be owner to call setEngine).
 *
 * Only vaults have a privileged engine address. Adapters (Sky, mStable) and
 * LockedSleeveManager have no engine role — those are owner-only contracts.
 *
 * Usage:
 *   node script/migrate-engine-address.js --dry-run   # Preview current engine addresses
 *   node script/migrate-engine-address.js             # Execute setEngine on all 9 vaults
 *   node script/migrate-engine-address.js --eth-only
 *   node script/migrate-engine-address.js --base-arb-only
 *
 * PRIVATE_KEY in .env must be the NEW_DEPLOYER (current owner).
 */

import { ethers } from "ethers";
import dotenv     from "dotenv";
import { readFileSync, writeFileSync, existsSync } from "fs";
dotenv.config();

const DRY_RUN       = process.argv.includes("--dry-run");
const ETH_ONLY      = process.argv.includes("--eth-only");
const BASE_ARB_ONLY = process.argv.includes("--base-arb-only");

const NEW_DEPLOYER = "0x0000000000000000000000000000000000000000";

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const CHAINS = {
  base: {
    name: "Base",
    vaults: [
      { name: "Conservative", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Balanced",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Aggressive",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  arbitrum: {
    name: "Arbitrum",
    vaults: [
      { name: "Conservative", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Balanced",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Aggressive",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  ethereum: {
    name: "Ethereum",
    vaults: [
      { name: "Conservative", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Balanced",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Aggressive",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
};

const VAULT_ABI = [
  "function engine() view returns (address)",
  "function owner() view returns (address)",
  "function setEngine(address e) external",
];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Build EIP-1559 overrides from feeData (works on Base, Arbitrum, Ethereum).
// Falls back to legacy gasPrice if EIP-1559 fields are unavailable.
async function buildFeeOverrides(provider) {
  const fd = await provider.getFeeData();
  if (fd.maxFeePerGas) {
    // EIP-1559: bump both fields by 1.2x
    return {
      maxFeePerGas:         (fd.maxFeePerGas         * 12n) / 10n,
      maxPriorityFeePerGas: (fd.maxPriorityFeePerGas * 12n) / 10n,
    };
  }
  return { gasPrice: (fd.gasPrice * 12n) / 10n };
}

async function sendWithRetry(signer, contract, provider, maxRetries = 3) {
  let lastErr;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      const feeOverrides = await buildFeeOverrides(provider);
      // Explicit nonce — avoids NonceManager initialisation bugs on fresh accounts
      const nonce = await provider.getTransactionCount(NEW_DEPLOYER, "pending");

      await contract.setEngine.staticCall(NEW_DEPLOYER);

      const tx = await contract.setEngine(NEW_DEPLOYER, {
        gasLimit: 60_000,
        nonce,
        ...feeOverrides,
      });
      const receipt = await tx.wait(1);
      // Compute cost using effective gas price (EIP-1559 actual price may differ from max)
      const effectiveGasPrice = receipt.gasPrice ?? feeOverrides.gasPrice ?? feeOverrides.maxFeePerGas;
      return { txHash: tx.hash, gasUsed: receipt.gasUsed, costWei: receipt.gasUsed * effectiveGasPrice };
    } catch (err) {
      lastErr = err;
      const msg = err.message ?? "";
      if (attempt < maxRetries - 1) {
        console.log(`    ↻ Retry ${attempt + 1}/${maxRetries}: ${msg.slice(0, 80)}`);
        await sleep(3000 * (attempt + 1));
        continue;
      }
    }
  }
  throw lastErr;
}

async function main() {
  const line = "═".repeat(62);
  console.log(`╔${line}╗`);
  console.log(`║  ${"migrate-engine-address.js".padEnd(60)}║`);
  console.log(`╚${line}╝`);
  console.log(`Mode : ${DRY_RUN ? "DRY RUN" : "LIVE"}`);
  console.log(`New engine/deployer: ${NEW_DEPLOYER}\n`);

  if (!process.env.PRIVATE_KEY && !DRY_RUN) {
    throw new Error("PRIVATE_KEY not set in .env (must be the NEW_DEPLOYER key).");
  }

  let wallet = null;
  if (!DRY_RUN) {
    wallet = new ethers.Wallet(process.env.PRIVATE_KEY);
    if (wallet.address.toLowerCase() !== NEW_DEPLOYER.toLowerCase()) {
      throw new Error(
        `PRIVATE_KEY resolves to ${wallet.address}, expected ${NEW_DEPLOYER}.\n` +
        "Ensure PRIVATE_KEY is the new deployer key."
      );
    }
    console.log(`Signer verified: ${wallet.address} ✅\n`);
  }

  // Determine chains to process
  const chainsToRun = ETH_ONLY
    ? [["ethereum", CHAINS.ethereum]]
    : BASE_ARB_ONLY
      ? [["base", CHAINS.base], ["arbitrum", CHAINS.arbitrum]]
      : [["base", CHAINS.base], ["arbitrum", CHAINS.arbitrum], ["ethereum", CHAINS.ethereum]];

  const results = {};
  let grandTotal = 0n;

  for (const [key, chain] of chainsToRun) {
    const provider  = new ethers.JsonRpcProvider(RPCS[key], null, { batchMaxCount: 1 });
    const chainSigner = wallet ? wallet.connect(provider) : null;
    const fd        = await provider.getFeeData();
    const gweiStr   = Number(ethers.formatUnits(fd.gasPrice, "gwei")).toFixed(3);

    console.log(`\n${"─".repeat(64)}`);
    console.log(`  ${chain.name}  (gas: ${gweiStr} gwei)`);
    console.log(`${"─".repeat(64)}`);

    results[key] = { name: chain.name, vaults: [], totalCostEth: "0" };
    let chainCost = 0n;

    for (const v of chain.vaults) {
      const ro = new ethers.Contract(v.addr, VAULT_ABI, provider);

      // Read current state
      const [currentEngine, currentOwner] = await Promise.all([
        ro.engine().catch(() => "ERROR"),
        ro.owner().catch(() => "ERROR"),
      ]);

      const engineOk = currentEngine.toLowerCase() === NEW_DEPLOYER.toLowerCase();
      const isOwner  = currentOwner.toLowerCase() === NEW_DEPLOYER.toLowerCase();

      console.log(`\n  ${chain.name} ${v.name} (${v.addr})`);
      console.log(`    engine : ${currentEngine}`);
      console.log(`    owner  : ${currentOwner}`);

      if (engineOk) {
        console.log(`    ✓ engine already set to NEW_DEPLOYER. Skipping.`);
        results[key].vaults.push({ ...v, status: "ALREADY_DONE", engine: currentEngine });
        continue;
      }

      if (!isOwner) {
        console.log(`    ⚠️  owner is not NEW_DEPLOYER — cannot call setEngine. Skipping.`);
        results[key].vaults.push({ ...v, status: "NOT_OWNER", owner: currentOwner });
        continue;
      }

      if (DRY_RUN) {
        const est = await ro.setEngine.estimateGas(NEW_DEPLOYER, { from: NEW_DEPLOYER }).catch(() => 35_000n);
        const costEth = Number(ethers.formatEther(est * fd.gasPrice)).toFixed(6);
        console.log(`    [DRY RUN] Would call setEngine(NEW). Est gas: ${est} (~${costEth} ETH)`);
        results[key].vaults.push({ ...v, status: "DRY_RUN_PENDING", currentEngine, estGas: est.toString() });
        continue;
      }

      // Execute
      const rwContract = new ethers.Contract(v.addr, VAULT_ABI, chainSigner);
      let txResult;
      try {
        txResult = await sendWithRetry(chainSigner, rwContract, provider);
      } catch (err) {
        console.log(`    ❌ FAILED: ${err.message.slice(0, 100)}`);
        results[key].vaults.push({ ...v, status: "TX_FAILED", error: err.message });
        continue;
      }

      // Verify
      const newEngine = await ro.engine().catch(() => null);
      const confirmed = newEngine?.toLowerCase() === NEW_DEPLOYER.toLowerCase();
      const costEth   = Number(ethers.formatEther(txResult.costWei)).toFixed(6);

      chainCost   += txResult.costWei;
      grandTotal  += txResult.costWei;

      console.log(`    ${confirmed ? "✅" : "❓ UNVERIFIED"} TX: ${txResult.txHash}`);
      console.log(`    gas: ${txResult.gasUsed}  cost: ${costEth} ETH`);
      if (!confirmed) console.log(`    engine() returned: ${newEngine}`);

      results[key].vaults.push({
        ...v,
        status:        confirmed ? "DONE" : "UNVERIFIED",
        txHash:        txResult.txHash,
        gasUsed:       txResult.gasUsed.toString(),
        costEth,
        engineAfter:   newEngine,
      });
    }

    results[key].totalCostEth = Number(ethers.formatEther(chainCost)).toFixed(6);
    console.log(`\n  ${chain.name} done. Cost: ${results[key].totalCostEth} ETH`);
  }

  // Summary
  console.log(`\n${"═".repeat(64)}`);
  let done = 0, failed = 0, skipped = 0;
  for (const ch of Object.values(results)) {
    for (const v of ch.vaults) {
      if (v.status === "DONE" || v.status === "ALREADY_DONE") done++;
      else if (v.status === "TX_FAILED") failed++;
      else skipped++;
    }
  }
  console.log(`  Results: ✅ ${done} done  ❌ ${failed} failed  ⏭ ${skipped} skipped/dry`);
  console.log(`  Total gas: ${Number(ethers.formatEther(grandTotal)).toFixed(6)} ETH`);

  // Append to MIGRATION_REPORT.md
  if (!DRY_RUN && done > 0) {
    appendToReport(results, grandTotal);
    console.log(`\n  Updated MIGRATION_REPORT.md with Phase 2 results.`);
  }

  if (failed > 0) process.exit(1);
}

function appendToReport(results, grandTotal) {
  const mdPath = "./MIGRATION_REPORT.md";
  let existing = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";

  const lines = [
    "\n---\n",
    "## Phase 2 — Engine Address Migration\n",
    `**Date**: ${new Date().toISOString().slice(0, 10)}  `,
    `**New engine**: \`${NEW_DEPLOYER}\`  `,
    `**Total gas**: ~${Number(ethers.formatEther(grandTotal)).toFixed(6)} ETH\n`,
  ];

  for (const [key, ch] of Object.entries(results)) {
    const explorers = { base: "https://basescan.org/tx/", ethereum: "https://etherscan.io/tx/", arbitrum: "https://arbiscan.io/tx/" };
    lines.push(`\n### ${ch.name}\n`);
    lines.push("| Vault | Address | TX Hash | Status |");
    lines.push("|-------|---------|---------|--------|");
    for (const v of ch.vaults) {
      const txLink = v.txHash ? `[\`${v.txHash.slice(0, 12)}...\`](${explorers[key]}${v.txHash})` : "—";
      const icon   = { DONE: "✅", ALREADY_DONE: "✓", TX_FAILED: "❌", UNVERIFIED: "❓" }[v.status] ?? v.status;
      lines.push(`| ${v.name} | \`${v.addr.slice(0, 10)}...\` | ${txLink} | ${icon} |`);
    }
  }

  writeFileSync(mdPath, existing + lines.join("\n"));
}

main().then(() => process.exit(0)).catch(err => {
  console.error("\n💥 Fatal:", err.message);
  process.exit(1);
});
