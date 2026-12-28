/**
 * deploy-sky-adapter.js
 *
 * Deploys SkySavingsAdapter.sol (Protocol ID 11) to Ethereum mainnet.
 * Configures it in all 3 Ethereum V2 vaults (Conservative, Balanced, Aggressive).
 *
 * No external env vars needed — all addresses are hardcoded constants in the contract.
 *
 * Run: node script/deploy-sky-adapter.js
 *      node script/deploy-sky-adapter.js --dry-run
 */

import { ethers }   from "ethers";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const DRY_RUN = process.argv.includes("--dry-run");
const ETH_RPC = process.env.ETH_RPC_URL;

const PROTOCOL_ID       = 11;
const INTERFACE_ERC4626 = 3;

const VAULTS = {
  conservative: "0x0000000000000000000000000000000000000000",
  balanced:     "0x0000000000000000000000000000000000000000",
  aggressive:   "0x0000000000000000000000000000000000000000",
};

const ADAPTER_ABI = [
  "function totalAssets() view returns (uint256)",
  "function getCurrentApyBps() view returns (uint256)",
  "function maxSlippageBps() view returns (uint256)",
  "function owner() view returns (address)",
  "function asset() view returns (address)",
  "function convertToAssets(uint256) view returns (uint256)",
];

const VAULT_ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
  "function protocols(uint8) view returns (address target, uint8 interfaceType, bool approved)",
  "function engine() view returns (address)",
];

const SUSDS_ABI = [
  "function ssr() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
];
const SUSDS_ADDR = "0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD";

async function main() {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║  deploy-sky-adapter.js — Protocol ID 11 (sUSDS)    ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN" : "LIVE"}\n`);

  const provider = new ethers.JsonRpcProvider(ETH_RPC, null, { batchMaxCount: 1 });
  const signer   = process.env.PRIVATE_KEY ? new ethers.Wallet(process.env.PRIVATE_KEY, provider) : null;
  const deployer = signer ? await signer.getAddress() : "(dry-run)";
  const bn       = await provider.getBlockNumber();
  const feeData  = await provider.getFeeData();

  console.log(`Deployer: ${deployer}`);
  console.log(`Block: ${bn}`);
  console.log(`Gas price: ${ethers.formatUnits(feeData.gasPrice, "gwei")} gwei\n`);

  // Pre-flight: verify sUSDS
  console.log("─── Pre-flight checks ────────────────────────────────────────────────");
  const susds = new ethers.Contract(SUSDS_ADDR, SUSDS_ABI, provider);
  const [ssr, susdsAssets] = await Promise.all([
    susds.ssr().catch(() => 0n),
    susds.totalAssets().catch(() => 0n),
  ]);
  const RAY = 1n * 10n ** 27n;
  const SECS_PER_YEAR = 31_557_600n;
  const apyBps = ssr > RAY ? (ssr - RAY) * SECS_PER_YEAR * 10000n / RAY : 0n;
  console.log(`  sUSDS vault: ${SUSDS_ADDR}`);
  console.log(`  SSR: ${ssr.toString().slice(0,20)}...`);
  console.log(`  APY from SSR: ~${(Number(apyBps)/100).toFixed(2)}%`);
  console.log(`  TVL: $${(Number(susdsAssets)/1e18).toFixed(0)} USDS`);

  if (DRY_RUN) {
    console.log("\n[DRY RUN] Would deploy SkySavingsAdapter");
    console.log(`[DRY RUN] Would call configureProtocol(11, adapter, 3) on:`);
    for (const [tier, addr] of Object.entries(VAULTS)) {
      console.log(`  ${tier}: ${addr}`);
    }
    return;
  }

  if (!signer) throw new Error("PRIVATE_KEY not set in .env");

  const gasPrice = feeData.gasPrice * 2n;

  // Deploy adapter
  console.log("\n─── Deploying SkySavingsAdapter ─────────────────────────────────────");
  const artifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/adapters/SkySavingsAdapter.sol/SkySavingsAdapter.json")
  );
  const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, signer);
  const estimated = await provider.estimateGas(await factory.getDeployTransaction()).catch(() => 800_000n);
  const gasLimit = (estimated * 15n) / 10n;

  console.log(`  gasLimit: ${gasLimit}  gasPrice: ${ethers.formatUnits(gasPrice, "gwei")} gwei`);

  const contract = await factory.deploy({ gasLimit, gasPrice });
  const deployTxHash = contract.deploymentTransaction().hash;
  console.log(`  TX: ${deployTxHash}`);
  await contract.waitForDeployment();
  const adapterAddr = await contract.getAddress();
  console.log(`  ✅ SkySavingsAdapter deployed: ${adapterAddr}`);

  // Verify adapter
  const adapter = new ethers.Contract(adapterAddr, ADAPTER_ABI, provider);
  const [apyRead, assetRead, taRead] = await Promise.all([
    adapter.getCurrentApyBps().catch(() => 0n),
    adapter.asset().catch(() => "?"),
    adapter.totalAssets().catch(() => 0n),
  ]);
  console.log(`  APY (live): ${(Number(apyRead)/100).toFixed(2)}%`);
  console.log(`  asset(): ${assetRead}`);
  console.log(`  totalAssets(): ${Number(taRead)/1e6} USDC`);

  // Configure all 3 ETH vaults
  console.log("\n─── Configuring Protocol 11 in all Ethereum vaults ─────────────────");
  const configTxHashes = {};

  for (const [tier, vaultAddr] of Object.entries(VAULTS)) {
    const vault = new ethers.Contract(vaultAddr, VAULT_ABI, signer);
    console.log(`\n  ${tier} (${vaultAddr}):`);

    const tx = await vault.configureProtocol(PROTOCOL_ID, adapterAddr, INTERFACE_ERC4626, {
      gasLimit: 250_000, gasPrice,
    });
    console.log(`    TX: ${tx.hash}`);
    const receipt = await tx.wait();
    console.log(`    ✅ Block ${receipt.blockNumber}`);
    configTxHashes[tier] = tx.hash;

    // Verify
    const cfg = await vault.protocols(PROTOCOL_ID);
    console.log(`    Verified: protocols(11) target=${cfg.target} approved=${cfg.approved}`);
  }

  // Save deployment info
  const info = {
    timestamp: new Date().toISOString(),
    network:   "ethereum",
    deployer,
    skyAdapter: {
      address:       adapterAddr,
      deployTx:      deployTxHash,
      protocolId:    PROTOCOL_ID,
      interfaceType: INTERFACE_ERC4626,
      susds:         SUSDS_ADDR,
      apyBpsAtDeploy: Number(apyRead),
    },
    configuredVaults: configTxHashes,
  };
  writeFileSync("./deployments/ethereum-sky-adapter.json", JSON.stringify(info, null, 2));
  console.log("\n✅ Saved to deployments/ethereum-sky-adapter.json");

  console.log("\n─── Next steps ──────────────────────────────────────────────────────");
  console.log(`1. Add to .env:  SKY_SAVINGS_ADAPTER_ETH=${adapterAddr}`);
  console.log(`2. Add to Railway env: SKY_SAVINGS_ADAPTER_ETH=${adapterAddr}`);
  console.log(`3. Verify: npx hardhat verify --network ethereum ${adapterAddr}`);
  console.log(`4. Restart engine to include Protocol ID 11 in allocation targets.`);
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
