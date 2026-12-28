import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  
  const vault = await ethers.getContractAt("StableOptVault", VAULT);
  
  console.log("Configuring protocols on vault:", VAULT);
  console.log("Owner:", await vault.owner());
  
  // Protocol 1: Aave V3 Pool on Base
  console.log("\n1. Configuring Aave V3...");
  let tx = await vault.configureProtocol(1, "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5");
  await tx.wait();
  console.log("   ✅ Aave V3 configured");
  
  // Protocol 2: Moonwell mUSDC on Base
  console.log("2. Configuring Moonwell...");
  tx = await vault.configureProtocol(2, "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22");
  await tx.wait();
  console.log("   ✅ Moonwell configured");
  
  // Protocol 3: Morpho Blue on Base
  console.log("3. Configuring Morpho Blue...");
  tx = await vault.configureProtocol(3, "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb");
  await tx.wait();
  console.log("   ✅ Morpho Blue configured");
  
  // Verify
  console.log("\nVerification:");
  console.log("  Aave approved:", await vault.approvedProtocols(1));
  console.log("  Moonwell approved:", await vault.approvedProtocols(2));
  console.log("  Morpho approved:", await vault.approvedProtocols(3));
  console.log("  Total assets:", (await vault.totalAssets()).toString());
  console.log("  Paused:", await vault.paused());
  
  console.log("\n✅ ALL PROTOCOLS CONFIGURED — Vault is ready for deposits!");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
