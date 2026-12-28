/**
 * Deploy ApyxWrapper (Protocol ID 9) on Ethereum mainnet.
 * Then configure it on ETH Balanced and Aggressive vaults only.
 *
 * ⚠️  PRE-FLIGHT REQUIRED before running:
 *   1. Verify a USDC/apxUSD Uniswap V3 pool exists with ≥$500K liquidity.
 *      Find the pool on https://app.uniswap.org/explore/pools and set POOL_FEE below.
 *   2. Confirm apyUSD withdrawal cooldown is acceptable for the vault's liquidity profile.
 *
 * apxUSD: 0x98A878b1Cd98131B271883B390f68D2c90674665
 * apyUSD: 0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A
 *
 * Run: node script/deploy-apyx-wrapper.js
 */
import { ethers }   from "ethers";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const ETH_RPC   = process.env.ETH_RPC_URL;
const APXUSD    = "0x98A878b1Cd98131B271883B390f68D2c90674665";
const APYUSD    = "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A";
const POOL_FEE  = 500; // 0.05% — update to match actual Uniswap V3 pool fee tier

// Configure only Balanced + Aggressive for ETH (Conservative skips ID9 — risk score 72 < 85)
const ETH_VAULTS = [
  { name: "Balanced",   addr: "0x0000000000000000000000000000000000000000" },
  { name: "Aggressive", addr: "0x0000000000000000000000000000000000000000" },
];
const PROTOCOL_ID    = 9;
const INTERFACE_ERC4626 = 3;

const VAULT_ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
];
const ERC4626_ABI = [
  "function asset() view returns (address)",
  "function name() view returns (string)",
];
const UNISWAP_FACTORY = "0x1F98431c8aD98523631AE4a59f267346ea31F984";
const FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address pool)",
];
const POOL_ABI = [
  "function liquidity() view returns (uint128)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];
const USDC = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = new ethers.JsonRpcProvider(ETH_RPC);
  const signer   = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const network  = await provider.getNetwork();
  console.log(`Network: ${network.name} (chainId: ${network.chainId})`);
  console.log(`Deployer: ${signer.address}`);
  const bal = await provider.getBalance(signer.address);
  console.log(`Balance: ${ethers.formatEther(bal)} ETH\n`);

  // ─── Pre-flight: check Uniswap V3 pool exists ─────────────────────────────
  console.log("=== Pre-flight: Checking USDC/apxUSD Uniswap V3 pool ===");
  const factory = new ethers.Contract(UNISWAP_FACTORY, FACTORY_ABI, provider);
  const poolAddr = await factory.getPool(USDC, APXUSD, POOL_FEE);
  if (poolAddr === ethers.ZeroAddress) {
    console.log(`❌ No Uniswap V3 pool found for USDC/apxUSD at fee tier ${POOL_FEE}`);
    console.log("   Try other fee tiers: 100, 500, 3000, 10000");
    console.log("   Or check: https://app.uniswap.org/explore/pools");
    console.log("   Aborting deployment.");
    process.exit(1);
  }
  const pool = new ethers.Contract(poolAddr, POOL_ABI, provider);
  const liq  = await pool.liquidity();
  console.log(`✅ Pool found: ${poolAddr}`);
  console.log(`   Liquidity (in-range): ${liq.toString()}`);
  if (liq === 0n) {
    console.log("⚠️  Pool has zero in-range liquidity — deposits will fail!");
    console.log("   Consider aborting and waiting for liquidity to be added.");
  }

  // ─── Deploy ApyxWrapper ──────────────────────────────────────────────────
  console.log("\n=== Deploying ApyxWrapper (Protocol ID 9) ===");
  const artifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/wrappers/ApyxWrapper.sol/ApyxWrapper.json")
  );
  const factory_ = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);

  const deployTx = await factory_.getDeployTransaction();
  const estimated = await provider.estimateGas(deployTx);
  const gasLimit  = (estimated * 15n) / 10n;
  const feeData   = await provider.getFeeData();
  const gasPrice  = feeData.gasPrice * 2n;
  console.log(`  gasLimit: ${gasLimit}, gasPrice: ${ethers.formatUnits(gasPrice, "gwei")} gwei`);

  const contract = await factory_.deploy({ gasLimit, gasPrice });
  console.log(`  TX: ${contract.deploymentTransaction().hash}`);
  await contract.waitForDeployment();
  const wrapperAddr = await contract.getAddress();
  console.log(`  ✅ ApyxWrapper deployed: ${wrapperAddr}`);
  await sleep(3000);

  // Verify wrapper reports USDC as asset()
  const wrapper = new ethers.Contract(wrapperAddr, ERC4626_ABI, provider);
  const [wAsset, wName] = await Promise.all([wrapper.asset(), wrapper.name()]);
  console.log(`  asset(): ${wAsset}`);
  console.log(`  name():  ${wName}`);
  if (wAsset.toLowerCase() !== USDC.toLowerCase()) {
    console.log("❌ asset() is not USDC — check contract. Aborting configuration.");
    process.exit(1);
  }

  // If fee tier is not 500, update it on-chain
  if (POOL_FEE !== 500) {
    const tx = await contract.setPoolFee(POOL_FEE, { gasLimit: 80000, gasPrice });
    await tx.wait();
    console.log(`  ✅ poolFee set to ${POOL_FEE}`);
  }

  // ─── Configure Protocol ID 9 on Balanced + Aggressive ETH vaults ─────────
  console.log("\n=== Configuring Protocol ID 9 on ETH Balanced + Aggressive vaults ===");
  for (const v of ETH_VAULTS) {
    const vault = new ethers.Contract(v.addr, VAULT_ABI, signer);
    console.log(`\n  [${v.name}] ${v.addr}`);
    try {
      const tx = await vault.configureProtocol(PROTOCOL_ID, wrapperAddr, INTERFACE_ERC4626, {
        gasLimit: 150000, gasPrice,
      });
      console.log(`  TX: ${tx.hash}`);
      const receipt = await tx.wait();
      console.log(`  ✅ Block: ${receipt.blockNumber}`);
    } catch (e) {
      console.log(`  ❌ Error: ${e.message.slice(0, 120)}`);
    }
    await sleep(2000);
  }

  // ─── Summary ──────────────────────────────────────────────────────────────
  console.log("\n=== Deployment Summary ===");
  console.log(`ApyxWrapper (Protocol ID 9): ${wrapperAddr}`);
  console.log(`  Uniswap V3 pool fee: ${POOL_FEE} (${POOL_FEE / 10000}%)`);
  console.log(`  apxUSD: ${APXUSD}`);
  console.log(`  apyUSD: ${APYUSD}`);
  console.log("\nNext: verify on Etherscan:");
  console.log(`  npx hardhat verify --network ethereum ${wrapperAddr}`);

  const deployInfo = {
    timestamp:    new Date().toISOString(),
    network:      "ethereum",
    deployer:     signer.address,
    apyxWrapper: {
      address:    wrapperAddr,
      protocolId: PROTOCOL_ID,
      apxUsd:     APXUSD,
      apyUsd:     APYUSD,
      poolFee:    POOL_FEE,
      poolAddr,
    },
    configuredVaults: ETH_VAULTS.map(v => v.addr),
  };
  writeFileSync("./deployments/ethereum-apyx.json", JSON.stringify(deployInfo, null, 2));
  console.log("✅ Saved to deployments/ethereum-apyx.json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
