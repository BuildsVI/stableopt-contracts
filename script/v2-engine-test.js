import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const vault = await ethers.getContractAt("StableOptVaultV2", "0x0000000000000000000000000000000000000000");

  console.log("Depositing 2 USDC to Aave...");
  let tx = await vault.depositToProtocol(1, 2000000);
  await tx.wait();
  console.log("✅ Aave done");

  console.log("Depositing 1 USDC to Moonwell...");
  tx = await vault.depositToProtocol(2, 1000000);
  await tx.wait();
  console.log("✅ Moonwell done");

  console.log("\nTotal:", Number(await vault.totalAssets()) / 1e6);
  console.log("Buffer:", Number(await vault.bufferBalance()) / 1e6);
  console.log("Aave:", Number(await vault.protocolAllocations(1)) / 1e6);
  console.log("Moonwell:", Number(await vault.protocolAllocations(2)) / 1e6);
  console.log("Price:", Number(await vault.sharePrice()) / 1e6);
  console.log("\n✅ V2 ENGINE WORKS — Ready for ERC-4626 protocol integration");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
