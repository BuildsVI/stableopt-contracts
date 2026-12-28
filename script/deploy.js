import hre from "hardhat";
const { ethers } = hre;
import fs from "fs";

async function main() {
  const [deployer] = await ethers.getSigners();
  console.log("Deploying StableOptVault...");
  console.log("Deployer:", deployer.address);
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH");

  // Base Sepolia test USDC (from Circle faucet)
  const USDC_ADDRESSES = {
    baseSepolia: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    base: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
  };
  const usdcAddress = USDC_ADDRESSES[hre.network.name] || USDC_ADDRESSES.baseSepolia;
  console.log("USDC:", usdcAddress);

  const Vault = await ethers.getContractFactory("StableOptVault");
  const vault = await Vault.deploy(deployer.address, usdcAddress);
  await vault.waitForDeployment();
  const addr = await vault.getAddress();
  console.log("✅ Vault deployed:", addr);

  if (!fs.existsSync("./deployments")) fs.mkdirSync("./deployments");
  fs.writeFileSync("./deployments/" + hre.network.name + ".json", JSON.stringify({ vault: addr, usdc: usdcAddress, deployer: deployer.address, network: hre.network.name, timestamp: new Date().toISOString() }, null, 2));
  console.log("Saved to deployments/" + hre.network.name + ".json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
