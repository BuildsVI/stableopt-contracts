import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const VAULT_ADDRESS = "0x0000000000000000000000000000000000000000";
const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function bufferBalance() view returns (uint256)",
  "function getAllocations() view returns (uint256,uint256,uint256,uint256)",
  "function sharePrice() view returns (uint256)",
  "function depositToProtocol(uint8,uint256)",
  "function withdrawFromProtocol(uint8,uint256)",
  "function lastRebalanceTime() view returns (uint256)",
  "function rebalanceCooldown() view returns (uint256)",
  "function maxExposureBps() view returns (uint256)",
  "function liquidityBufferBps() view returns (uint256)",
  "function paused() view returns (bool)"
];

const provider = new ethers.JsonRpcProvider("https://mainnet.base.org");
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
const vault = new ethers.Contract(VAULT_ADDRESS, VAULT_ABI, wallet);

async function checkAndRebalance() {
  try {
    const paused = await vault.paused();
    if (paused) { console.log("[PAUSED] Vault is paused, skipping"); return; }

    const total = Number(await vault.totalAssets());
    if (total === 0) { console.log("[EMPTY] No assets, skipping"); return; }

    const [buffer, aave, moonwell, morpho] = (await vault.getAllocations()).map(Number);
    const bufferPct = (buffer / total) * 100;
    const aavePct = (aave / total) * 100;
    const moonwellPct = (moonwell / total) * 100;

    console.log(`[${new Date().toISOString()}] Total: $${(total/1e6).toFixed(2)} | Buffer: ${bufferPct.toFixed(1)}% | Aave: ${aavePct.toFixed(1)}% | Moon: ${moonwellPct.toFixed(1)}%`);

    // Target: 45% Aave, 30% Moonwell, 25% Buffer (min 5%)
    const targetAave = Math.floor(total * 0.45);
    const targetMoonwell = Math.floor(total * 0.30);
    const minBuffer = Math.floor(total * 0.10); // 10% safety margin

    // Only rebalance if allocations drift >5% from target
    const aaveDrift = Math.abs(aave - targetAave) / total;
    const moonDrift = Math.abs(moonwell - targetMoonwell) / total;

    if (aaveDrift < 0.05 && moonDrift < 0.05) {
      console.log("  Allocations within range, no rebalance needed");
      return;
    }

    // Check cooldown
    const lastTime = Number(await vault.lastRebalanceTime());
    const cooldown = Number(await vault.rebalanceCooldown());
    const now = Math.floor(Date.now() / 1000);
    if (now < lastTime + cooldown) {
      console.log("  Cooldown active, waiting...");
      return;
    }

    // Deposit to Aave if under-allocated
    if (aave < targetAave && buffer > minBuffer) {
      const amount = Math.min(targetAave - aave, buffer - minBuffer);
      if (amount > 100000) { // min 0.1 USDC
        console.log(`  Depositing ${(amount/1e6).toFixed(2)} USDC to Aave...`);
        const tx = await vault.depositToProtocol(1, amount);
        await tx.wait();
        console.log("  ✅ Done");
      }
    }

    // Deposit to Moonwell if under-allocated (re-read buffer)
    const newBuffer = Number(await vault.bufferBalance());
    if (moonwell < targetMoonwell && newBuffer > minBuffer) {
      const amount = Math.min(targetMoonwell - moonwell, newBuffer - minBuffer);
      if (amount > 100000) {
        console.log(`  Depositing ${(amount/1e6).toFixed(2)} USDC to Moonwell...`);
        const tx = await vault.depositToProtocol(2, amount);
        await tx.wait();
        console.log("  ✅ Done");
      }
    }

    console.log("  Rebalance complete");
  } catch (e) {
    console.error("[ERROR]", e.message);
  }
}

// Run every 5 minutes
console.log("=== StableOpt Engine Started ===");
console.log("Wallet:", wallet.address);
checkAndRebalance();
setInterval(checkAndRebalance, 5 * 60 * 1000);
