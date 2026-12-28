import hre from "hardhat";
const { ethers } = hre;

const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function bufferBalance() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function protocolAllocations(uint8) view returns (uint256)",
  "function paused() view returns (bool)",
  "function owner() view returns (address)",
  "function engine() view returns (address)",
];

async function checkVault(name, address) {
  try {
    const vault = await ethers.getContractAt(VAULT_ABI, address);
    const total = await vault.totalAssets();
    const buffer = await vault.bufferBalance();
    const price = await vault.sharePrice();
    const aave = await vault.protocolAllocations(1);
    const moonwell = await vault.protocolAllocations(2);
    const morpho = await vault.protocolAllocations(3);
    const paused = await vault.paused();

    console.log("  " + name + ": $" + (Number(total) / 1e6).toFixed(2));
    console.log("    Buffer: $" + (Number(buffer) / 1e6).toFixed(2));
    console.log("    Aave: $" + (Number(aave) / 1e6).toFixed(2));
    console.log("    Moonwell: $" + (Number(moonwell) / 1e6).toFixed(2));
    console.log("    Morpho: $" + (Number(morpho) / 1e6).toFixed(2));
    console.log("    Share Price: $" + (Number(price) / 1e6).toFixed(6));
    console.log("    Paused: " + paused);
  } catch (e) {
    console.log("  " + name + ": ERROR - " + e.message.slice(0, 100));
  }
}

async function main() {
  console.log("\n=== BASE VAULTS ===");
  await checkVault("Conservative", "0x0000000000000000000000000000000000000000");
  await checkVault("Balanced", "0x0000000000000000000000000000000000000000");
  await checkVault("Aggressive", "0x0000000000000000000000000000000000000000");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
