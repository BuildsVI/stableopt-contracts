/**
 * deploy-locked-sleeve.js
 *
 * Deploys LockedSleeveManager.sol to Ethereum mainnet and configures the
 * Curve pool for USDC <-> apxUSD swaps.
 *
 * Pre-flight:
 *   1. Confirm the USDC/apxUSD Curve pool address and coin indices.
 *      - Find on https://curve.fi/#/ethereum/pools or https://curve.finance/dex/
 *      - Set CURVE_POOL, CURVE_USDC_IDX, CURVE_APXUSD_IDX below.
 *   2. Confirm apyUSD vault address is still correct.
 *   3. Ensure deployer has ETH for gas (~0.05 ETH safe).
 *
 * Post-deploy:
 *   - Add LOCKED_SLEEVE_MANAGER_ETH=<address> to .env (and Railway env)
 *   - Verify: npx hardhat verify --network ethereum <address>
 *
 * Run: node script/deploy-locked-sleeve.js
 *      node script/deploy-locked-sleeve.js --dry-run  (shows config, no deploy)
 */

import { ethers }   from "ethers";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const DRY_RUN = process.argv.includes("--dry-run");

const ETH_RPC = process.env.ETH_RPC_URL;

// ─── Curve pool configuration ─────────────────────────────────────────────────
// ⚠️  MUST verify these before deploying. These are placeholders.
const CURVE_POOL        = process.env.CURVE_APXUSD_POOL ?? ethers.ZeroAddress;
const CURVE_USDC_IDX   = parseInt(process.env.CURVE_USDC_IDX   ?? "0");
const CURVE_APXUSD_IDX = parseInt(process.env.CURVE_APXUSD_IDX ?? "1");

// Known token addresses
const USDC   = "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48";
const APXUSD = "0x98A878b1Cd98131B271883B390f68D2c90674665";
const APYUSD = "0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A";

const MANAGER_ABI = [
  "function setCurvePool(address pool, int128 usdcIdx, int128 apxusdIdx) external",
  "function curvePool() view returns (address)",
  "function maxSlippageBps() view returns (uint256)",
  "function owner() view returns (address)",
];

const CURVE_ABI = [
  "function coins(uint256 i) view returns (address)",
  "function get_dy(int128 i, int128 j, uint256 dx) view returns (uint256)",
];

