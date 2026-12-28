import hre from "hardhat";
const { ethers } = hre;

async function main() {
  const [deployer] = await ethers.getSigners();
  const VAULT = "0x0000000000000000000000000000000000000000";
  const USDC_ADDR = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

  const usdc = new ethers.Contract(USDC_ADDR, [
    "function approve(address,uint256) returns (bool)",
    "function allowance(address,address) view returns (uint256)",
    "function balanceOf(address) view returns (uint256)"
  ], deployer);

  const vault = new ethers.Contract(VAULT, [
    "function deposit(uint256) returns (uint256)",
    "function totalAssets() view returns (uint256)",
    "function sharePrice() view returns (uint256)",
    "function balanceOf(address) view returns (uint256)",
    "function protocolAllocations(uint8) view returns (uint256)",
    "function bufferBalance() view returns (uint256)",
    "function depositToProtocol(uint8,uint256)"
  ], deployer);

  const bal = await usdc.balanceOf(deployer.address);
  console.log("USDC:", Number(bal) / 1e6);

  // Check allowance
  const allow = await usdc.allowance(deployer.address, VAULT);
  console.log("Allowance:", Number(allow) / 1e6);

  if (allow < 5000000n) {
    console.log("Approving V2 vault...");
    const tx = await usdc.approve(VAULT, 100000000n);
    await tx.wait();
    console.log("✅ Approved");
  }

  console.log("Depositing 5 USDC...");
  const tx = await vault.deposit(5000000n);
  await tx.wait();
  console.log("✅ Deposited");

  console.log("\n=== V2 STATUS ===");
  console.log("Total:", Number(await vault.totalAssets()) / 1e6, "USDC");
  console.log("Buffer:", Number(await vault.bufferBalance()) / 1e6, "USDC");
  console.log("Price:", Number(await vault.sharePrice()) / 1e6);
  console.log("Your shares:", Number(await vault.balanceOf(deployer.address)) / 1e6);
  console.log("✅ V2 WORKS");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
