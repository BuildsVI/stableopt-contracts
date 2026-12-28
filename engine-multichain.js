import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const CHAINS = {
  base: {
    rpc: "https://mainnet.base.org",
    name: "Base",
    vaults: {
      conservative: "0x0000000000000000000000000000000000000000",
      balanced: "0x0000000000000000000000000000000000000000",
      aggressive: "0x0000000000000000000000000000000000000000",
    },
  },
  ethereum: {
    rpc: "https://eth.llamarpc.com",
    name: "Ethereum",
    vaults: {
      conservative: "0x0000000000000000000000000000000000000000",
      balanced: "0x0000000000000000000000000000000000000000",
      aggressive: "0x0000000000000000000000000000000000000000",
    },
  },
  arbitrum: {
    rpc: "https://arb1.arbitrum.io/rpc",
    name: "Arbitrum",
    vaults: {
      conservative: "0x0000000000000000000000000000000000000000",
      balanced: "0x0000000000000000000000000000000000000000",
      aggressive: "0x0000000000000000000000000000000000000000",
    },
  },
};

const TIER_TARGETS = {
  conservative: { 1: 0.75, buffer: 0.25 },
  balanced: { 1: 0.45, 2: 0.30, buffer: 0.25 },
  aggressive: { 1: 0.35, 2: 0.30, 3: 0.25, buffer: 0.10 },
};

const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function bufferBalance() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function protocolAllocations(uint8) view returns (uint256)",
  "function depositToProtocol(uint8,uint256)",
  "function withdrawFromProtocol(uint8,uint256)",
  "function lastRebalanceTime() view returns (uint256)",
  "function rebalanceCooldown() view returns (uint256)",
  "function paused() view returns (bool)",
  "function approvedProtocols(uint8) view returns (bool)",
];

async function checkVault(chainName, rpc, tier, vaultAddress) {
  try {
    const provider = new ethers.JsonRpcProvider(rpc);
    const wallet = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    const vault = new ethers.Contract(vaultAddress, VAULT_ABI, wallet);

    const paused = await vault.paused();
    if (paused) { console.log("  [" + chainName + "/" + tier + "] PAUSED"); return; }

    const total = Number(await vault.totalAssets());
    if (total === 0) { console.log("  [" + chainName + "/" + tier + "] Empty"); return; }

    const buffer = Number(await vault.bufferBalance());
    const aave = Number(await vault.protocolAllocations(1));
    const moonwell = Number(await vault.protocolAllocations(2));
    const morpho = Number(await vault.protocolAllocations(3));
    const price = Number(await vault.sharePrice()) / 1e6;

    console.log(
      "  [" + chainName + "/" + tier + "] $" + (total / 1e6).toFixed(2) +
      " | Buf:" + ((buffer / total) * 100).toFixed(1) + "%" +
      " | Aave:" + ((aave / total) * 100).toFixed(1) + "%" +
      " | Moon:" + ((moonwell / total) * 100).toFixed(1) + "%" +
      " | Morpho:" + ((morpho / total) * 100).toFixed(1) + "%" +
      " | Price:$" + price.toFixed(6)
    );

    const targets = TIER_TARGETS[tier];
    if (!targets) return;

    const allocations = { 1: aave, 2: moonwell, 3: morpho };
    let needsRebalance = false;

    for (const [pid, targetPct] of Object.entries(targets)) {
      if (pid === "buffer") continue;
      const current = allocations[pid] || 0;
      const drift = Math.abs(current - Math.floor(total * targetPct)) / total;
      if (drift > 0.05) { needsRebalance = true; break; }
    }

    if (!needsRebalance) { console.log("    Allocations OK"); return; }

    const lastTime = Number(await vault.lastRebalanceTime());
    const cooldown = Number(await vault.rebalanceCooldown());
    if (Math.floor(Date.now() / 1000) < lastTime + cooldown) {
      console.log("    Cooldown active"); return;
    }

    console.log("    REBALANCING...");
    for (const [pid, targetPct] of Object.entries(targets)) {
      if (pid === "buffer") continue;
      const current = allocations[Number(pid)] || 0;
      const target = Math.floor(total * targetPct);
      const minBuf = Math.floor(total * (targets.buffer || 0.05));

      if (current < target && buffer > minBuf) {
        const amount = Math.min(target - current, buffer - minBuf);
        if (amount > 100000) {
          const approved = await vault.approvedProtocols(Number(pid));
          if (!approved) { console.log("    Protocol " + pid + " not approved"); continue; }
          try {
            console.log("    Depositing $" + (amount / 1e6).toFixed(2) + " to protocol " + pid);
            const tx = await vault.depositToProtocol(Number(pid), amount);
            await tx.wait();
            console.log("    ✅ Done");
          } catch (e) { console.log("    ❌ " + e.message.slice(0, 80)); }
        }
      }
    }
  } catch (e) {
    console.error("  [" + chainName + "/" + tier + "] ERROR:", e.message.slice(0, 100));
  }
}

async function fetchAPYs() {
  try {
    const res = await fetch("https://yields.llama.fi/pools");
    const data = await res.json();
    const pools = data.data || [];
    const apys = {};
    for (const p of pools) {
      if (p.project === "aave-v3" && p.symbol === "USDC") {
        if (p.chain === "Base") apys["base_aave"] = p.apy;
        if (p.chain === "Ethereum") apys["eth_aave"] = p.apy;
        if (p.chain === "Arbitrum") apys["arb_aave"] = p.apy;
      }
      if (p.project === "moonwell" && p.symbol === "USDC" && p.chain === "Base") {
        apys["base_moonwell"] = p.apy;
      }
    }
    return apys;
  } catch (e) { return {}; }
}

async function runCycle() {
  console.log("\n" + "=".repeat(55));
  console.log("  StableOpt Engine — " + new Date().toISOString());
  console.log("=".repeat(55));

  const apys = await fetchAPYs();
  if (Object.keys(apys).length > 0) {
    console.log("\n  Live APYs from DefiLlama:");
    for (const [k, v] of Object.entries(apys)) {
      console.log("    " + k + ": " + Number(v).toFixed(2) + "%");
    }
  }

  for (const [chain, config] of Object.entries(CHAINS)) {
    console.log("\n  --- " + config.name + " ---");
    for (const [tier, addr] of Object.entries(config.vaults)) {
      await checkVault(chain, config.rpc, tier, addr);
    }
  }
  console.log("\n  Next cycle in 5 min.");
}

console.log("=== StableOpt Multi-Chain Engine v2 ===");
console.log("Chains: Base, Ethereum, Arbitrum");
console.log("Vaults: 9 total");
runCycle();
setInterval(runCycle, 5 * 60 * 1000);