async function main() {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║    deploy-locked-sleeve.js — LockedSleeveManager    ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"}\n`);

  const provider = new ethers.JsonRpcProvider(ETH_RPC, null, { batchMaxCount: 1 });
  const signer   = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY, provider) : null;
  const deployer = signer ? await signer.getAddress() : "(dry-run)";
  const bn       = await provider.getBlockNumber();

  console.log(`Deployer: ${deployer}`);
  console.log(`Ethereum: block #${bn}\n`);

  // ─── Pre-flight: Curve pool check ─────────────────────────────────────────
  console.log("─── Pre-flight: Curve pool check ─────────────────────────────────────────");
  if (CURVE_POOL === ethers.ZeroAddress) {
    console.log("❌ CURVE_APXUSD_POOL env var not set — cannot configure pool.");
    console.log("   Find the USDC/apxUSD Curve pool and set:");
    console.log("   CURVE_APXUSD_POOL=<pool_address>");
    console.log("   CURVE_USDC_IDX=<usdc_coin_index>  (usually 0)");
    console.log("   CURVE_APXUSD_IDX=<apxusd_coin_index>  (usually 1)");
    if (!DRY_RUN) {
      console.log("\nAbort: pool not set. Use --dry-run to preview without aborting.");
      process.exit(1);
    }
  } else {
    try {
      const curvePool = new ethers.Contract(CURVE_POOL, CURVE_ABI, provider);
      const [coin0, coin1] = await Promise.all([
        curvePool.coins(CURVE_USDC_IDX).catch(() => "?"),
        curvePool.coins(CURVE_APXUSD_IDX).catch(() => "?"),
      ]);
      console.log(`Pool: ${CURVE_POOL}`);
      console.log(`  coin[${CURVE_USDC_IDX}]: ${coin0} ${coin0.toLowerCase() === USDC.toLowerCase() ? "✅ USDC" : "⚠️ NOT USDC"}`);
      console.log(`  coin[${CURVE_APXUSD_IDX}]: ${coin1} ${coin1.toLowerCase() === APXUSD.toLowerCase() ? "✅ apxUSD" : "⚠️ NOT apxUSD"}`);

      // Test swap quote: $100 USDC → apxUSD
      const testUsdc = 100_000_000n; // $100
      const testOut  = await curvePool.get_dy(CURVE_USDC_IDX, CURVE_APXUSD_IDX, testUsdc).catch(() => 0n);
      console.log(`  Quote: $100 USDC → ${(Number(testOut) / 1e18).toFixed(4)} apxUSD (${testOut > 0n ? "✅" : "❌ zero — pool may be empty"})`);
    } catch (e) {
      console.log(`  ❌ Pool check error: ${e.message.slice(0, 80)}`);
    }
  }

  console.log("\n─── Deploy ───────────────────────────────────────────────────────────────");

  if (DRY_RUN) {
    console.log("[DRY RUN] Would deploy LockedSleeveManager.sol");
    console.log(`[DRY RUN] Would call setCurvePool(${CURVE_POOL}, ${CURVE_USDC_IDX}, ${CURVE_APXUSD_IDX})`);
    console.log("[DRY RUN] No transactions sent.");
    return;
  }

  if (!signer) throw new Error("PRIVATE_KEY not set in .env");

  const artifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/LockedSleeveManager.sol/LockedSleeveManager.json")
  );
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);

  const feeData  = await provider.getFeeData();
  const gasPrice = feeData.gasPrice * 2n;
  const estimated = await provider.estimateGas(await factory.getDeployTransaction());
  const gasLimit  = (estimated * 15n) / 10n;

  console.log(`  gasLimit: ${gasLimit}  gasPrice: ${ethers.formatUnits(gasPrice, "gwei")} gwei`);

  const contract = await factory.deploy({ gasLimit, gasPrice });
  const txHash   = contract.deploymentTransaction().hash;
  console.log(`  TX: ${txHash}`);
  await contract.waitForDeployment();
  const managerAddr = await contract.getAddress();
  console.log(`  ✅ LockedSleeveManager deployed: ${managerAddr}`);

  // ─── Configure Curve pool ─────────────────────────────────────────────────
  if (CURVE_POOL !== ethers.ZeroAddress) {
    console.log("\n─── Configuring Curve pool ──────────────────────────────────────────────");
    const mgr = new ethers.Contract(managerAddr, MANAGER_ABI, signer);
    const tx  = await mgr.setCurvePool(CURVE_POOL, CURVE_USDC_IDX, CURVE_APXUSD_IDX, {
      gasLimit: 300_000, gasPrice,
    });
    console.log(`  TX: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`  ✅ Curve pool set in block ${receipt.blockNumber}`);

    const poolSet = await mgr.curvePool();
    console.log(`  Verified: curvePool() = ${poolSet}`);
  } else {
    console.log("\n⚠️  Curve pool NOT configured — call setCurvePool() manually before users can deposit.");
  }

  // ─── Save deployment info ─────────────────────────────────────────────────
  const info = {
    timestamp:       new Date().toISOString(),
    network:         "ethereum",
    deployer,
    lockedSleeveManager: {
      address:        managerAddr,
      deployTx:       txHash,
      curvePool:      CURVE_POOL,
      curveUsdcIdx:   CURVE_USDC_IDX,
      curveApxusdIdx: CURVE_APXUSD_IDX,
      usdc:           USDC,
      apxusd:         APXUSD,
      apyusd:         APYUSD,
    },
  };
  writeFileSync("./deployments/ethereum-locked-sleeve.json", JSON.stringify(info, null, 2));
  console.log("\n✅ Saved to deployments/ethereum-locked-sleeve.json");

  console.log("\n─── Next steps ───────────────────────────────────────────────────────────");
  console.log(`1. Add to .env:  LOCKED_SLEEVE_MANAGER_ETH=${managerAddr}`);
  console.log(`2. Add to Railway env: LOCKED_SLEEVE_MANAGER_ETH=${managerAddr}`);
  console.log(`3. Verify:  npx hardhat verify --network ethereum ${managerAddr}`);
  console.log(`4. Restart engine and bot to pick up new env var.`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
