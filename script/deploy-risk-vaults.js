import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

async function main() {
  const [deployer] = await ethers.getSigners();
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const AAVE = "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5";
  const MOONWELL = "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22";
  const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

  console.log("Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH\n");

  const Vault = await ethers.getContractFactory("StableOptVault");

  // ========== CONSERVATIVE VAULT ==========
  console.log("=== Deploying CONSERVATIVE Vault ===");
  const conservative = await Vault.deploy(deployer.address, USDC);
  await conservative.waitForDeployment();
  const consAddr = await conservative.getAddress();
  console.log("✅ Conservative:", consAddr);

  // Configure: Only Aave (safest)
  let tx = await conservative.configureProtocol(1, AAVE);
  await tx.wait();
  console.log("   Aave configured");

  // Guardrails: max 80% single protocol, 20% buffer minimum
  tx = await conservative.setGuardrails(8000, 2000);
  await tx.wait();
  console.log("   Guardrails: 80% max exposure, 20% buffer");

  // ========== AGGRESSIVE VAULT ==========
  console.log("\n=== Deploying AGGRESSIVE Vault ===");
  const aggressive = await Vault.deploy(deployer.address, USDC);
  await aggressive.waitForDeployment();
  const aggrAddr = await aggressive.getAddress();
  console.log("✅ Aggressive:", aggrAddr);

  // Configure: All 3 protocols
  tx = await aggressive.configureProtocol(1, AAVE);
  await tx.wait();
  console.log("   Aave configured");
  tx = await aggressive.configureProtocol(2, MOONWELL);
  await tx.wait();
  console.log("   Moonwell configured");
  tx = await aggressive.configureProtocol(3, MORPHO);
  await tx.wait();
  console.log("   Morpho configured");

  // Guardrails: max 50% single protocol, 5% buffer (minimum allowed)
  tx = await aggressive.setGuardrails(5000, 500);
  await tx.wait();
  console.log("   Guardrails: 50% max exposure, 5% buffer");

  // ========== SUMMARY ==========
  const BALANCED = "0x0000000000000000000000000000000000000000";

  console.log("\n" + "=".repeat(60));
  console.log("  STABLEOPT VAULT DEPLOYMENT COMPLETE");
  console.log("=".repeat(60));
  console.log(`  Conservative: ${consAddr}`);
  console.log(`    → Aave only | 80% max exposure | 20% buffer`);
  console.log(`    → Target APY: 3-4%`);
  console.log(`  Balanced:     ${BALANCED}`);
  console.log(`    → Aave + Moonwell | 50% max exposure | 5% buffer`);
  console.log(`    → Target APY: 4-6%`);
  console.log(`  Aggressive:   ${aggrAddr}`);
  console.log(`    → Aave + Moonwell + Morpho | 50% max exposure | 5% buffer`);
  console.log(`    → Target APY: 5-8%`);
  console.log("=".repeat(60));

  // Save all addresses
  const deployment = {
    network: "base",
    timestamp: new Date().toISOString(),
    deployer: deployer.address,
    usdc: USDC,
    vaults: {
      conservative: {
        address: consAddr,
        protocols: ["Aave V3"],
        maxExposureBps: 8000,
        bufferBps: 2000,
      },
      balanced: {
        address: BALANCED,
        protocols: ["Aave V3", "Moonwell"],
        maxExposureBps: 5000,
        bufferBps: 500,
      },
      aggressive: {
        address: aggrAddr,
        protocols: ["Aave V3", "Moonwell", "Morpho Blue"],
        maxExposureBps: 5000,
        bufferBps: 500,
      },
    },
  };

  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/all-vaults.json", JSON.stringify(deployment, null, 2));
  console.log("\nSaved to deployments/all-vaults.json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
