/**
 * Set guardrails on all 9 V2 vaults across Base / Ethereum / Arbitrum
 * Run: node script/set-guardrails-all.js
 *
 * Guardrail values:
 *   Aggressive:   maxExposureBps=8000 (80%), liquidityBufferBps=200  (2%)
 *   Balanced:     maxExposureBps=4000 (40%), liquidityBufferBps=500  (5%)
 *   Conservative: maxExposureBps=5000 (50%), liquidityBufferBps=1000 (10%)
 *
 * Contract enforces: maxExposureBps in [2000,8000], liquidityBufferBps in [200,2000]
 */

import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const VAULTS = {
  base: {
    aggressive:   "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    conservative: "0x0000000000000000000000000000000000000000",
  },
  ethereum: {
    aggressive:   "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    conservative: "0x0000000000000000000000000000000000000000",
  },
  arbitrum: {
    aggressive:   "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    conservative: "0x0000000000000000000000000000000000000000",
  },
};

const GUARDRAILS = {
  aggressive:   { maxExposureBps: 8000, liquidityBufferBps: 200  },
  balanced:     { maxExposureBps: 4000, liquidityBufferBps: 500  },
  conservative: { maxExposureBps: 5000, liquidityBufferBps: 1000 },
};

const ABI = [
  "function setGuardrails(uint256 me, uint256 lb) external",
  "function maxExposureBps() view returns (uint256)",
  "function liquidityBufferBps() view returns (uint256)",
  "function owner() view returns (address)",
];

async function main() {
  if (!process.env.PRIVATE_KEY) { console.error("PRIVATE_KEY not set"); process.exit(1); }

  for (const [chainName, rpc] of Object.entries(RPCS)) {
    const provider = new ethers.JsonRpcProvider(rpc, null, { batchMaxCount: 1 });
    const signer   = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
    console.log(`\n▶ ${chainName.toUpperCase()}  signer: ${signer.address}`);

    for (const [tier, addr] of Object.entries(VAULTS[chainName])) {
      const g     = GUARDRAILS[tier];
      const vault = new ethers.Contract(addr, ABI, signer);

      const [curMax, curBuf, owner] = await Promise.all([
        vault.maxExposureBps().catch(() => "?"),
        vault.liquidityBufferBps().catch(() => "?"),
        vault.owner().catch(() => "?"),
      ]);

      const alreadySet =
        Number(curMax) === g.maxExposureBps &&
        Number(curBuf) === g.liquidityBufferBps;

      console.log(`\n  ${chainName}/${tier} (${addr})`);
      console.log(`    owner: ${owner}`);
      console.log(`    before: maxExposureBps=${curMax} (${Number(curMax)/100}%)  liquidityBufferBps=${curBuf} (${Number(curBuf)/100}%)`);
      console.log(`    target: maxExposureBps=${g.maxExposureBps} (${g.maxExposureBps/100}%)  liquidityBufferBps=${g.liquidityBufferBps} (${g.liquidityBufferBps/100}%)`);

      if (alreadySet) {
        console.log(`    ✓ Already correct — skipping`);
        continue;
      }

      try {
        const tx = await vault.setGuardrails(g.maxExposureBps, g.liquidityBufferBps, { gasLimit: 100_000 });
        console.log(`    TX: ${tx.hash}`);
        const receipt = await tx.wait();
        console.log(`    ✅ Block ${receipt.blockNumber}`);
      } catch (e) {
        console.log(`    ❌ Error: ${e.message.slice(0, 120)}`);
      }
    }
  }

  console.log("\n✅ Done.");
}

main().catch(e => { console.error(e); process.exit(1); });
