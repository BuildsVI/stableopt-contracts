/**
 * Set guardrails (maxExposureBps, liquidityBufferBps) on Base V2 vaults
 * Run: npx hardhat run script/set-guardrails.js --network base
 */
import hre from "hardhat";
const { ethers } = hre;

const VAULTS = {
  aggressive:   "0x0000000000000000000000000000000000000000",
  balanced:     "0x0000000000000000000000000000000000000000",
  conservative: "0x0000000000000000000000000000000000000000",
};

// maxExposureBps: max % in a single protocol (bps)
// liquidityBufferBps: min % kept as idle USDC (bps)
const GUARDRAILS = {
  aggressive:   { maxExposureBps: 8000, liquidityBufferBps: 200  }, // 80% max, 2% buffer
  balanced:     { maxExposureBps: 5000, liquidityBufferBps: 500  }, // 50% max, 5% buffer
  conservative: { maxExposureBps: 8000, liquidityBufferBps: 1500 }, // 80% max, 15% buffer
};

const ABI = [
  "function setGuardrails(uint256 me, uint256 lb) external",
  "function maxExposureBps() view returns (uint256)",
  "function liquidityBufferBps() view returns (uint256)",
];

async function main() {
  const [signer] = await ethers.getSigners();
  console.log("Signer:", signer.address);
  console.log("Network:", hre.network.name, "\n");

  for (const [tier, addr] of Object.entries(VAULTS)) {
    const g = GUARDRAILS[tier];
    const vault = new ethers.Contract(addr, ABI, signer);

    // Read current values
    const [curMax, curBuf] = await Promise.all([vault.maxExposureBps(), vault.liquidityBufferBps()]);
    console.log(`base/${tier} (${addr})`);
    console.log(`  Before: maxExposureBps=${curMax} (${Number(curMax)/100}%)  liquidityBufferBps=${curBuf} (${Number(curBuf)/100}%)`);
    console.log(`  After:  maxExposureBps=${g.maxExposureBps} (${g.maxExposureBps/100}%)  liquidityBufferBps=${g.liquidityBufferBps} (${g.liquidityBufferBps/100}%)`);

    const tx = await vault.setGuardrails(g.maxExposureBps, g.liquidityBufferBps);
    console.log(`  TX: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`  ✅ Block ${receipt.blockNumber}\n`);
  }

  console.log("All guardrails updated.");
}

main().catch(e => { console.error(e); process.exit(1); });
