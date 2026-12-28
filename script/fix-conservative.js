import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const vault = await ethers.getContractAt("StableOptVault", "0x0000000000000000000000000000000000000000");
  console.log("Setting Conservative guardrails...");
  const tx = await vault.setGuardrails(8000, 2000, { gasLimit: 100000 });
  await tx.wait();
  console.log("✅ Done");
  console.log("Max exposure:", Number(await vault.maxExposureBps()));
  console.log("Buffer:", Number(await vault.liquidityBufferBps()));
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
