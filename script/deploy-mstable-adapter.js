/**
 * deploy-mstable-adapter.js
 *
 * Deploys MStablePendleSUSDeAdapter.sol to Ethereum mainnet as Protocol ID 10,
 * then configures it in the Aggressive vault.
 *
 * Pre-flight:
 *   1. Find the USDC/USDe Curve pool (use https://curve.finance/dex/?chain=ethereum).
 *      Set CURVE_USDE_POOL, CURVE_USDC_IDX, CURVE_USDE_IDX below.
 *   2. Find the mStable mPT-sUSDe vault address (ERC-4626, sUSDe as underlying).
 *      Set MSTABLE_MPT_VAULT below. Check https://mstable.app or mStable docs.
 *   3. Ensure the Aggressive ETH vault is live and engine wallet = vault engine.
 *
 * Post-deploy:
 *   - Add MSTABLE_ADAPTER_ETH=<address> to .env and Railway env
 *   - Verify: npx hardhat verify --network ethereum <address>
 *
 * Run: node script/deploy-mstable-adapter.js
 *      node script/deploy-mstable-adapter.js --dry-run
 */

import { ethers }   from "ethers";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const DRY_RUN = process.argv.includes("--dry-run");

const ETH_RPC = process.env.ETH_RPC_URL;

// ─── Configuration ────────────────────────────────────────────────────────────
// ⚠️ MUST verify these before deploying.
const CURVE_USDE_POOL  = process.env.CURVE_USDE_POOL  ?? ethers.ZeroAddress;
const CURVE_USDC_IDX   = parseInt(process.env.CURVE_USDC_IDX ?? "0");
const CURVE_USDE_IDX   = parseInt(process.env.CURVE_USDE_IDX ?? "1");
const MSTABLE_MPT_VAULT = process.env.MSTABLE_MPT_VAULT ?? ethers.ZeroAddress;

const AGGRESSIVE_ETH_VAULT = "0x0000000000000000000000000000000000000000";
const PROTOCOL_ID           = 10;
const INTERFACE_ERC4626     = 3;

const SUSDE = "0x9D39A5DE30e57443BfF2A8307A4256c8797A3497";
const USDE  = "0x4c9EDD5852cd905f086C759E8383e09bff1E68B3";
const USDC  = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";

const ADAPTER_ABI = [
  "function setCurvePool(address pool, int128 usdcIdx, int128 usdeIdx) external",
  "function setMptVault(address vault) external",
  "function curvePool() view returns (address)",
  "function mptVault() view returns (address)",
  "function totalAssets() view returns (uint256)",
  "function asset() view returns (address)",
];

const VAULT_ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
  "function protocols(uint8) view returns (address target, uint8 interfaceType, bool approved)",
];

const CURVE_ABI = [
  "function coins(uint256 i) view returns (address)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
];

const ERC4626_ABI = [
  "function asset() view returns (address)",
  "function totalAssets() view returns (uint256)",
];

