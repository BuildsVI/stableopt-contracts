import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

const PROTOCOLS = {
  base: {
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    aaveV3Pool: "0xA238Dd80C259a72e81d7e4664a9801593F98d1c5",
    moonwellMUSDC: "0xEdc817A28E8B93B03976FBd4a3dDBc9f7D176c22",
    morphoBlue: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  },
  ethereum: {
    usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    aaveV3Pool: "0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2",
    morphoBlue: "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb",
  },
  arbitrum: {
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    aaveV3Pool: "0x794a61358D6845594F94dc1DB02A252b5b4814aD",
  },
};

const VAULT_CONFIGS = {
  conservative: {
    maxExposureBps: 8000,
    bufferBps: 2000,
    protocols: (chain) => {
      const p = PROTOCOLS[chain];
      return [{ id: 1, address: p.aaveV3Pool, name: "Aave V3" }];
    },
  },
  balanced: {
    maxExposureBps: 5000,
    bufferBps: 500,
    protocols: (chain) => {
      const p = PROTOCOLS[chain];
      const result = [{ id: 1, address: p.aaveV3Pool, name: "Aave V3" }];
      if (p.moonwellMUSDC) result.push({ id: 2, address: p.moonwellMUSDC, name: "Moonwell" });
      if (p.morphoBlue) result.push({ id: 3, address: p.morphoBlue, name: "Morpho Blue" });
      return result;
    },
  },
  aggressive: {
    maxExposureBps: 5000,
    bufferBps: 500,
    protocols: (chain) => {
      const p = PROTOCOLS[chain];
      const result = [{ id: 1, address: p.aaveV3Pool, name: "Aave V3" }];
      if (p.moonwellMUSDC) result.push({ id: 2, address: p.moonwellMUSDC, name: "Moonwell" });
      if (p.morphoBlue) result.push({ id: 3, address: p.morphoBlue, name: "Morpho Blue" });
      return result;
    },
  },
};

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = hre.network.name;
  const chainProtocols = PROTOCOLS[network];

  if (!chainProtocols) {
    console.error("No protocol config for network:", network);
    process.exit(1);
  }

  console.log("=".repeat(60));
  console.log("  StableOpt Deployment:", network.toUpperCase());
  console.log("=".repeat(60));
  console.log("  Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("  Balance:", ethers.formatEther(balance), "ETH");
  console.log("  USDC:", chainProtocols.usdc);
  console.log("=".repeat(60));

  const Vault = await ethers.getContractFactory("StableOptVault");
  const results = {};

  for (const [tier, config] of Object.entries(VAULT_CONFIGS)) {
    console.log("\n--- Deploying", tier.toUpperCase(), "Vault ---");

    const vault = await Vault.deploy(deployer.address, chainProtocols.usdc, { gasLimit: 3000000 });
    await vault.waitForDeployment();
    const addr = await vault.getAddress();
    console.log("✅", tier + ":", addr);

    await new Promise(r => setTimeout(r, 5000));

    const protocols = config.protocols(network);
    for (const p of protocols) {
      console.log("   Configuring", p.name + "...");
      const tx = await vault.configureProtocol(p.id, p.address, { gasLimit: 200000 });
      await tx.wait();
      console.log("   ✅", p.name, "done");
      await new Promise(r => setTimeout(r, 3000));
    }

    console.log("   Setting guardrails...");
    const tx = await vault.setGuardrails(config.maxExposureBps, config.bufferBps, { gasLimit: 100000 });
    await tx.wait();
    console.log("   ✅ Guardrails set");
    await new Promise(r => setTimeout(r, 3000));

    results[tier] = {
      address: addr,
      protocols: protocols.map(p => p.name),
      maxExposureBps: config.maxExposureBps,
      bufferBps: config.bufferBps,
    };
  }

  const deployment = {
    network,
    timestamp: new Date().toISOString(),
    deployer: deployer.address,
    usdc: chainProtocols.usdc,
    vaults: results,
  };

  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/" + network + "-vaults.json", JSON.stringify(deployment, null, 2));

  console.log("\n" + "=".repeat(60));
  console.log("  DEPLOYMENT COMPLETE:", network.toUpperCase());
  console.log("=".repeat(60));
  for (const [tier, info] of Object.entries(results)) {
    console.log("  " + tier + ": " + info.address);
    console.log("    Protocols:", info.protocols.join(", "));
  }
  console.log("=".repeat(60));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
