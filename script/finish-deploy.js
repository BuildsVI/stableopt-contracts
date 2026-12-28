import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

async function main() {
  const [deployer] = await ethers.getSigners();
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const AAVE = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
  const MOONWELL = "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22";
  const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
  const BALANCED = "0x0000000000000000000000000000000000000000";
  const CONSERVATIVE = "0x0000000000000000000000000000000000000000";

  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH\n");

  const Vault = await ethers.getContractFactory("StableOptVault");

  // ========== FINISH CONSERVATIVE CONFIG ==========
  console.log("=== Configuring CONSERVATIVE Vault ===");
  const conservative = await ethers.getContractAt("StableOptVault", CONSERVATIVE);
  
  try {
    const owner = await conservative.owner();
    console.log("Owner:", owner);
    
    // Check if Aave already configured
    const aaveApproved = await conservative.approvedProtocols(1);
    if (!aaveApproved) {
      console.log("Configuring Aave...");
      let tx = await conservative.configureProtocol(1, AAVE, { gasLimit: 200000 });
      await tx.wait();
      console.log("✅ Aave configured");
    } else {
      console.log("✅ Aave already configured");
    }

    // Set guardrails
    const currentMax = await conservative.maxExposureBps();
    if (Number(currentMax) !== 8000) {
      console.log("Setting guardrails...");
      let tx = await conservative.setGuardrails(8000, 2000, { gasLimit: 100000 });
      await tx.wait();
      console.log("✅ Guardrails set: 80% max, 20% buffer");
    } else {
      console.log("✅ Guardrails already set");
    }
  } catch(e) {
    console.log("Conservative config error:", e.message);
  }

  // Wait 5 seconds between deployments
  console.log("\nWaiting 5 seconds...");
  await new Promise(r => setTimeout(r, 5000));

  // ========== DEPLOY AGGRESSIVE ==========
  console.log("\n=== Deploying AGGRESSIVE Vault ===");
  const aggressive = await Vault.deploy(deployer.address, USDC, { gasLimit: 3000000 });
  await aggressive.waitForDeployment();
  const aggrAddr = await aggressive.getAddress();
  console.log("✅ Aggressive:", aggrAddr);

  await new Promise(r => setTimeout(r, 3000));

  console.log("Configuring Aave...");
  let tx = await aggressive.configureProtocol(1, AAVE, { gasLimit: 200000 });
  await tx.wait();
  console.log("✅ Aave done");

  await new Promise(r => setTimeout(r, 3000));

  console.log("Configuring Moonwell...");
  tx = await aggressive.configureProtocol(2, MOONWELL, { gasLimit: 200000 });
  await tx.wait();
  console.log("✅ Moonwell done");

  await new Promise(r => setTimeout(r, 3000));

  console.log("Configuring Morpho...");
  tx = await aggressive.configureProtocol(3, MORPHO, { gasLimit: 200000 });
  await tx.wait();
  console.log("✅ Morpho done");

  await new Promise(r => setTimeout(r, 3000));

  console.log("Setting guardrails...");
  tx = await aggressive.setGuardrails(5000, 500, { gasLimit: 100000 });
  await tx.wait();
  console.log("✅ Guardrails: 50% max, 5% buffer");

  // ========== VERIFY BOTH ==========
  console.log("\n=== Verifying Conservative ===");
  console.log("Aave approved:", await conservative.approvedProtocols(1));
  console.log("Max exposure:", Number(await conservative.maxExposureBps()));
  console.log("Buffer:", Number(await conservative.liquidityBufferBps()));

  console.log("\n=== Verifying Aggressive ===");
  console.log("Aave approved:", await aggressive.approvedProtocols(1));
  console.log("Moonwell approved:", await aggressive.approvedProtocols(2));
  console.log("Morpho approved:", await aggressive.approvedProtocols(3));
  console.log("Max exposure:", Number(await aggressive.maxExposureBps()));
  console.log("Buffer:", Number(await aggressive.liquidityBufferBps()));

  // ========== SAVE ==========
  console.log("\n" + "=".repeat(60));
  console.log("  ALL VAULTS READY");
  console.log("=".repeat(60));
  console.log(`  Conservative: ${CONSERVATIVE}`);
  console.log(`  Balanced:     ${BALANCED}`);
  console.log(`  Aggressive:   ${aggrAddr}`);
  console.log("=".repeat(60));

  const deployment = {
    network: "base",
    timestamp: new Date().toISOString(),
    deployer: deployer.address,
    usdc: USDC,
    vaults: {
      conservative: { address: CONSERVATIVE, protocols: ["Aave V3"], maxExposureBps: 8000, bufferBps: 2000 },
      balanced: { address: BALANCED, protocols: ["Aave V3", "Moonwell"], maxExposureBps: 5000, bufferBps: 500 },
      aggressive: { address: aggrAddr, protocols: ["Aave V3", "Moonwell", "Morpho Blue"], maxExposureBps: 5000, bufferBps: 500 },
    },
  };

  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/all-vaults.json", JSON.stringify(deployment, null, 2));
  console.log("\nSaved to deployments/all-vaults.json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
