import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  const USDC_ADDR = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

  const vault = await ethers.getContractAt("StableOptVaultV2", VAULT);
  const usdc = await ethers.getContractAt("IERC20", USDC_ADDR);

  console.log("=== DEBUG V2 ===");
  console.log("Vault address:", VAULT);
  console.log("Owner:", await vault.owner());
  console.log("Engine:", await vault.engine());
  console.log("USDC in vault:", Number(await usdc.balanceOf(VAULT)) / 1e6);
  console.log("TotalAssets:", Number(await vault.totalAssets()) / 1e6);
  console.log("TotalSupply:", Number(await vault.totalSupply()) / 1e6);
  console.log("SharePrice:", Number(await vault.sharePrice()) / 1e6);
  console.log("BufferBalance:", Number(await vault.bufferBalance()) / 1e6);
  console.log("Deployer shares:", Number(await vault.balanceOf(deployer.address)) / 1e6);
  console.log("Deployer USDC:", Number(await usdc.balanceOf(deployer.address)) / 1e6);
  console.log("Allowance to vault:", Number(await usdc.allowance(deployer.address, VAULT)) / 1e6);
  console.log("Paused:", await vault.paused());
  console.log("Aave approved:", await vault.approvedProtocols(1));
  console.log("Moonwell approved:", await vault.approvedProtocols(2));
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
