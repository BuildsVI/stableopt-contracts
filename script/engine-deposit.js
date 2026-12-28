import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  const vault = await ethers.getContractAt("StableOptVault", VAULT);

  console.log("=== StableOpt Engine ===");
  console.log("Engine wallet:", deployer.address);

  // Check current state
  const totalAssets = await vault.totalAssets();
  const buffer = await vault.bufferBalance();
  const allocations = await vault.getAllocations();
  
  console.log("\n--- Current State ---");
  console.log("Total Assets:", Number(totalAssets) / 1e6, "USDC");
  console.log("Buffer:", Number(buffer) / 1e6, "USDC");
  console.log("Aave:", Number(allocations[1]) / 1e6, "USDC");
  console.log("Moonwell:", Number(allocations[2]) / 1e6, "USDC");
  console.log("Morpho:", Number(allocations[3]) / 1e6, "USDC");

  // Strategy: deposit 4.5 USDC to Aave (45%)
  // Keep 5.5 USDC as buffer (55%) — well above 5% minimum
  // We start conservative with just Aave since it's the most battle-tested
  const depositAmount = 4500000n; // 4.5 USDC

  console.log("\n--- Executing Rebalance ---");
  console.log("Depositing", Number(depositAmount) / 1e6, "USDC to Aave V3...");
  
  const tx = await vault.depositToProtocol(1, depositAmount);
  await tx.wait();
  console.log("✅ Deposited to Aave V3!");

  // Verify new state
  const newTotal = await vault.totalAssets();
  const newBuffer = await vault.bufferBalance();
  const newAlloc = await vault.getAllocations();

  console.log("\n--- New State ---");
  console.log("Total Assets:", Number(newTotal) / 1e6, "USDC");
  console.log("Buffer:", Number(newBuffer) / 1e6, "USDC");
  console.log("Aave V3:", Number(newAlloc[1]) / 1e6, "USDC");
  console.log("Moonwell:", Number(newAlloc[2]) / 1e6, "USDC");
  console.log("Morpho:", Number(newAlloc[3]) / 1e6, "USDC");
  
  const price = await vault.sharePrice();
  console.log("Share Price:", Number(price) / 1e6, "USDC");
  console.log("\n✅ ENGINE REBALANCE COMPLETE");
  console.log("Your USDC is now earning yield on Aave V3!");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
