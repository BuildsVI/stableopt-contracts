/**
 * Deploy MorphoLenderWrapper (Protocol ID 7) and PendlePTWrapper (Protocol ID 8)
 * on Ethereum mainnet, then configure them on all 3 ETH V2 vaults.
 *
 * Pendle market: PT-superUSDC-30APR2026
 *   Market:  0x3d83a85e0b0fe9cc116a4efc61bb29cb29c3cb9a
 *   PT:      0x5d99ff7bcd32c432cbc07fbb0a593ef4cc9d019d
 *   Expiry:  2026-04-30 (active, ~35 days remaining)
 *
 * Run: node script/deploy-wrappers-eth.js
 */
import { ethers } from "ethers";
import { readFileSync, writeFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

const ETH_RPC = process.env.ETH_RPC_URL;

const ETH_VAULTS = [
  "0x0000000000000000000000000000000000000000", // Conservative
  "0x0000000000000000000000000000000000000000", // Balanced
  "0x0000000000000000000000000000000000000000", // Aggressive
];
const VAULT_NAMES = ["Conservative", "Balanced", "Aggressive"];
const INTERFACE_ERC4626 = 3;

// PT-superUSDC-30APR2026 — direct successor to matured Jan 2026 market
const PENDLE_MARKET = "0x3d83a85e0b0fe9cc116a4efc61bb29cb29c3cb9a";

const VAULT_ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
  "function protocols(uint8) view returns (address addr, uint8 interfaceType, bool active)",
];
const ERC4626_ABI = [
  "function asset() view returns (address)",
  "function name() view returns (string)",
];
const MORPHO_ABI = [
  "function morphoSupplyShares() view returns (uint256)",
];
const PENDLE_MARKET_ABI = [
  "function isExpired() view returns (bool)",
  "function expiry() view returns (uint256)",
  "function readTokens() view returns (address sy, address pt, address yt)",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function deployWithEstimate(factory, args, label) {
  console.log(`\nEstimating gas for ${label}...`);
  const deployTx = await factory.getDeployTransaction(...args);
  const provider = factory.runner.provider;
  const estimated = await provider.estimateGas(deployTx);
  const gasLimit = (estimated * 15n) / 10n; // +50%
  console.log(`  estimated: ${estimated.toString()}, with buffer: ${gasLimit.toString()}`);

  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice * 2n; // 2x for fast inclusion
  console.log(`  gasPrice: ${ethers.formatUnits(gasPrice, "gwei")} gwei`);

  const contract = await factory.deploy(...args, { gasLimit, gasPrice });
  console.log(`  TX: ${contract.deploymentTransaction().hash}`);
  await contract.waitForDeployment();
  const addr = await contract.getAddress();
  console.log(`  ✅ ${label} deployed: ${addr}`);
  return { contract, addr };
}

async function configureProtocol(vaults, vaultNames, signer, protocolId, addr, label) {
  console.log(`\nConfiguring Protocol ID ${protocolId} (${label}) on ETH vaults...`);
  const provider = signer.provider;
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice * 2n;

  for (let i = 0; i < vaults.length; i++) {
    const vault = new ethers.Contract(vaults[i], VAULT_ABI, signer);
    console.log(`\n  [${vaultNames[i]}] ${vaults[i]}`);
    try {
      const tx = await vault.configureProtocol(protocolId, addr, INTERFACE_ERC4626, {
        gasLimit: 150000,
        gasPrice,
      });
      console.log(`  TX: ${tx.hash}`);
      const receipt = await tx.wait();
      console.log(`  ✅ Block: ${receipt.blockNumber}`);
    } catch (e) {
      console.log(`  ❌ Error: ${e.message.slice(0, 120)}`);
    }
    await sleep(2000);
  }
}

async function main() {
  const provider = new ethers.JsonRpcProvider(ETH_RPC);
  const signer = new ethers.Wallet(process.env.PRIVATE_KEY, provider);
  const network = await provider.getNetwork();
  console.log(`Network: ${network.name} (chainId: ${network.chainId})`);
  console.log(`Deployer: ${signer.address}`);
  const bal = await provider.getBalance(signer.address);
  console.log(`Balance: ${ethers.formatEther(bal)} ETH`);

  // ─── Pre-flight: verify Pendle market is still active ─────────────────────
  console.log("\n=== Pre-flight checks ===");
  const market = new ethers.Contract(PENDLE_MARKET, PENDLE_MARKET_ABI, provider);
  const [isExpired, expiry, tokens] = await Promise.all([
    market.isExpired(),
    market.expiry(),
    market.readTokens(),
  ]);
  const expiryDate = new Date(Number(expiry) * 1000).toISOString().split("T")[0];
  console.log(`Pendle market ${PENDLE_MARKET}:`);
  console.log(`  SY: ${tokens.sy}`);
  console.log(`  PT: ${tokens.pt}`);
  console.log(`  YT: ${tokens.yt}`);
  console.log(`  Expiry: ${expiryDate}`);
  console.log(`  isExpired: ${isExpired}`);
  if (isExpired) {
    console.log("❌ Market is expired! Aborting — need an active market.");
    process.exit(1);
  }
  console.log("✅ Pendle market is active");

  // ─── Deploy MorphoLenderWrapper ────────────────────────────────────────────
  console.log("\n=== Deploying MorphoLenderWrapper (Protocol ID 7) ===");
  const morphoArtifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/wrappers/MorphoLenderWrapper.sol/MorphoLenderWrapper.json")
  );
  const morphoFactory = new ethers.ContractFactory(morphoArtifact.abi, morphoArtifact.bytecode, signer);
  const { addr: morphoAddr } = await deployWithEstimate(morphoFactory, [], "MorphoLenderWrapper");
  await sleep(5000);

  // Verify MorphoLenderWrapper
  const morphoWrapper = new ethers.Contract(morphoAddr, ERC4626_ABI, provider);
  const [morphoAsset, morphoName] = await Promise.all([
    morphoWrapper.asset(),
    morphoWrapper.name(),
  ]);
  console.log(`  asset(): ${morphoAsset}`);
  console.log(`  name(): ${morphoName}`);

  // ─── Deploy PendlePTWrapper ────────────────────────────────────────────────
  console.log("\n=== Deploying PendlePTWrapper (Protocol ID 8) ===");
  const pendleArtifact = JSON.parse(
    readFileSync("./artifacts/contracts/src/wrappers/PendlePTWrapper.sol/PendlePTWrapper.json")
  );
  const pendleFactory = new ethers.ContractFactory(pendleArtifact.abi, pendleArtifact.bytecode, signer);
  const { addr: pendleAddr } = await deployWithEstimate(pendleFactory, [PENDLE_MARKET], "PendlePTWrapper");
  await sleep(5000);

  // Verify PendlePTWrapper
  const pendleWrapper = new ethers.Contract(pendleAddr, ERC4626_ABI, provider);
  const [pendleAsset, pendleName] = await Promise.all([
    pendleWrapper.asset(),
    pendleWrapper.name(),
  ]);
  console.log(`  asset(): ${pendleAsset}`);
  console.log(`  name(): ${pendleName}`);

  // ─── Configure Protocol IDs 7 & 8 on all 3 ETH vaults ────────────────────
  await configureProtocol(ETH_VAULTS, VAULT_NAMES, signer, 7, morphoAddr, "Morpho mTBILL Lender");
  await configureProtocol(ETH_VAULTS, VAULT_NAMES, signer, 8, pendleAddr, "Pendle PT Wrapper");

  // ─── Summary ──────────────────────────────────────────────────────────────
  console.log("\n=== Deployment Summary ===");
  console.log(`MorphoLenderWrapper (Protocol ID 7): ${morphoAddr}`);
  console.log(`  Morpho Blue mTBILL/USDC lending market`);
  console.log(`  Market: 0x3924d0c6a624892fd2f26e1f920c30a1ccd010cc3af03e1e0678a3760aebee7a`);
  console.log(`PendlePTWrapper (Protocol ID 8):    ${pendleAddr}`);
  console.log(`  Market: PT-superUSDC-30APR2026`);
  console.log(`  Market addr: ${PENDLE_MARKET}`);
  console.log(`  PT addr: ${tokens.pt}`);
  console.log(`  Expiry: ${expiryDate}`);
  console.log("\nNext: verify on Etherscan:");
  console.log(`  npx hardhat verify --network ethereum ${morphoAddr}`);
  console.log(`  npx hardhat verify --network ethereum ${pendleAddr} "${PENDLE_MARKET}"`);

  // Save deployment info
  const deployInfo = {
    timestamp: new Date().toISOString(),
    network: "ethereum",
    deployer: signer.address,
    morphoLenderWrapper: {
      address: morphoAddr,
      protocolId: 7,
      market: "mTBILL/USDC Morpho Blue",
      marketId: "0x3924d0c6a624892fd2f26e1f920c30a1ccd010cc3af03e1e0678a3760aebee7a",
    },
    pendlePTWrapper: {
      address: pendleAddr,
      protocolId: 8,
      market: "PT-superUSDC-30APR2026",
      marketAddr: PENDLE_MARKET,
      ptAddr: tokens.pt,
      expiry: expiryDate,
    },
    configuredVaults: ETH_VAULTS,
  };
  writeFileSync("./deployments/ethereum-wrappers.json", JSON.stringify(deployInfo, null, 2));
  console.log("\n✅ Saved deployment info to deployments/ethereum-wrappers.json");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
