import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const vault = await ethers.getContractAt("StableOptVaultV2", "0x0000000000000000000000000000000000000000");
  
  console.log("Fixing Aggressive...");
  try {
    let tx = await vault["configureProtocol(uint8,address,uint8)"](3, "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb", 2, { gasLimit: 200000 });
    await tx.wait();
    console.log("✅ Morpho done");
  } catch(e) { console.log("Morpho:", e.message.slice(0, 80)); }

  await new Promise(r => setTimeout(r, 5000));

  try {
    let tx = await vault.setGuardrails(5000, 500, { gasLimit: 100000 });
    await tx.wait();
    console.log("✅ Guardrails done");
  } catch(e) { console.log("Guardrails:", e.message.slice(0, 80)); }

  console.log("\nETHEREUM V2 COMPLETE:");
  console.log("  conservative: 0x0000000000000000000000000000000000000000");
  console.log("  balanced: 0x0000000000000000000000000000000000000000");
  console.log("  aggressive: 0x0000000000000000000000000000000000000000");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
