import hre from "hardhat";
const { ethers } = hre;

const VAULTS = {
  "base/conservative": "0x0000000000000000000000000000000000000000",
  "base/balanced": "0x0000000000000000000000000000000000000000",
  "base/aggressive": "0x0000000000000000000000000000000000000000",
};

async function main() {
  for (const [name, addr] of Object.entries(VAULTS)) {
    const vault = await ethers.getContractAt("StableOptVaultV2", addr);
    const total = await vault.totalAssets();
    const buffer = await vault.bufferBalance();
    const supply = await vault.totalSupply();
    const price = await vault.sharePrice();
    const aave = await vault.protocolAllocations(1);
    const moon = await vault.protocolAllocations(2);
    console.log(name + ":");
    console.log("  totalAssets:", Number(total) / 1e6);
    console.log("  buffer:", Number(buffer) / 1e6);
    console.log("  totalSupply:", Number(supply) / 1e6);
    console.log("  sharePrice:", Number(price) / 1e6);
    console.log("  aave:", Number(aave) / 1e6);
    console.log("  moonwell:", Number(moon) / 1e6);
  }
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
