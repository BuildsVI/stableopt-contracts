import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  const vault = await ethers.getContractAt("StableOptVault", VAULT);

  console.log("=== Depositing to Moonwell ===");
  
  // Deposit 3 USDC to Moonwell (30%)
  // After this: Buffer 2.5 (25%), Aave 4.5 (45%), Moonwell 3 (30%)
  const amount = 3000000n; // 3 USDC
  
  console.log("Depositing", Number(amount) / 1e6, "USDC to Moonwell...");
  const tx = await vault.depositToProtocol(2, amount);
  await tx.wait();
  console.log("✅ Deposited to Moonwell!");

  const alloc = await vault.getAllocations();
  console.log("\n--- Final Allocations ---");
  console.log("Buffer:", Number(alloc[0]) / 1e6, "USDC");
  console.log("Aave V3:", Number(alloc[1]) / 1e6, "USDC");
  console.log("Moonwell:", Number(alloc[2]) / 1e6, "USDC");
  console.log("Morpho:", Number(alloc[3]) / 1e6, "USDC");
  console.log("Total:", Number(await vault.totalAssets()) / 1e6, "USDC");
  console.log("Share Price:", Number(await vault.sharePrice()) / 1e6, "USDC");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
