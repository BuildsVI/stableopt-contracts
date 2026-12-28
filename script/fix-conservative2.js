import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const vault = await ethers.getContractAt("StableOptVault", "0x0000000000000000000000000000000000000000");
  
  console.log("Before:");
  console.log("Max exposure:", Number(await vault.maxExposureBps()));
  console.log("Buffer:", Number(await vault.liquidityBufferBps()));
  
  console.log("\nSetting 7900 / 1900...");
  const tx = await vault.setGuardrails(7900, 1900);
  await tx.wait();
  
  console.log("\nAfter:");
  console.log("Max exposure:", Number(await vault.maxExposureBps()));
  console.log("Buffer:", Number(await vault.liquidityBufferBps()));
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
