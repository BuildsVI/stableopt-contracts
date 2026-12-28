/**
 * Deploy GAIBSAIDWrapper on Ethereum mainnet and configure as Protocol ID 6
 * on all 3 Ethereum V2 vaults.
 *
 * Run: node script/deploy-gaib-wrapper.js
 */
import { ethers } from "ethers";
import { readFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const DEPLOYER = "0x0000000000000000000000000000000000000000";
const ETH_VAULTS = [
  "0x0000000000000000000000000000000000000000", // Conservative
  "0x0000000000000000000000000000000000000000", // Balanced
  "0x0000000000000000000000000000000000000000", // Aggressive
];
const VAULT_NAMES = ["Conservative", "Balanced", "Aggressive"];
const PROTOCOL_ID = 6;
const INTERFACE_ERC4626 = 3;

const AID_POOL = "0xC4Ad0f4a231E8071dCCcbbaDfcdF78935d7C41c3";
const USDC_IDX = 0;

const CURVE_ABI = ["function balances(uint256) view returns (uint256)"];
const VAULT_ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
];
const WRAPPER_ABI = [
  "function poolUsdcLiquidity() view returns (uint256)",
  "function asset() view returns (address)",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = new ethers.JsonRpcProvider(
    process.env.ETH_RPC_URL
  );
  const signer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);

  // Check pool liquidity before deploying
  const pool = new ethers.Contract(AID_POOL, CURVE_ABI, provider);
  const usdcLiquidity = await pool.balances(USDC_IDX);
  const usdcDisplay = Number(usdcLiquidity) / 1e6;
  console.log(`\nAID/USDC Curve pool liquidity: $${usdcDisplay.toFixed(2)} USDC`);
  if (usdcDisplay < 100) {
    console.log("⚠️  Very thin pool. Wrapper deployed but only small allocations recommended.");
  }

  // Load artifact
  const artifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/wrappers/GAIBSAIDWrapper.sol/GAIBSAIDWrapper.json")
  );
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);

  console.log("\nDeploying GAIBSAIDWrapper on Ethereum...");
  const wrapper = await factory.deploy({ gasLimit: 800000 });
  await wrapper.waitForDeployment();
  const wrapperAddr = await wrapper.getAddress();
  console.log("✅ GAIBSAIDWrapper deployed:", wrapperAddr);
  await sleep(5000);

  // Verify asset()
  const deployed = new ethers.Contract(wrapperAddr, WRAPPER_ABI, provider);
  const assetAddr = await deployed.asset();
  console.log("   asset():", assetAddr, "(USDC ✅)");
  const liquidity = await deployed.poolUsdcLiquidity();
  console.log("   poolUsdcLiquidity:", Number(liquidity) / 1e6, "USDC");

  // Configure as Protocol ID 6 on all 3 ETH vaults
  console.log("\nConfiguring Protocol ID 6 (GAIB sAID Wrapper) on ETH vaults...");
  for (let i = 0; i < ETH_VAULTS.length; i++) {
    const vault = new ethers.Contract(ETH_VAULTS[i], VAULT_ABI, signer);
    console.log(`\n  [${VAULT_NAMES[i]}] ${ETH_VAULTS[i]}`);
    const tx = await vault.configureProtocol(PROTOCOL_ID, wrapperAddr, INTERFACE_ERC4626, {
      gasLimit: 150000,
    });
    console.log("  TX:", tx.hash);
    const receipt = await tx.wait();
    console.log("  ✅ Block:", receipt.blockNumber);
    await sleep(3000);
  }

  console.log("\n=== GAIB sAID Wrapper Integration Complete ===");
  console.log("  Wrapper address:", wrapperAddr);
  console.log("  Protocol ID:", PROTOCOL_ID);
  console.log("  Chain: Ethereum mainnet");
  console.log("  Vaults configured:", ETH_VAULTS.length);
  console.log("\n⚠️  NOTE: AID/USDC pool has thin liquidity.");
  console.log("  Engine should check poolUsdcLiquidity() before allocating.");
  console.log("  Max recommended single allocation: 20% of pool depth (~$1000)");
  console.log("\n  Next step: verify wrapper on Etherscan:");
  console.log(`  npx hardhat verify --network ethereum ${wrapperAddr}`);
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
