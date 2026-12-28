/**
 * configure-morpho-base.js
 *
 * Queries the Morpho Blue API for active USDC lending markets on Base,
 * selects the most liquid one, and calls configureMorphoMarket() on all
 * 3 Base V2 vaults (Conservative / Balanced / Aggressive).
 *
 * After running, the engine will be able to deposit to Morpho Blue on Base
 * without the "Morpho not set" simulation revert.
 *
 * Usage:
 *   node script/configure-morpho-base.js          (live)
 *   node script/configure-morpho-base.js --dry-run (shows selected market, no txs)
 *
 * Prereq: PRIVATE_KEY in .env  (must be vault owner)
 */

import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const DRY_RUN = process.argv.includes("--dry-run");

// ─── Constants ────────────────────────────────────────────────────────────────

const MORPHO_BLUE_BASE  = "0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb";
const USDC_BASE         = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const BASE_RPC          = "https://mainnet.base.org";
const BASE_CHAIN_ID     = 8453;

const BASE_VAULTS = {
  conservative: "0x0000000000000000000000000000000000000000",
  balanced:     "0x0000000000000000000000000000000000000000",
  aggressive:   "0x0000000000000000000000000000000000000000",
};

// Morpho Blue USDC markets on Base — ranked by supply TVL as of 2026-05.
// Source: https://blue-api.morpho.org/graphql (markets where loanToken=USDC,chainId=8453)
// We hardcode the top-liquidity markets as fallback; the script also queries live.
const KNOWN_USDC_MARKETS = [
  {
    name: "wstETH/USDC (86%)",
    loanToken:       "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", // USDC
    collateralToken: "0xc1CBa3fCea344f92D9239c08C0568f6F2F0ee452", // wstETH
    oracle:          "0xFEa2D58cEfCf9d5F2d468cB61359d9341d850097",
    irm:             "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv:            860000000000000000n, // 86%
  },
  {
    name: "cbETH/USDC (86%)",
    loanToken:       "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0x2Ae3F1Ec7F1F5012CFEab0185bfc7aa3cf0DEc22", // cbETH
    oracle:          "0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428",
    irm:             "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv:            860000000000000000n, // 86%
  },
  {
    name: "WETH/USDC (86%)",
    loanToken:       "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    collateralToken: "0x4200000000000000000000000000000000000006", // WETH
    oracle:          "0x9DDa783DE64A9d1A60c49ca761EbE528C35BA428",
    irm:             "0x46415998764C29aB2a25CbeA6254146D50D22687",
    lltv:            860000000000000000n, // 86%
  },
];

// ─── ABIs ─────────────────────────────────────────────────────────────────────

const VAULT_ABI = [
  "function configureMorphoMarket(address lt, address ct, address o, address irm, uint256 lltv) external",
  "function morphoConfigured() view returns (bool)",
  "function morphoMarketParams() view returns (address loanToken, address collateralToken, address oracle, address irm, uint256 lltv)",
  "function owner() view returns (address)",
];

const MORPHO_ABI = [
  "function market(bytes32 id) view returns (uint128 totalSupplyAssets, uint128 totalSupplyShares, uint128 totalBorrowAssets, uint128 totalBorrowShares, uint128 lastUpdate, uint128 fee)",
];

// ─── Morpho Market ID computation ─────────────────────────────────────────────
// market ID = keccak256(abi.encode(MarketParams))
function computeMarketId(params) {
  const encoded = ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "address", "address", "address", "uint256"],
    [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv]
  );
  return ethers.keccak256(encoded);
}

// ─── Query Morpho Blue API for live USDC markets on Base ──────────────────────

