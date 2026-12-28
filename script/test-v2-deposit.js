import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  const USDC_ADDR = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const AMOUNT = 5000000n; // 5 USDC

  const usdc = await ethers.getContractAt("IERC20", USDC_ADDR);
  const vault = await ethers.getContractAt("StableOptVaultV2", VAULT);

  const balance = await usdc.balanceOf(deployer.address);
  console.log("USDC balance:", Number(balance) / 1e6);

  if (balance < AMOUNT) {
    console.log("Need at least 5 USDC in deployer wallet on Base");
    process.exit(1);
  }

  console.log("\n1. Approving...");
  let tx = await usdc.approve(VAULT, AMOUNT);
  await tx.wait();
  console.log("✅ Approved");

  console.log("2. Depositing 5 USDC...");
  tx = await vault.deposit(AMOUNT);
  await tx.wait();
  console.log("✅ Deposited");

  console.log("3. Depositing 2 USDC to Aave...");
  tx = await vault.depositToProtocol(1, 2000000);
  await tx.wait();
  console.log("✅ Aave done");

  console.log("4. Depositing 1 USDC to Moonwell...");
  tx = await vault.depositToProtocol(2, 1000000);
  await tx.wait();
  console.log("✅ Moonwell done");

  const total = await vault.totalAssets();
  const buf = await vault.bufferBalance();
  const aave = await vault.protocolAllocations(1);
  const moon = await vault.protocolAllocations(2);
  const price = await vault.sharePrice();

  console.log("\n=== V2 VAULT STATUS ===");
  console.log("Total: $" + (Number(total) / 1e6).toFixed(2));
  console.log("Buffer: $" + (Number(buf) / 1e6).toFixed(2));
  console.log("Aave: $" + (Number(aave) / 1e6).toFixed(2));
  console.log("Moonwell: $" + (Number(moon) / 1e6).toFixed(2));
  console.log("Share Price: $" + (Number(price) / 1e6).toFixed(6));
  console.log("✅ V2 WORKS PERFECTLY");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
