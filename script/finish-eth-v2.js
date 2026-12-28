import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

async function main() {
  const [deployer] = await ethers.getSigners();
  const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
  const AAVE = "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2";
  const MORPHO = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";

  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH\n");

  // Fix Balanced
  console.log("--- Fixing BALANCED ---");
  const balanced = await ethers.getContractAt("StableOptVaultV2", "0x0000000000000000000000000000000000000000");
  
  try {
    console.log("  Aave...");
    let tx = await balanced["configureProtocol(uint8,address,uint8)"](1, AAVE, 0, { gasLimit: 200000 });
    await tx.wait();
    console.log("  ✅ Aave");
  } catch(e) { console.log("  Aave skip:", e.message.slice(0, 60)); }
  await new Promise(r => setTimeout(r, 5000));

  try {
    console.log("  Morpho...");
    let tx = await balanced["configureProtocol(uint8,address,uint8)"](3, MORPHO, 2, { gasLimit: 200000 });
    await tx.wait();
    console.log("  ✅ Morpho");
  } catch(e) { console.log("  Morpho skip:", e.message.slice(0, 60)); }
  await new Promise(r => setTimeout(r, 5000));

  try {
    console.log("  Guardrails...");
    let tx = await balanced.setGuardrails(5000, 500, { gasLimit: 100000 });
    await tx.wait();
    console.log("  ✅ Set");
  } catch(e) { console.log("  Guardrails skip:", e.message.slice(0, 60)); }
  await new Promise(r => setTimeout(r, 5000));

  // Deploy Aggressive
  console.log("\n--- AGGRESSIVE ---");
  const V2 = await ethers.getContractFactory("StableOptVaultV2");
  const aggressive = await V2.deploy(deployer.address, USDC, { gasLimit: 4000000 });
  await aggressive.waitForDeployment();
  const aggrAddr = await aggressive.getAddress();
  console.log("✅ Deployed:", aggrAddr);
  await new Promise(r => setTimeout(r, 5000));

  console.log("  Aave...");
  let tx = await aggressive["configureProtocol(uint8,address,uint8)"](1, AAVE, 0, { gasLimit: 200000 });
  await tx.wait();
  console.log("  ✅ Aave");
  await new Promise(r => setTimeout(r, 5000));

  console.log("  Morpho...");
  tx = await aggressive["configureProtocol(uint8,address,uint8)"](3, MORPHO, 2, { gasLimit: 200000 });
  await tx.wait();
  console.log("  ✅ Morpho");
  await new Promise(r => setTimeout(r, 5000));

  console.log("  Guardrails...");
  tx = await aggressive.setGuardrails(5000, 500, { gasLimit: 100000 });
  await tx.wait();
  console.log("  ✅ Set");

  console.log("\n=== ETHEREUM V2 COMPLETE ===");
  console.log("  conservative: 0x0000000000000000000000000000000000000000");
  console.log("  balanced: 0x0000000000000000000000000000000000000000");
  console.log("  aggressive:", aggrAddr);

  const deployment = {
    version: "v2",
    network: "ethereum",
    timestamp: new Date().toISOString(),
    vaults: {
      conservative: "0x0000000000000000000000000000000000000000",
      balanced: "0x0000000000000000000000000000000000000000",
      aggressive: aggrAddr,
    },
  };
  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/ethereum-v2.json", JSON.stringify(deployment, null, 2));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