async function queryMorphoApi() {
  const query = `{
    markets(where: { chainId_in: [8453], loanAssetAddress_in: ["${USDC_BASE.toLowerCase()}"] }, first: 20) {
      items {
        uniqueKey
        loanAsset { address symbol }
        collateralAsset { address symbol }
        oracle { address }
        irmAddress
        lltv
        state { supplyAssetsUsd liquidityAssetsUsd }
      }
    }
  }`;

  try {
    const res = await fetch("https://blue-api.morpho.org/graphql", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { data } = await res.json();
    return data?.markets?.items ?? [];
  } catch (e) {
    console.warn(`  [Morpho API] Query failed: ${e.message} — using hardcoded market list`);
    return [];
  }
}

// ─── Select best market ────────────────────────────────────────────────────────
// Prioritises markets by on-chain supply TVL, verified live via Morpho Blue contract.

async function selectBestMarket(provider) {
  console.log("  Querying Morpho Blue API for USDC markets on Base...");
  const apiMarkets = await queryMorphoApi();
  const morpho = new ethers.Contract(MORPHO_BLUE_BASE, MORPHO_ABI, provider);

  const candidates = [];

  // Check API results first
  for (const m of apiMarkets) {
    if (!m.collateralAsset?.address || !m.oracle?.address || !m.irmAddress) continue;
    const params = {
      name:            `${m.collateralAsset.symbol ?? "?"}/USDC`,
      loanToken:       m.loanAsset.address,
      collateralToken: m.collateralAsset.address,
      oracle:          m.oracle.address,
      irm:             m.irmAddress,
      lltv:            BigInt(m.lltv ?? 0),
    };
    const supplyUsd = m.state?.supplyAssetsUsd ?? 0;
    if (supplyUsd < 100_000) continue; // skip tiny markets
    candidates.push({ ...params, supplyUsd, source: "api" });
  }

  // Also verify our known hardcoded markets via on-chain read
  for (const m of KNOWN_USDC_MARKETS) {
    try {
      const id = computeMarketId(m);
      const mkt = await morpho.market(id);
      const supplyUsd = Number(mkt.totalSupplyAssets) / 1e6;
      if (supplyUsd < 100_000) continue;
      candidates.push({ ...m, supplyUsd, source: "hardcoded", marketId: id });
    } catch {
      // market doesn't exist on this chain or different params
    }
  }

  if (candidates.length === 0) {
    throw new Error("No viable USDC markets found on Morpho Blue Base. Market may not exist yet — check https://app.morpho.org/?network=base");
  }

  // Sort by supply TVL descending, take most liquid
  candidates.sort((a, b) => b.supplyUsd - a.supplyUsd);

  console.log(`\n  Found ${candidates.length} viable USDC market(s) on Base:`);
  for (const c of candidates.slice(0, 5)) {
    console.log(`    ${c.name.padEnd(30)} TVL: $${(c.supplyUsd / 1e6).toFixed(2)}M  [${c.source}]`);
  }

  const best = candidates[0];
  console.log(`\n  Selected: ${best.name} (highest TVL: $${(best.supplyUsd / 1e6).toFixed(2)}M)`);
  console.log(`    loanToken:       ${best.loanToken}`);
  console.log(`    collateralToken: ${best.collateralToken}`);
  console.log(`    oracle:          ${best.oracle}`);
  console.log(`    irm:             ${best.irm}`);
  console.log(`    lltv:            ${best.lltv} (${Number(best.lltv) / 1e16}%)`);
  return best;
}

// ─── Main ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log("╔══════════════════════════════════════════════════════╗");
  console.log("║   configure-morpho-base.js — Morpho Blue Base Setup ║");
  console.log("╚══════════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN (no txs)" : "LIVE"}\n`);

  const pk = process.env.PRIVATE_KEY;
  if (!pk && !DRY_RUN) throw new Error("PRIVATE_KEY not set in .env");

  const provider = new ethers.JsonRpcProvider(BASE_RPC, null, { batchMaxCount: 1 });
  const signer   = pk ? new ethers.Wallet(pk, provider) : null;
  const deployer = signer ? await signer.getAddress() : "(dry-run)";

  console.log(`Deployer: ${deployer}`);
  const bn = await provider.getBlockNumber();
  console.log(`Base RPC: ✅ block #${bn}\n`);

  const market = await selectBestMarket(provider);

  console.log("\n─── Configuring vaults ───────────────────────────────────────────────────");

  for (const [name, addr] of Object.entries(BASE_VAULTS)) {
    const vault = new ethers.Contract(addr, VAULT_ABI, signer ?? provider);
    console.log(`\n[${name}] ${addr}`);

    try {
      const owner = await vault.owner();
      if (signer && owner.toLowerCase() !== deployer.toLowerCase()) {
        console.log(`  ⚠️  Owner is ${owner}, deployer is ${deployer} — will fail if not owner`);
      }

      const already = await vault.morphoConfigured();
      if (already && !DRY_RUN) {
        const current = await vault.morphoMarketParams();
        console.log(`  ✅ Already configured: ${current.collateralToken}`);
        if (current.loanToken.toLowerCase() === market.loanToken.toLowerCase() &&
            current.collateralToken.toLowerCase() === market.collateralToken.toLowerCase()) {
          console.log(`     Same market — no update needed`);
          continue;
        } else {
          console.log(`     Different market — updating to selected`);
        }
      }

      if (DRY_RUN) {
        console.log(`  [DRY RUN] Would call configureMorphoMarket(${market.loanToken}, ${market.collateralToken}, ...)`);
        continue;
      }

      const tx = await vault.configureMorphoMarket(
        market.loanToken,
        market.collateralToken,
        market.oracle,
        market.irm,
        market.lltv,
        { gasLimit: 250_000 }
      );
      console.log(`  TX: ${tx.hash}`);
      const receipt = await tx.wait();
      console.log(`  ✅ Confirmed in block ${receipt.blockNumber}`);

    } catch (e) {
      console.log(`  ❌ Error: ${e.message.slice(0, 120)}`);
    }
  }

  if (!DRY_RUN) {
    console.log("\n─── Verification: dry-run deposit to Morpho ──────────────────────────────");
    for (const [name, addr] of Object.entries(BASE_VAULTS)) {
      const vault = new ethers.Contract(addr, [
        "function depositToProtocol(uint8 protocolId, uint256 amount) external",
        "function morphoConfigured() view returns (bool)",
        "function protocols(uint8) view returns (address target, uint8 interfaceType, bool approved)",
      ], signer ?? provider);

      try {
        const cfg = await vault.protocols(3);
        if (!cfg.approved) {
          console.log(`  [${name}] Protocol 3 not approved in vault — skipping staticCall`);
          continue;
        }
        await vault.depositToProtocol.staticCall(3, 1_000_000n); // $1 test
        console.log(`  [${name}] ✅ depositToProtocol(3, $1) staticCall passed — Morpho ready`);
      } catch (e) {
        console.log(`  [${name}] ❌ Still reverting: ${e.message.slice(0, 100)}`);
      }
    }
  }

  console.log("\n✅ configure-morpho-base.js complete");
  console.log("   Next: run 'node engine-v2-optimizer.js --dry-run' to verify no Morpho reverts");
}

main().then(() => process.exit(0)).catch(e => { console.error(e); process.exit(1); });