async function main() {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║  deploy-mstable-adapter.js — Protocol ID 10         ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"}\n`);

  const provider = new ethers.JsonRpcProvider(ETH_RPC, null, { batchMaxCount: 1 });
  const signer   = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY, provider) : null;
  const deployer = signer ? await signer.getAddress() : "(dry-run)";
  const bn       = await provider.getBlockNumber();
  console.log(`Deployer: ${deployer}\nEthereum: block #${bn}\n`);

  // ─── Pre-flight checks ────────────────────────────────────────────────────
  console.log("─── Pre-flight ──────────────────────────────────────────────────────────");
  let canDeploy = true;

  if (CURVE_USDE_POOL === ethers.ZeroAddress) {
    console.log("❌ CURVE_USDE_POOL not set — need USDC/USDe Curve pool address");
    canDeploy = false;
  } else {
    const pool = new ethers.Contract(CURVE_USDE_POOL, CURVE_ABI, provider);
    const [c0, c1] = await Promise.all([
      pool.coins(CURVE_USDC_IDX).catch(() => "?"),
      pool.coins(CURVE_USDE_IDX).catch(() => "?"),
    ]);
    console.log(`Curve pool: ${CURVE_USDE_POOL}`);
    console.log(`  coin[${CURVE_USDC_IDX}]: ${c0} ${c0.toLowerCase() === USDC.toLowerCase() ? "✅ USDC" : "⚠️ NOT USDC"}`);
    console.log(`  coin[${CURVE_USDE_IDX}]: ${c1} ${c1.toLowerCase() === USDE.toLowerCase() ? "✅ USDe" : "⚠️ NOT USDe"}`);
    const quote = await pool.get_dy(CURVE_USDC_IDX, CURVE_USDE_IDX, 100_000_000n).catch(() => 0n);
    console.log(`  $100 USDC → ${(Number(quote) / 1e18).toFixed(4)} USDe ${quote > 0n ? "✅" : "❌"}`);
  }

  if (MSTABLE_MPT_VAULT === ethers.ZeroAddress) {
    console.log("❌ MSTABLE_MPT_VAULT not set — need mStable mPT-sUSDe vault address");
    canDeploy = false;
  } else {
    const vault = new ethers.Contract(MSTABLE_MPT_VAULT, ERC4626_ABI, provider);
    const [asset, tvl] = await Promise.all([
      vault.asset().catch(() => "?"),
      vault.totalAssets().catch(() => 0n),
    ]);
    console.log(`mPT-sUSDe vault: ${MSTABLE_MPT_VAULT}`);
    console.log(`  asset(): ${asset} ${asset.toLowerCase() === SUSDE.toLowerCase() ? "✅ sUSDe" : "⚠️ NOT sUSDe"}`);
    console.log(`  TVL: $${(Number(tvl) / 1e18).toFixed(2)} sUSDe`);
  }

  if (!canDeploy && !DRY_RUN) {
    console.log("\n❌ Pre-flight failed — aborting. Use --dry-run to preview.");
    process.exit(1);
  }

  if (DRY_RUN) {
    console.log("\n[DRY RUN] Would deploy MStablePendleSUSDeAdapter");
    console.log(`[DRY RUN] Would call setCurvePool(${CURVE_USDE_POOL}, ${CURVE_USDC_IDX}, ${CURVE_USDE_IDX})`);
    console.log(`[DRY RUN] Would call setMptVault(${MSTABLE_MPT_VAULT})`);
    console.log(`[DRY RUN] Would call configureProtocol(10, adapter, 3) on ${AGGRESSIVE_ETH_VAULT}`);
    return;
  }

  if (!signer) throw new Error("PRIVATE_KEY not set in .env");

  // ─── Deploy adapter ───────────────────────────────────────────────────────
  console.log("\n─── Deploying MStablePendleSUSDeAdapter ─────────────────────────────────");
  const artifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/adapters/MStablePendleSUSDeAdapter.sol/MStablePendleSUSDeAdapter.json")
  );
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice * 2n;
  const estimated = await provider.estimateGas(await factory.getDeployTransaction());
  const gasLimit  = (estimated * 15n) / 10n;

  const contract = await factory.deploy({ gasLimit, gasPrice });
  console.log(`  TX: ${contract.deploymentTransaction().hash}`);
  await contract.waitForDeployment();
  const adapterAddr = await contract.getAddress();
  console.log(`  ✅ MStablePendleSUSDeAdapter deployed: ${adapterAddr}`);

  // ─── Configure adapter ────────────────────────────────────────────────────
  const adapter = new ethers.Contract(adapterAddr, ADAPTER_ABI, signer);

  if (CURVE_USDE_POOL !== ethers.ZeroAddress) {
    console.log("\n─── Setting Curve pool ───────────────────────────────────────────────────");
    const tx = await adapter.setCurvePool(CURVE_USDE_POOL, CURVE_USDC_IDX, CURVE_USDE_IDX, { gasLimit: 300_000, gasPrice });
    await tx.wait();
    console.log(`  ✅ setCurvePool done`);
  }

  if (MSTABLE_MPT_VAULT !== ethers.ZeroAddress) {
    console.log("\n─── Setting mPT vault ────────────────────────────────────────────────────");
    const tx = await adapter.setMptVault(MSTABLE_MPT_VAULT, { gasLimit: 200_000, gasPrice });
    await tx.wait();
    console.log(`  ✅ setMptVault done`);
  }

  // ─── Configure Protocol ID 10 in Aggressive vault ────────────────────────
  console.log("\n─── Configuring Protocol ID 10 in Aggressive vault ──────────────────────");
  const vault = new ethers.Contract(AGGRESSIVE_ETH_VAULT, VAULT_ABI, signer);
  const tx    = await vault.configureProtocol(PROTOCOL_ID, adapterAddr, INTERFACE_ERC4626, {
    gasLimit: 200_000, gasPrice,
  });
  console.log(`  TX: ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`  ✅ Block ${receipt.blockNumber}`);

  // Verify
  const cfg = await vault.protocols(PROTOCOL_ID);
  console.log(`  Verified: protocols(10).target = ${cfg.target} approved=${cfg.approved}`);

  // ─── Save ─────────────────────────────────────────────────────────────────
  const info = {
    timestamp: new Date().toISOString(),
    network:   "ethereum",
    deployer,
    mstableAdapter: {
      address:       adapterAddr,
      protocolId:    PROTOCOL_ID,
      interfaceType: INTERFACE_ERC4626,
      curvePool:     CURVE_USDE_POOL,
      curveUsdcIdx:  CURVE_USDC_IDX,
      curveUsdeIdx:  CURVE_USDE_IDX,
      mptVault:      MSTABLE_MPT_VAULT,
      sUSDe:         SUSDE,
      USDe:          USDE,
    },
    configuredVaults: [AGGRESSIVE_ETH_VAULT],
  };
  writeFileSync("./deployments/ethereum-mstable.json", JSON.stringify(info, null, 2));
  console.log("\n✅ Saved to deployments/ethereum-mstable.json");

  console.log("\n─── Next steps ──────────────────────────────────────────────────────────");
  console.log(`1. Add to .env:  MSTABLE_ADAPTER_ETH=${adapterAddr}`);
  console.log(`2. Add to Railway env: MSTABLE_ADAPTER_ETH=${adapterAddr}`);
  console.log(`3. Verify:  npx hardhat verify --network ethereum ${adapterAddr}`);
  console.log(`4. Engine will include ID10 in targets once adapter returns APY >= 4%.`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
