import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

const CONFIGS = {
  base: {
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    aave: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    moonwell: "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22",
    morpho: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  },
  ethereum: {
    usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    aave: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    morpho: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  },
  arbitrum: {
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    aave: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  },
};

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = hre.network.name;
  const config = CONFIGS[network];

  if (!config) { console.error("No config for", network); process.exit(1); }

  console.log("=".repeat(60));
  console.log("  StableOpt V2 Deployment:", network.toUpperCase());
  console.log("  Deployer:", deployer.address);
  const bal = await ethers.provider.getBalance(deployer.address);
  console.log("  Balance:", ethers.formatEther(bal), "ETH");
  console.log("=".repeat(60));

  const V2 = await ethers.getContractFactory("StableOptVaultV2");
  const results = {};
  const tiers = [
    { name: "conservative", maxExp: 8000, buf: 2000 },
    { name: "balanced", maxExp: 5000, buf: 500 },
    { name: "aggressive", maxExp: 5000, buf: 500 },
  ];

  for (const tier of tiers) {
    console.log("\n--- " + tier.name.toUpperCase() + " ---");
    const vault = await V2.deploy(deployer.address, config.usdc, { gasLimit: 4000000 });
    await vault.waitForDeployment();
    const addr = await vault.getAddress();
    console.log("✅ Deployed:", addr);
    await new Promise(r => setTimeout(r, 5000));

    // Configure Aave (interfaceType 0) on all chains
    console.log("  Aave V3...");
    let tx = await vault["configureProtocol(uint8,address,uint8)"](1, config.aave, 0, { gasLimit: 200000 });
    await tx.wait();
    console.log("  ✅ Aave done");
    await new Promise(r => setTimeout(r, 3000));

    // Moonwell (interfaceType 1) only on Base
    if (config.moonwell) {
      console.log("  Moonwell...");
      tx = await vault["configureProtocol(uint8,address,uint8)"](2, config.moonwell, 1, { gasLimit: 200000 });
      await tx.wait();
      console.log("  ✅ Moonwell done");
      await new Promise(r => setTimeout(r, 3000));
    }

    // Morpho (interfaceType 2) on Base and Ethereum
    if (config.morpho && tier.name !== "conservative") {
      console.log("  Morpho...");
      tx = await vault["configureProtocol(uint8,address,uint8)"](3, config.morpho, 2, { gasLimit: 200000 });
      await tx.wait();
      console.log("  ✅ Morpho done");
      await new Promise(r => setTimeout(r, 3000));
    }

    // Guardrails
    console.log("  Guardrails...");
    tx = await vault.setGuardrails(tier.maxExp, tier.buf, { gasLimit: 100000 });
    await tx.wait();
    console.log("  ✅ Set");
    await new Promise(r => setTimeout(r, 3000));

    results[tier.name] = addr;
  }

  const deployment = {
    version: "v2",
    network,
    timestamp: new Date().toISOString(),
    deployer: deployer.address,
    usdc: config.usdc,
    vaults: results,
  };

  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/" + network + "-v2.json", JSON.stringify(deployment, null, 2));

  console.log("\n" + "=".repeat(60));
  console.log("  V2 COMPLETE:", network.toUpperCase());
  console.log("=".repeat(60));
  for (const [t, a] of Object.entries(results)) console.log("  " + t + ": " + a);
  console.log("=".repeat(60));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
