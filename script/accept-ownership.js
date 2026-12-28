/**
 * script/accept-ownership.js
 *
 * Accepts pending ownership transfers for contracts that use Ownable2Step.
 * Only needed if migrate-ownership.js reports any contract as "PENDING_ACCEPT".
 *
 * NOTE: All current Yeeld contracts use single-step Ownable, so this script
 * should find nothing to accept after a clean migration. It is provided as a
 * safety net for any future Ownable2Step contract that may be added.
 *
 * Usage:
 *   1. Add TEMP_NEW_PRIVATE_KEY=<new deployer key> to .env (do NOT replace PRIVATE_KEY yet)
 *   2. node script/accept-ownership.js --dry-run    # Preview pending accepts
 *   3. node script/accept-ownership.js              # Execute acceptOwnership() calls
 *
 * TEMP_NEW_PRIVATE_KEY is used so the engine (which reads PRIVATE_KEY) keeps
 * running on the old wallet while we complete the accept step.
 */

import { ethers } from "ethers";
import dotenv     from "dotenv";
dotenv.config();

const DRY_RUN     = process.argv.includes("--dry-run");
const NEW_DEPLOYER = "0x0000000000000000000000000000000000000000";

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

// Same contract list as migrate-ownership.js
const CHAINS = {
  base: {
    name: "Base",
    contracts: [
      { name: "Base Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Base Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Base Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  arbitrum: {
    name: "Arbitrum",
    contracts: [
      { name: "Arb Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "Arb Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "Arb Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
  ethereum: {
    name: "Ethereum",
    contracts: [
      { name: "ETH Conservative Vault", addr: "0x0000000000000000000000000000000000000000" },
      { name: "ETH Balanced Vault",     addr: "0x0000000000000000000000000000000000000000" },
      { name: "ETH Aggressive Vault",   addr: "0x0000000000000000000000000000000000000000" },
      { name: "mStable Adapter",        addr: "0x0000000000000000000000000000000000000000" },
      { name: "Sky (sUSDS) Adapter",    addr: "0x0000000000000000000000000000000000000000" },
      { name: "LockedSleeveManager",    addr: "0x0000000000000000000000000000000000000000" },
    ],
  },
};

const ABI = [
  "function owner() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function acceptOwnership() external",
];

async function main() {
  console.log("╔══════════════════════════════════════════════════╗");
  console.log("║  accept-ownership.js — Ownable2Step accept step  ║");
  console.log("╚══════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"}`);
  console.log(`New deployer: ${NEW_DEPLOYER}\n`);

  const privKey = process.env.TEMP_NEW_PRIVATE_KEY || process.env.PRIVATE_KEY;
  if (!privKey && !DRY_RUN) throw new Error("Set TEMP_NEW_PRIVATE_KEY in .env to the NEW_DEPLOYER private key.");

  let wallet = null;
  if (!DRY_RUN) {
    wallet = new ethers.Wallet(privKey);
    if (wallet.address.toLowerCase() !== NEW_DEPLOYER.toLowerCase()) {
      throw new Error(
        `TEMP_NEW_PRIVATE_KEY resolves to ${wallet.address}, expected ${NEW_DEPLOYER}. Aborting.`
      );
    }
    console.log(`Signer verified: ${wallet.address} ✅\n`);
  }

  let pendingFound = 0;
  let accepted = 0;

  for (const [key, chain] of Object.entries(CHAINS)) {
    const provider = new ethers.JsonRpcProvider(RPCS[key], null, { batchMaxCount: 1 });
    const signer   = wallet ? wallet.connect(provider) : null;

    console.log(`─── ${chain.name} ────────────────────────────────────────`);

    for (const c of chain.contracts) {
      const contract = new ethers.Contract(c.addr, ABI, provider);

      // Check pendingOwner — if call fails, this isn't Ownable2Step
      let pendingOwner;
      try {
        pendingOwner = await contract.pendingOwner();
      } catch {
        // Not Ownable2Step; skip silently
        continue;
      }

      if (pendingOwner.toLowerCase() !== NEW_DEPLOYER.toLowerCase()) {
        const currentOwner = await contract.owner().catch(() => "?");
        if (currentOwner.toLowerCase() === NEW_DEPLOYER.toLowerCase()) {
          console.log(`  ✓ ${c.name}: already owned by NEW_DEPLOYER`);
        }
        // else: no pending ownership for this contract, skip
        continue;
      }

      pendingFound++;
      console.log(`  ⏳ ${c.name} (${c.addr}): pendingOwner = NEW_DEPLOYER`);

      if (DRY_RUN) {
        console.log(`  [DRY RUN] Would call acceptOwnership()`);
        continue;
      }

      try {
        const fd = await provider.getFeeData();
        const tx = await new ethers.Contract(c.addr, ABI, signer).acceptOwnership({
          gasLimit: 80_000,
          gasPrice: (fd.gasPrice * 12n) / 10n,
        });
        console.log(`    TX: ${tx.hash}`);
        await tx.wait(1);

        const newOwner = await contract.owner();
        if (newOwner.toLowerCase() === NEW_DEPLOYER.toLowerCase()) {
          console.log(`    ✅ Ownership accepted. owner() confirmed.`);
          accepted++;
        } else {
          console.log(`    ❓ TX confirmed but owner() = ${newOwner}. Manual check required.`);
        }
      } catch (err) {
        console.log(`    ❌ acceptOwnership() failed: ${err.message.slice(0, 100)}`);
      }
    }
  }

  console.log("\n──────────────────────────────────────────────────────");
  if (pendingFound === 0) {
    console.log("✅ No Ownable2Step pending accepts found.");
    console.log("   All contracts use single-step Ownable — migration is complete.");
  } else {
    console.log(`Pending found: ${pendingFound}`);
    console.log(`Accepted:      ${accepted}`);
    if (accepted < pendingFound) {
      console.log("⚠️  Some accepts failed or were dry-run. Re-run to complete.");
    }
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error("💥 Fatal error:", err.message);
  process.exit(1);
});
