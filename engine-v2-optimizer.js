/**
 * Yeeld V2 — Multi-chain Multi-protocol Yield Optimizer Engine
 *
 * Reads all 9 vaults across Base / Ethereum / Arbitrum every 1 HOUR,
 * fetches live APYs from DefiLlama, computes risk-adjusted target allocations,
 * and rebalances on-chain ONLY when ALL economic conditions are met:
 *   1. Drift > 10% between target and current allocation
 *   2. Expected daily gain > 3× estimated gas cost
 *   3. At least 6 hours since last on-chain rebalance of that vault
 *   4. Amount to move >= $50 (below this gas always exceeds yield)
 *
 * Allocation philosophy:
 *  - Buffer is ONLY for instant withdrawals, not a safety reserve.
 *    Every dollar in buffer is a dollar NOT earning yield.
 *  - Aggressive: 2% buffer, greedy fill highest APY first (up to maxExposureBps per protocol)
 *  - Balanced:   5% buffer, APY-proportional weighting capped at maxExposureBps
 *  - Conservative: 10% buffer, greedy fill among high-riskScore protocols only
 *  - If a protocol deposit fails (e.g. Morpho not configured), overflow is
 *    redistributed to the next-best eligible protocol — never left idle.
 *  - Expired protocols (e.g. Pendle PT after maturity) are excluded from
 *    target allocation computation and logged as skipped.
 *
 * Run:  node engine-v2-optimizer.js
 * Test: node engine-v2-optimizer.js --dry-run
 * Once: node engine-v2-optimizer.js --once
 */

import { ethers } from "ethers";
import { appendFileSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

// ─── Config ───────────────────────────────────────────────────────────────────

const DRY_RUN          = process.argv.includes("--dry-run");
const ONCE             = process.argv.includes("--once") || DRY_RUN;

// Analysis cycle: 1 hour. On-chain rebalance only if economic conditions pass.
const CYCLE_INTERVAL_MS        = 60 * 60 * 1000;   // 1 hour
const DRIFT_THRESHOLD_BPS      = 1000;              // 10% — rebalance if drift > this
const MIN_REBALANCE_MOVE       = 50_000_000n;       // $50 min total move to justify gas
const MIN_REBALANCE_INTERVAL_S = 6 * 3600;          // 6h between on-chain rebalances per vault
const MIN_GAIN_COST_RATIO      = 3;                 // expected daily gain must be 3× gas cost

// Gas cost estimates per tx (USD). Used to gate rebalances against yield improvement.
// Base/Arbitrum are L2s — cheap. Ethereum L1 is expensive.
const GAS_PRICE_THRESHOLDS = {
  base:     0.05,   // ~$0.05 per tx on Base
  arbitrum: 0.10,   // ~$0.10 per tx on Arbitrum
  ethereum: 5.00,   // ~$5.00 per tx on Ethereum (high-gwei estimate)
};

const GAIB_MAX_SINGLE_TX  = 500_000_000n;  // $500 max per GAIB tx (pool is thin)
const MIN_DEPOSIT         = 1_000_000n;    // $1 minimum deposit (below this: skip)
const HYPOTHETICAL_AMOUNT = 10_000_000_000n; // $10,000 used for dry-run target display
const DEFILLAMA_URL       = "https://yields.llama.fi/pools";

// Deployed contract addresses (Ethereum mainnet — update after deploy)
// These are set to zero address until scripts/deploy-locked-sleeve.js and
// scripts/deploy-mstable-adapter.js are run.
const LOCKED_SLEEVE_MANAGER_ETH = process.env.LOCKED_SLEEVE_MANAGER_ETH ?? ethers.ZeroAddress;
const MSTABLE_ADAPTER_ETH       = process.env.MSTABLE_ADAPTER_ETH       ?? ethers.ZeroAddress;
const SKY_SAVINGS_ADAPTER_ETH   = process.env.SKY_SAVINGS_ADAPTER_ETH   ?? ethers.ZeroAddress;

// ID10 performance guard: skip if trailing APY < this threshold or perf30d negative
const ID10_MIN_APY_BPS     = 400;  // 4% minimum trailing APY to include ID10 in targets
const ID10_MAX_ALLOC_BPS   = 1500; // 15% max allocation for mPT-sUSDe (Aggressive ETH only)

// ID11 performance guard: skip if adapter not deployed or APY = 0
const ID11_MAX_ALLOC_BPS   = 4000; // 40% max allocation for Sky sUSDS across all tiers

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const VAULTS = {
  base: {
    chainId: 8453,
    usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  ethereum: {
    chainId: 1,
    usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  arbitrum: {
    chainId: 42161,
    usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831",
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
};

// Protocol registry — riskScore drives tier eligibility.
// chains:[]       → not targeted by optimizer.
// lockedSleeve:true → managed by LockedSleeveManager, never by engine.
// deprecated:true   → keep in registry for display; exclude from targets unless active.
// maxAllocationBps  → per-protocol cap overriding vault's global maxExposureBps when lower.
const PROTOCOLS = {
  1:  { name: "Aave V3",              riskScore: 95, fallbackApy: 4.2,  chains: ["base","ethereum","arbitrum"], defiLlamaProject: "aave-v3"    },
  2:  { name: "Moonwell",             riskScore: 85, fallbackApy: 4.8,  chains: ["base"],                       defiLlamaProject: "moonwell"   },
  3:  { name: "Morpho Blue",          riskScore: 80, fallbackApy: 5.5,  chains: ["base","ethereum"],            defiLlamaProject: "morpho-blue"},
  4:  { name: "YO yoUSD",             riskScore: 72, fallbackApy: 8.0,  chains: ["base","ethereum","arbitrum"], defiLlamaProject: null         },
  5:  { name: "Upshift upUSDC",       riskScore: 78, fallbackApy: 7.5,  chains: ["ethereum"],                  defiLlamaProject: null         },
  6:  { name: "GAIB sAID",            riskScore: 70, fallbackApy: 6.0,  chains: ["ethereum"],                  defiLlamaProject: null         },
  7:  { name: "Morpho mTBILL Lender", riskScore: 88, fallbackApy: 4.5,  chains: ["ethereum"],                  defiLlamaProject: null         },
  8:  { name: "Pendle PT",            riskScore: 65, fallbackApy: 12.0, chains: ["ethereum"],                  defiLlamaProject: null, deprecated: true },
  //   ID8: deprecated=true — excluded unless market active. Owner must rotate via setMarket().
  9:  { name: "Apyx apyUSD",          riskScore: 72, fallbackApy: 12.0, chains: [],                            defiLlamaProject: null, lockedSleeve: true },
  //   ID9: lockedSleeve=true — managed by LockedSleeveManager, never by optimizer.
  10: { name: "mPT-sUSDe (mStable)",  riskScore: 65, fallbackApy: 8.0,  chains: ["ethereum"],                  defiLlamaProject: null, maxAllocationBps: ID10_MAX_ALLOC_BPS },
  //   ID10: Aggressive ETH only, max 15% per maxAllocationBps. APY from adapter contract.
  11: { name: "Sky sUSDS",            riskScore: 90, fallbackApy: 3.6,  chains: ["ethereum"],                  defiLlamaProject: null, maxAllocationBps: ID11_MAX_ALLOC_BPS },
  //   ID11: All 3 ETH tiers, max 40% per maxAllocationBps. APY from SkySavingsAdapter.getCurrentApyBps().
  //   Conservative/Balanced/Aggressive — riskScore 90 (Sky/Maker blue-chip, $5.93B TVL).
};

const DEFILLAMA_CHAIN = { base: "Base", ethereum: "Ethereum", arbitrum: "Arbitrum" };

const TIERS = {
  conservative: { minRisk: 85, targetBuffer: 0.10, label: "Conservative (riskScore≥85, 10% buffer, 50% cap)" },
  balanced:     { minRisk: 70, targetBuffer: 0.05, label: "Balanced     (riskScore≥70,  5% buffer, 40% cap, APY-weighted)" },
  aggressive:   { minRisk: 60, targetBuffer: 0.02, label: "Aggressive   (riskScore≥60,  2% buffer, 80% cap, greedy APY)" },
};

// ─── In-memory vault rebalance history ────────────────────────────────────────
// Tracks last successful on-chain rebalance per vault within the running process.
// Prevents over-rebalancing even if chain cooldown has expired.
const vaultOnChainRebalanceTs = {};  // { "base/aggressive": Date.now() }

// ─── ABIs ────────────────────────────────────────────────────────────────────

const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function bufferBalance() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function protocolAllocations(uint8) view returns (uint256)",
  "function protocols(uint8) view returns (address target, uint8 interfaceType, bool approved)",
  "function maxExposureBps() view returns (uint256)",
  "function liquidityBufferBps() view returns (uint256)",
  "function rebalanceCooldown() view returns (uint256)",
  "function lastRebalanceTime() view returns (uint256)",
  "function paused() view returns (bool)",
  "function engine() view returns (address)",
  "function depositToProtocol(uint8 protocolId, uint256 amount) external",
  "function withdrawFromProtocol(uint8 protocolId, uint256 amount) external",
];

const GAIB_WRAPPER_ABI   = ["function poolUsdcLiquidity() view returns (uint256)"];
const PENDLE_WRAPPER_ABI = ["function currentMarket() view returns (address)"];
const PENDLE_MARKET_ABI  = ["function isExpired() view returns (bool)", "function expiry() view returns (uint256)"];

const LOCKED_SLEEVE_ABI = [
  "function totalLockedAssetsUsdc() view returns (uint256)",
  "function getPosition(address) view returns (uint256,uint256,uint256,uint256,uint256,uint8,bool,int256)",
  "function curvePool() view returns (address)",
];
const MSTABLE_ADAPTER_ABI = [
  "function getTrailingApy30d() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
  "function mptVault() view returns (address)",
];
const SKY_ADAPTER_ABI = [
  "function getCurrentApyBps() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
];

// ─── DefiLlama APY Fetching ───────────────────────────────────────────────────

async function fetchDefiLlamaAPYs() {
  try {
    const res = await fetch(DEFILLAMA_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data.data || [];
  } catch (e) {
    console.warn(`  [DefiLlama] Fetch failed: ${e.message} — using fallback APYs`);
    return [];
  }
}

const OUR_CHAINS_SET = new Set(["Ethereum", "Base", "Arbitrum"]);
const APY_CAP        = 50;        // ignore pools with APY >= 50% (incentive noise / bad data)
const MIN_TVL        = 1_000_000; // ignore pools with TVL < $1M (thin/illiquid)

function parseDefiLlamaAPYs(pools) {
  const result = {};
  for (const p of pools) {
    if (!p.project || !p.chain || !p.symbol || p.apy == null) continue;
    if (!p.symbol.toUpperCase().includes("USDC")) continue;
    if (!OUR_CHAINS_SET.has(p.chain)) continue;
    if ((p.tvlUsd  || 0) < MIN_TVL)  continue;   // skip thin pools (e.g. 297,995% Morpho)
    if ((p.apy     || 0) >= APY_CAP) continue;   // skip inflated-incentive APYs
    const key = `${p.project}:${p.chain}`;
    if (result[key] == null || p.apy > result[key]) result[key] = p.apy;
  }
  return result;
}

function getProtocolAPY(protocolId, chain, llamaData) {
  const proto = PROTOCOLS[protocolId];
  if (!proto) return 0;
  // ID10: APY set by checkMptPerformance() call before this runs — use fallback here
  // The actual value is written into chainApys[10] in runCycle after the perf check.
  if (!proto.defiLlamaProject) return proto.fallbackApy;
  const chainName = DEFILLAMA_CHAIN[chain];
  const key = `${proto.defiLlamaProject}:${chainName}`;
  return (llamaData[key] != null && llamaData[key] > 0) ? llamaData[key] : proto.fallbackApy;
}

// ─── Special Condition Checks ─────────────────────────────────────────────────

async function checkGaibLiquidity(provider, gaibWrapperAddr) {
  try {
    const wrapper = new ethers.Contract(gaibWrapperAddr, GAIB_WRAPPER_ABI, provider);
    const liq = await wrapper.poolUsdcLiquidity();
    return { available: liq > 0n, liquidityUsdc: liq };
  } catch (e) {
    return { available: false, liquidityUsdc: 0n, error: e.message };
  }
}

async function checkPendleExpiry(provider, pendleWrapperAddr) {
  try {
    const wrapper = new ethers.Contract(pendleWrapperAddr, PENDLE_WRAPPER_ABI, provider);
    const marketAddr = await wrapper.currentMarket();
    if (marketAddr === ethers.ZeroAddress) return { available: false, reason: "No market set" };
    const market = new ethers.Contract(marketAddr, PENDLE_MARKET_ABI, provider);
    const [isExpired, expiry] = await Promise.all([market.isExpired(), market.expiry()]);
    const expiryDate = new Date(Number(expiry) * 1000).toISOString().split("T")[0];
    if (isExpired) {
      console.log(`  [ethereum] Pendle PT skipped: market expired=${expiryDate}`);
    }
    return { available: !isExpired, isExpired, expiryDate, marketAddr };
  } catch (e) {
    return { available: false, reason: e.message };
  }
}

async function checkMptPerformance(provider, adapterAddr) {
  if (!adapterAddr || adapterAddr === ethers.ZeroAddress) {
    return { available: false, reason: "adapter not deployed" };
  }
  try {
    const adapter = new ethers.Contract(adapterAddr, MSTABLE_ADAPTER_ABI, provider);
    const [apyBps, totalAssets] = await Promise.all([
      adapter.getTrailingApy30d().catch(() => 0n),
      adapter.totalAssets().catch(() => 0n),
    ]);
    const apyPct = Number(apyBps) / 100;
    if (apyPct < ID10_MIN_APY_BPS / 100) {
      return { available: false, reason: `trailing APY ${apyPct.toFixed(2)}% < ${ID10_MIN_APY_BPS / 100}% minimum`, apyPct, totalAssets };
    }
    return { available: true, apyPct, totalAssets };
  } catch (e) {
    return { available: false, reason: e.message.slice(0, 80) };
  }
}

async function checkSkyPerformance(provider, adapterAddr) {
  if (!adapterAddr || adapterAddr === ethers.ZeroAddress) {
    return { available: false, reason: "adapter not deployed" };
  }
  try {
    const adapter = new ethers.Contract(adapterAddr, SKY_ADAPTER_ABI, provider);
    const [apyBps, totalAssets] = await Promise.all([
      adapter.getCurrentApyBps().catch(() => 0n),
      adapter.totalAssets().catch(() => 0n),
    ]);
    const apyPct = Number(apyBps) / 100;
    if (apyPct <= 0) {
      return { available: false, reason: "APY = 0 (SSR not set or adapter misconfigured)", apyPct, totalAssets };
    }
    return { available: true, apyPct, totalAssets };
  } catch (e) {
    return { available: false, reason: e.message.slice(0, 80) };
  }
}

async function readLockedSleeveMetrics(provider, managerAddr) {
  if (!managerAddr || managerAddr === ethers.ZeroAddress) {
    return { deployed: false, totalLockedUsdc: 0n };
  }
  try {
    const mgr = new ethers.Contract(managerAddr, LOCKED_SLEEVE_ABI, provider);
    const [total, pool] = await Promise.all([
      mgr.totalLockedAssetsUsdc().catch(() => 0n),
      mgr.curvePool().catch(() => ethers.ZeroAddress),
    ]);
    return { deployed: true, totalLockedUsdc: total, poolSet: pool !== ethers.ZeroAddress };
  } catch (e) {
    return { deployed: false, totalLockedUsdc: 0n, error: e.message.slice(0, 60) };
  }
}

// ─── Vault State Reader ───────────────────────────────────────────────────────

async function safeCall(fn, defaultVal) {
  try { return await fn(); } catch { return defaultVal; }
}

async function readVaultState(provider, vaultAddr, chainName) {
  const vault = new ethers.Contract(vaultAddr, VAULT_ABI, provider);

  // Sequential calls — public RPCs with batchMaxCount:1
  const totalAssets        = await safeCall(() => vault.totalAssets(),        0n);
  const bufferBalance      = await safeCall(() => vault.bufferBalance(),       0n);
  const sharePrice         = await safeCall(() => vault.sharePrice(),          1_000_000n);
  const totalSupply        = await safeCall(() => vault.totalSupply(),         0n);
  const maxExposureBps     = await safeCall(() => vault.maxExposureBps(),      5000n);
  const liquidityBufferBps = await safeCall(() => vault.liquidityBufferBps(), 500n);
  const rebalanceCooldown  = await safeCall(() => vault.rebalanceCooldown(),  300n);
  const lastRebalanceTime  = await safeCall(() => vault.lastRebalanceTime(),  0n);
  const paused             = await safeCall(() => vault.paused(),              false);
  const engineAddr         = await safeCall(() => vault.engine(),              ethers.ZeroAddress);

  const chainProtocols = Object.entries(PROTOCOLS)
    .filter(([, p]) => p.chains.includes(chainName))
    .map(([id]) => Number(id));

  const allocations = {};
  const protocolConfigs = {};
  for (const pid of chainProtocols) {
    allocations[pid]     = await safeCall(() => vault.protocolAllocations(pid), 0n);
    protocolConfigs[pid] = await safeCall(() => vault.protocols(pid), { target: ethers.ZeroAddress, interfaceType: 3, approved: false });
  }

  return {
    address: vaultAddr,
    totalAssets, bufferBalance, sharePrice, totalSupply,
    maxExposureBps, liquidityBufferBps, rebalanceCooldown, lastRebalanceTime,
    paused, engineAddr, allocations, protocolConfigs, chainProtocols,
  };
}

// ─── Target Allocation Calculator ────────────────────────────────────────────
//
// specialConditions.pendle:  if !available, Pendle (ID8) excluded.
// specialConditions.id10:    if !available, mPT-sUSDe (ID10) excluded.
// specialConditions.id11:    if !available, Sky sUSDS (ID11) excluded.
// specialConditions.locked:  read-only Apyx locked data — never included in targets.
//
// Per-protocol cap: p.maxAllocationBps overrides vault's global maxExposureBps when lower.
// lockedSleeve protocols are always excluded (managed by LockedSleeveManager, not engine).
// deprecated protocols are excluded unless their specialCondition marks them available.

function computeTargetAllocations(tier, chainName, apys, vaultState, specialConditions = {}) {
  const tierCfg = TIERS[tier];

  const eligible = Object.entries(PROTOCOLS)
    .filter(([id, p]) => {
      if (!p.chains.includes(chainName)) return false;
      if (p.riskScore < tierCfg.minRisk) return false;
      if (p.lockedSleeve) return false;  // ID9: locked sleeve, never optimizer-managed

      // ID8 Pendle: exclude if expired or deprecated without active market
      if (Number(id) === 8) {
        const sc = specialConditions.pendle;
        if (!sc || !sc.available) {
          console.log(`  [${chainName}/optimizer] ID8 Pendle PT: ${sc?.reason ?? `expired ${sc?.expiryDate}`} — excluded from targets`);
          return false;
        }
      }

      // ID10 mPT-sUSDe: exclude if APY < 4% or perf30d negative
      if (Number(id) === 10) {
        const sc = specialConditions.id10;
        if (!sc || !sc.available) {
          const reason = sc?.reason ?? "performance guard failed";
          console.log(`  [${chainName}/optimizer] ID10 mPT-sUSDe: ${reason} — excluded from targets`);
          return false;
        }
        // Also exclude from non-Aggressive tiers (riskScore 65 < balanced minRisk 70)
        if (tier !== "aggressive") return false;
      }

      // ID11 Sky sUSDS: exclude if adapter not deployed or APY = 0
      // riskScore 90 — eligible for all tiers (Conservative, Balanced, Aggressive)
      if (Number(id) === 11) {
        const sc = specialConditions.id11;
        if (!sc || !sc.available) {
          const reason = sc?.reason ?? "adapter not available";
          console.log(`  [${chainName}/optimizer] ID11 Sky sUSDS: ${reason} — excluded from targets`);
          return false;
        }
      }

      return true;
    })
    .map(([id, p]) => ({ id: Number(id), ...p, apy: apys[Number(id)] ?? p.fallbackApy }))
    .sort((a, b) => b.apy - a.apy);

  if (eligible.length === 0) return {};

  const vaultMaxFrac  = Number(vaultState.maxExposureBps) / 10000;
  const bufferFrac    = tierCfg.targetBuffer;
  const investFrac    = 1 - bufferFrac;
  const weights       = {};

  // Per-protocol cap = min(vault global cap, protocol-specific cap if set)
  const protoCap = (p) => {
    const protoCap = p.maxAllocationBps != null ? p.maxAllocationBps / 10000 : Infinity;
    return Math.min(vaultMaxFrac, protoCap);
  };

  if (tier === "balanced") {
    const totalApy = eligible.reduce((s, p) => s + p.apy, 0);
    for (const p of eligible) {
      weights[p.id] = Math.min((p.apy / totalApy) * investFrac, protoCap(p));
    }
    const sum = Object.values(weights).reduce((a, b) => a + b, 0);
    if (sum > 0) for (const id in weights) {
      weights[id] = (weights[id] / sum) * investFrac;
      // Re-apply per-protocol cap after normalization
      const proto = PROTOCOLS[Number(id)];
      if (proto) weights[id] = Math.min(weights[id], protoCap(proto));
    }
  } else {
    // Greedy fill for aggressive and conservative
    let remaining = investFrac;
    for (const p of eligible) {
      if (remaining < 0.0001) break;
      const alloc = Math.min(remaining, protoCap(p));
      weights[p.id] = alloc;
      remaining -= alloc;
    }
  }

  return weights;
}

function computeWeightedAPY(weights, apys) {
  let total = 0;
  for (const [id, frac] of Object.entries(weights)) {
    total += frac * (apys[Number(id)] ?? PROTOCOLS[Number(id)]?.fallbackApy ?? 0);
  }
  return total;
}

// ─── Economic Rebalance Gate ──────────────────────────────────────────────────
//
// Returns true only when all 4 conditions are met:
//   1. ≥6h since last on-chain rebalance for this vault (in-process memory)
//   2. Total amount to move ≥ $50
//   3. Expected daily gain > 3× estimated gas cost for this chain
//   4. There is an actual APY improvement (target > current)

function economicCheckPasses(vaultLabel, chain, vaultState, withdrawActions, depositActions, targetWeights, chainApys) {
  // Condition 1: minimum rebalance interval
  const lastTs = vaultOnChainRebalanceTs[vaultLabel] ?? 0;
  const elapsedSec = (Date.now() - lastTs) / 1000;
  if (elapsedSec < MIN_REBALANCE_INTERVAL_S) {
    const remainMins = Math.ceil((MIN_REBALANCE_INTERVAL_S - elapsedSec) / 60);
    console.log(`  [${vaultLabel}] Skipping rebalance: engine cooldown ${remainMins}min remaining`);
    return false;
  }

  const allActions = [...withdrawActions, ...depositActions];

  // Condition 2: minimum move amount
  const totalMove = allActions.reduce((s, a) => s + a.amount, 0n);
  if (totalMove < MIN_REBALANCE_MOVE) {
    console.log(`  [${vaultLabel}] Skipping rebalance: gain $0.00/day, cost $${(GAS_PRICE_THRESHOLDS[chain] * allActions.length).toFixed(4)}, move ${fmtUsdc(totalMove)} < $50 minimum`);
    return false;
  }

  // Condition 3 & 4: APY improvement > 3× gas
  // Current weighted APY from on-chain allocations
  const total = vaultState.totalAssets;
  const currentWeights = {};
  for (const [pid, amt] of Object.entries(vaultState.allocations)) {
    if (amt > 0n && total > 0n) currentWeights[pid] = Number(amt) / Number(total);
  }
  const currentAPY = computeWeightedAPY(currentWeights, chainApys);
  const targetAPY  = computeWeightedAPY(targetWeights, chainApys);
  const apyDiffPct = targetAPY - currentAPY;  // e.g. 1.5 means 1.5% improvement

  const totalMoveUsd = Number(totalMove) / 1e6;
  // Daily gain in USD = movedAmount × deltaAPY / 365 / 100
  const dailyGainUsd = totalMoveUsd * (Math.max(apyDiffPct, 0) / 100) / 365;
  const txCount      = allActions.length;
  const gasCostUsd   = txCount * GAS_PRICE_THRESHOLDS[chain];
  const ratio        = gasCostUsd > 0 ? dailyGainUsd / gasCostUsd : Infinity;

  if (ratio < MIN_GAIN_COST_RATIO) {
    console.log(`  [${vaultLabel}] Skipping rebalance: gain $${dailyGainUsd.toFixed(4)}/day, cost $${gasCostUsd.toFixed(4)}, ratio ${ratio.toFixed(2)}x < ${MIN_GAIN_COST_RATIO}x`);
    return false;
  }

  console.log(`  [${vaultLabel}] Economic check passed: APY ${currentAPY.toFixed(2)}%→${targetAPY.toFixed(2)}%, gain $${dailyGainUsd.toFixed(4)}/day, cost $${gasCostUsd.toFixed(4)}, ratio ${ratio.toFixed(2)}x`);
  return true;
}

// ─── Nonce-safe TX Sender ─────────────────────────────────────────────────────
//
// Wraps a tx send in retry logic with exponential backoff.
// On nonce errors, resets the NonceManager so the next tx re-reads nonce from chain.

async function sendWithRetry(txFn, signer, label, maxRetries = 3) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await txFn();
    } catch (e) {
      const isNonce = /nonce|replacement fee|already known|transaction underpriced/i.test(e.message);
      if (isNonce && attempt < maxRetries) {
        const delayMs = Math.pow(2, attempt) * 1000;  // 2s, 4s, 8s
        console.log(`  [${label}] Nonce error (attempt ${attempt}/${maxRetries}), resetting counter, retry in ${delayMs}ms`);
        if (signer && typeof signer.reset === "function") signer.reset();
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      throw e;
    }
  }
}

// ─── Rebalance Executor ───────────────────────────────────────────────────────

async function executeRebalance(signer, vaultState, targetWeights, apyOrder, specialConditions, vaultLabel, chain, chainApys) {
  const vault = new ethers.Contract(vaultState.address, VAULT_ABI, signer ?? new ethers.VoidSigner(ethers.ZeroAddress));
  const total = vaultState.totalAssets;

  const now = Math.floor(Date.now() / 1000);
  const cooldownEnd = Number(vaultState.lastRebalanceTime) + Number(vaultState.rebalanceCooldown);
  if (!DRY_RUN && now < cooldownEnd) {
    console.log(`  [${vaultLabel}] Vault cooldown active — ${cooldownEnd - now}s remaining`);
    return;
  }
  if (vaultState.paused) {
    console.log(`  [${vaultLabel}] Vault is paused — skipping`);
    return;
  }

  // Build withdraw / deposit action lists
  const withdrawActions = [];
  const depositActions  = [];

  const allPids = new Set([
    ...Object.keys(vaultState.allocations).map(Number),
    ...Object.keys(targetWeights).map(Number),
  ]);

  for (const pid of allPids) {
    const currentAmt = vaultState.allocations[pid] ?? 0n;
    const targetFrac = targetWeights[pid] ?? 0;
    const targetAmt  = BigInt(Math.floor(Number(total) * targetFrac));
    const driftBps   = total > 0n ? Math.abs(Number(currentAmt - targetAmt) * 10000 / Number(total)) : 0;
    const config     = vaultState.protocolConfigs[pid];

    if (driftBps <= DRIFT_THRESHOLD_BPS) continue;
    if (!config?.approved) continue;

    if (currentAmt > targetAmt) {
      withdrawActions.push({ pid, amount: currentAmt - targetAmt, label: PROTOCOLS[pid]?.name ?? `ID${pid}` });
    } else if (targetAmt > currentAmt) {
      depositActions.push({ pid, amount: targetAmt - currentAmt, label: PROTOCOLS[pid]?.name ?? `ID${pid}` });
    }
  }

  if (withdrawActions.length === 0 && depositActions.length === 0) {
    console.log(`  [${vaultLabel}] ✓ Within drift threshold — no rebalance needed`);
    return;
  }

  // ── Economic gate: check ALL conditions before touching the chain ──
  if (!DRY_RUN) {
    const [tier] = vaultLabel.split("/").slice(1);
    if (!economicCheckPasses(vaultLabel, chain, vaultState, withdrawActions, depositActions, targetWeights, chainApys)) {
      return;
    }
  }

  const feeData  = (!DRY_RUN && signer) ? await signer.provider.getFeeData() : null;
  const gasPrice = feeData ? feeData.gasPrice * 2n : 0n;

  // Track remaining buffer through this cycle to prevent vault arithmetic underflow.
  // The vault checks: buf - amount >= minBuffer. If buf < amount at deposit time,
  // the subtraction panics (OVERFLOW(17) in Solidity 0.8 checked math).
  // We track locally and cap each deposit to what's safely available.
  let trackedBuffer = vaultState.bufferBalance;
  const minBuffer   = (total * vaultState.liquidityBufferBps) / 10000n;

  // ── Step 1: Withdrawals ──
  for (const action of withdrawActions) {
    console.log(`  [${vaultLabel}] WITHDRAW ${fmtUsdc(action.amount)} from ${action.label} (ID ${action.pid})`);
    if (DRY_RUN) { console.log(`    [DRY RUN] skipped`); trackedBuffer += action.amount; continue; }
    try { await vault.withdrawFromProtocol.staticCall(action.pid, action.amount); }
    catch (e) { console.log(`    ⏭  Simulation revert: ${e.message.slice(0, 80)} — skip`); continue; }
    try {
      const receipt = await sendWithRetry(async () => {
        const tx = await vault.withdrawFromProtocol(action.pid, action.amount, { gasLimit: 400_000, gasPrice });
        console.log(`    TX: ${tx.hash}`);
        return tx.wait();
      }, signer, vaultLabel);
      console.log(`    ✅ Block ${receipt.blockNumber}`);
      trackedBuffer += action.amount;  // withdrawn funds return to buffer
    } catch (e) {
      console.log(`    ❌ Error: ${e.message.slice(0, 100)}`);
    }
  }

  // ── Step 2: Deposits (with overflow redistribution) ──
  depositActions.sort((a, b) => {
    const apyA = PROTOCOLS[a.pid]?.fallbackApy ?? 0;
    const apyB = PROTOCOLS[b.pid]?.fallbackApy ?? 0;
    return apyB - apyA;
  });

  const cycleAllocated = {};
  for (const [pid, alloc] of Object.entries(vaultState.allocations)) {
    cycleAllocated[Number(pid)] = alloc;
  }

  let overflow = 0n;

  for (const action of depositActions) {
    const pid = action.pid;

    // ── Special guards ──
    if (pid === 6) {  // GAIB
      const sc = specialConditions.gaib;
      if (!sc?.available) {
        console.log(`  [${vaultLabel}] GAIB: pool unavailable — overflow to next`);
        overflow += action.amount;
        continue;
      }
      const maxFromPool = sc.liquidityUsdc / 5n;
      const capped = action.amount > GAIB_MAX_SINGLE_TX ? GAIB_MAX_SINGLE_TX : action.amount;
      const finalAmt = capped > maxFromPool ? maxFromPool : capped;
      if (finalAmt < MIN_DEPOSIT) {
        console.log(`  [${vaultLabel}] GAIB: pool too thin (${fmtUsdc(sc.liquidityUsdc)}) — overflow to next`);
        overflow += action.amount;
        continue;
      }
      action.amount = finalAmt;
      console.log(`  [${vaultLabel}] GAIB pool depth ${fmtUsdc(sc.liquidityUsdc)} → capped to ${fmtUsdc(finalAmt)}`);
    }

    if (pid === 8) {  // Pendle PT
      const sc = specialConditions.pendle;
      if (!sc?.available) {
        console.log(`  [${vaultLabel}] Pendle: ${sc?.reason ?? `expired ${sc?.expiryDate}`} — overflow to next`);
        overflow += action.amount;
        continue;
      }
    }

    if (pid === 10) {  // mPT-sUSDe
      const sc = specialConditions.id10;
      if (!sc?.available) {
        console.log(`  [${vaultLabel}] mPT-sUSDe: ${sc?.reason ?? "performance guard failed"} — overflow to next`);
        overflow += action.amount;
        continue;
      }
    }

    if (pid === 11) {  // Sky sUSDS
      const sc = specialConditions.id11;
      if (!sc?.available) {
        console.log(`  [${vaultLabel}] Sky sUSDS: ${sc?.reason ?? "adapter not available"} — overflow to next`);
        overflow += action.amount;
        continue;
      }
    }

    if (action.amount < MIN_DEPOSIT) {
      console.log(`  [${vaultLabel}] SKIP ${action.label}: ${fmtUsdc(action.amount)} below $1 minimum`);
      overflow += action.amount;
      continue;
    }

    // Buffer underflow guard: cap deposit to what's safely available without breaching minBuffer.
    // This prevents OVERFLOW(17) panic in vault's checked subtraction (buf - amount).
    const safeAvailable = trackedBuffer > minBuffer ? trackedBuffer - minBuffer : 0n;
    if (action.amount > safeAvailable) {
      if (safeAvailable < MIN_DEPOSIT) {
        console.log(`  [${vaultLabel}] SKIP ${action.label}: buffer exhausted (tracked buffer ${fmtUsdc(trackedBuffer)}, min ${fmtUsdc(minBuffer)})`);
        overflow += action.amount;
        continue;
      }
      console.log(`  [${vaultLabel}] CAP ${action.label}: ${fmtUsdc(action.amount)} → ${fmtUsdc(safeAvailable)} (buffer limit)`);
      overflow += action.amount - safeAvailable;
      action.amount = safeAvailable;
    }

    console.log(`  [${vaultLabel}] DEPOSIT ${fmtUsdc(action.amount)} to ${action.label} (ID ${pid})`);
    if (DRY_RUN) { console.log(`    [DRY RUN] skipped`); cycleAllocated[pid] = (cycleAllocated[pid] ?? 0n) + action.amount; trackedBuffer -= action.amount; continue; }

    try { await vault.depositToProtocol.staticCall(pid, action.amount); }
    catch (e) {
      console.log(`    ⏭  Simulation revert: ${e.message.slice(0, 80)} — overflow to next`);
      overflow += action.amount;
      continue;
    }
    try {
      const receipt = await sendWithRetry(async () => {
        const tx = await vault.depositToProtocol(pid, action.amount, { gasLimit: 500_000, gasPrice });
        console.log(`    TX: ${tx.hash}`);
        return tx.wait();
      }, signer, vaultLabel);
      console.log(`    ✅ Block ${receipt.blockNumber}`);
      cycleAllocated[pid] = (cycleAllocated[pid] ?? 0n) + action.amount;
      trackedBuffer -= action.amount;
    } catch (e) {
      console.log(`    ❌ Error: ${e.message.slice(0, 100)} — overflow to next`);
      overflow += action.amount;
    }
  }

  // ── Step 3: Overflow redistribution ──
  if (overflow > MIN_DEPOSIT) {
    console.log(`  [${vaultLabel}] Overflow ${fmtUsdc(overflow)} — redistributing to next-best protocols`);
    const maxSingle = vaultState.maxExposureBps;
    const failedPids = new Set(depositActions.filter(a => a._failed).map(a => a.pid));

    for (const proto of apyOrder) {
      if (overflow < MIN_DEPOSIT) break;
      if (failedPids.has(proto.id)) continue;
      const config = vaultState.protocolConfigs[proto.id];
      if (!config?.approved) continue;

      const currentAlloc = cycleAllocated[proto.id] ?? 0n;
      const maxAlloc     = (total * maxSingle) / 10000n;
      if (currentAlloc >= maxAlloc) continue;

      const room       = maxAlloc - currentAlloc;
      // Also cap by buffer availability
      const safeAvail  = trackedBuffer > minBuffer ? trackedBuffer - minBuffer : 0n;
      const depositAmt = overflow < room ? (overflow < safeAvail ? overflow : safeAvail) : (room < safeAvail ? room : safeAvail);
      if (depositAmt < MIN_DEPOSIT) continue;

      console.log(`  [${vaultLabel}] OVERFLOW → DEPOSIT ${fmtUsdc(depositAmt)} to ${proto.name} (ID ${proto.id})`);
      if (DRY_RUN) { console.log(`    [DRY RUN] skipped`); overflow -= depositAmt; continue; }

      try { await vault.depositToProtocol.staticCall(proto.id, depositAmt); }
      catch (e) { console.log(`    ⏭  Simulation revert: ${e.message.slice(0, 80)} — try next`); continue; }
      try {
        const receipt = await sendWithRetry(async () => {
          const tx = await vault.depositToProtocol(proto.id, depositAmt, { gasLimit: 500_000, gasPrice });
          console.log(`    TX: ${tx.hash}`);
          return tx.wait();
        }, signer, vaultLabel);
        console.log(`    ✅ Block ${receipt.blockNumber}`);
        cycleAllocated[proto.id] = (cycleAllocated[proto.id] ?? 0n) + depositAmt;
        trackedBuffer -= depositAmt;
        overflow -= depositAmt;
      } catch (e) {
        console.log(`    ❌ Error: ${e.message.slice(0, 100)}`);
      }
    }

    if (overflow >= MIN_DEPOSIT) {
      console.log(`  [${vaultLabel}] ⚠️  ${fmtUsdc(overflow)} remains in buffer (all protocols exhausted)`);
    }
  }

  // ── Record successful on-chain rebalance ──
  const didExecute = !DRY_RUN && (withdrawActions.length > 0 || depositActions.length > 0);
  if (didExecute) {
    vaultOnChainRebalanceTs[vaultLabel] = Date.now();
  }

  // ── Write rebalance alert for the Telegram bot ──
  if (didExecute) {
    const [chain_, tier] = vaultLabel.split("/");
    const actions = [
      ...withdrawActions.map(a => ({ type: "withdraw", protocol: a.label, pid: a.pid, amount: Number(a.amount) / 1e6 })),
      ...depositActions .map(a => ({ type: "deposit",  protocol: a.label, pid: a.pid, amount: Number(a.amount) / 1e6 })),
    ];
    const newAllocations = {};
    for (const [pid, alloc] of Object.entries(cycleAllocated)) {
      if (alloc > 0n) {
        newAllocations[PROTOCOLS[Number(pid)]?.name ?? `ID${pid}`] =
          `${((Number(alloc) / Number(vaultState.totalAssets)) * 100).toFixed(1)}%`;
      }
    }
    const alert = { timestamp: Date.now(), chain: chain_, tier, actions, newAllocations };
    try { appendFileSync("rebalance-alerts.json", JSON.stringify(alert) + "\n"); }
    catch { /* non-critical */ }
  }
}

// ─── Logging Helpers ──────────────────────────────────────────────────────────

function fmtUsdc(bigint) {
  return `$${(Number(bigint) / 1e6).toFixed(2)}`;
}

function fmtPct(frac) {
  return `${(frac * 100).toFixed(1)}%`;
}

function logVaultHeader(label, state, apys, tier, chainName) {
  const total  = state.totalAssets;
  const buffer = state.bufferBalance;
  const price  = Number(state.sharePrice) / 1e6;
  const supply = Number(state.totalSupply) / 1e6;
  const bufPct = total > 0n ? ((Number(buffer) / Number(total)) * 100).toFixed(1) : "0.0";
  const minRisk = TIERS[tier].minRisk;

  console.log(`\n  ┌─ ${label} (${state.address.slice(0, 10)}...)`);
  console.log(`  │  totalAssets: ${fmtUsdc(total)}  sharePrice: $${price.toFixed(6)}  shares: ${supply.toFixed(2)}`);
  console.log(`  │  buffer: ${fmtUsdc(buffer)} (${bufPct}%)  maxExposure: ${Number(state.maxExposureBps)/100}%  liquidityBuffer: ${Number(state.liquidityBufferBps)/100}%`);
  console.log(`  │  paused: ${state.paused}  engine: ${state.engineAddr.slice(0, 10)}...`);

  for (const pid of state.chainProtocols) {
    const alloc   = state.allocations[pid] ?? 0n;
    const cfg     = state.protocolConfigs[pid];
    const pct     = total > 0n ? ((Number(alloc) / Number(total)) * 100).toFixed(1) : "0.0";
    const apy     = (apys[pid] ?? PROTOCOLS[pid]?.fallbackApy ?? 0).toFixed(2);
    const eligible = PROTOCOLS[pid]?.riskScore >= minRisk ? "✓" : "✗";
    const approved = cfg?.approved ? "✅" : "⬜";
    console.log(`  │  [${eligible}${approved}] ID${pid} ${PROTOCOLS[pid]?.name.padEnd(22)} ${fmtUsdc(alloc).padStart(10)} (${pct.padStart(5)}%)  APY~${apy}%`);
  }
  console.log(`  └─`);
}

function logTargetAllocations(label, state, targetWeights, apys, hypotheticalTotal) {
  const total      = hypotheticalTotal ?? state.totalAssets;
  const bufferFrac = 1 - Object.values(targetWeights).reduce((a, b) => a + b, 0);
  const weightedAPY = computeWeightedAPY(targetWeights, apys);
  const tag = hypotheticalTotal ? ` (hypothetical ${fmtUsdc(hypotheticalTotal)})` : "";

  console.log(`  [${label}] TARGET allocation${tag}:  weighted APY = ${weightedAPY.toFixed(2)}%`);
  for (const [pid, frac] of Object.entries(targetWeights).sort(([,a],[,b]) => b - a)) {
    const targetAmt  = BigInt(Math.floor(Number(total) * frac));
    const currentAmt = state.allocations[Number(pid)] ?? 0n;
    const driftBps   = state.totalAssets > 0n
      ? Math.abs((frac - Number(currentAmt)/Number(state.totalAssets)) * 10000)
      : frac * 10000;
    const driftTag = driftBps > DRIFT_THRESHOLD_BPS ? " ⚡ DRIFT" : " ✓ OK";
    console.log(`    ID${pid} ${PROTOCOLS[pid]?.name.padEnd(22)} target: ${fmtUsdc(targetAmt)} (${fmtPct(frac)})  current: ${fmtUsdc(currentAmt)}${driftTag}`);
  }
  console.log(`    BUFFER                        target: ${fmtUsdc(BigInt(Math.floor(Number(total) * bufferFrac)))} (${fmtPct(bufferFrac)})`);
}

// ─── Main Cycle ───────────────────────────────────────────────────────────────

async function runCycle(providers, signers, llamaData) {
  const ts = new Date().toISOString();
  console.log(`\n${"═".repeat(72)}`);
  console.log(`  CYCLE: ${ts}${DRY_RUN ? "  [DRY RUN]" : ""}`);
  console.log(`${"═".repeat(72)}`);

  const llamaApyMap = parseDefiLlamaAPYs(llamaData);

  for (const chain of ["base", "ethereum", "arbitrum"]) {
    const provider = providers[chain];
    const signer   = signers[chain];
    const vaultCfg = VAULTS[chain];

    console.log(`\n▶ Chain: ${chain.toUpperCase()}`);

    const chainApys = {};
    for (const [id, proto] of Object.entries(PROTOCOLS)) {
      if (proto.chains.includes(chain)) {
        chainApys[Number(id)] = getProtocolAPY(Number(id), chain, llamaApyMap);
      }
    }

    console.log(`  Live APYs (${chain}):`);
    for (const [id, apy] of Object.entries(chainApys)) {
      console.log(`    ID${id} ${PROTOCOLS[id].name.padEnd(22)} ${apy.toFixed(2)}%`);
    }

    // ETH-only: check GAIB liquidity, Pendle expiry, ID10/11 performance, ID9 locked metrics
    let specialConditions = { gaib: null, pendle: null, id10: null, id11: null, locked: null };
    if (chain === "ethereum") {
      const sampleVault = new ethers.Contract(vaultCfg.aggressive, VAULT_ABI, provider);
      const [gaibCfg, pendleCfg] = await Promise.all([
        sampleVault.protocols(6).catch(() => null),
        sampleVault.protocols(8).catch(() => null),
      ]);
      if (gaibCfg?.approved && gaibCfg.target !== ethers.ZeroAddress) {
        specialConditions.gaib = await checkGaibLiquidity(provider, gaibCfg.target);
        console.log(`  GAIB pool liquidity: ${fmtUsdc(specialConditions.gaib.liquidityUsdc ?? 0n)} (available: ${specialConditions.gaib.available})`);
      }
      if (pendleCfg?.approved && pendleCfg.target !== ethers.ZeroAddress) {
        specialConditions.pendle = await checkPendleExpiry(provider, pendleCfg.target);
        console.log(`  Pendle market: ${specialConditions.pendle.expiryDate ?? "N/A"} expired=${specialConditions.pendle.isExpired ?? "?"}`);
      }

      // ID10 mPT-sUSDe: check adapter performance before including in targets
      specialConditions.id10 = await checkMptPerformance(provider, MSTABLE_ADAPTER_ETH);
      if (specialConditions.id10.available) {
        chainApys[10] = specialConditions.id10.apyPct;
        console.log(`  ID10 mPT-sUSDe: APY ${specialConditions.id10.apyPct.toFixed(2)}% TVL ${fmtUsdc(specialConditions.id10.totalAssets ?? 0n)} — ELIGIBLE`);
      } else {
        console.log(`  ID10 mPT-sUSDe: ${specialConditions.id10.reason} — EXCLUDED`);
      }

      // ID11 Sky sUSDS: check adapter APY
      specialConditions.id11 = await checkSkyPerformance(provider, SKY_SAVINGS_ADAPTER_ETH);
      if (specialConditions.id11.available) {
        chainApys[11] = specialConditions.id11.apyPct;
        console.log(`  ID11 Sky sUSDS: APY ${specialConditions.id11.apyPct.toFixed(2)}% — ELIGIBLE (all ETH tiers)`);
      } else {
        console.log(`  ID11 Sky sUSDS: ${specialConditions.id11.reason} — EXCLUDED`);
      }

      // ID9 Apyx locked sleeve: read-only metrics (never in optimizer targets)
      specialConditions.locked = await readLockedSleeveMetrics(provider, LOCKED_SLEEVE_MANAGER_ETH);
      if (specialConditions.locked.deployed) {
        console.log(`  ID9 Apyx locked sleeve: ${fmtUsdc(specialConditions.locked.totalLockedUsdc)} total locked (${specialConditions.locked.poolSet ? "pool set ✅" : "pool not set ⚠️"})`);
      } else {
        console.log(`  ID9 Apyx locked sleeve: not deployed${specialConditions.locked.error ? ` (${specialConditions.locked.error})` : ""}`);
      }
    }

    const apyOrderedAll = Object.entries(PROTOCOLS)
      .filter(([, p]) => p.chains.includes(chain))
      .map(([id, p]) => ({ id: Number(id), ...p, apy: chainApys[Number(id)] ?? p.fallbackApy }))
      .sort((a, b) => b.apy - a.apy);

    for (const tier of ["conservative", "balanced", "aggressive"]) {
      const vaultAddr = vaultCfg[tier];
      const label     = `${chain}/${tier}`;

      try {
        const state = await readVaultState(provider, vaultAddr, chain);
        logVaultHeader(label, state, chainApys, tier, chain);

        // specialConditions passed so expired Pendle is excluded from targets
        const targetWeights = computeTargetAllocations(tier, chain, chainApys, state, specialConditions);

        const engineWallet = signer ? await signer.getAddress().catch(() => null) : null;
        const isAuthorized = engineWallet && state.engineAddr.toLowerCase() === engineWallet.toLowerCase();

        if (!isAuthorized && !DRY_RUN) {
          console.log(`  [${label}] ⚠️  Engine wallet ${engineWallet} ≠ vault engine ${state.engineAddr} — read-only`);
        }

        const isEmpty = state.totalAssets === 0n;
        if (isEmpty && DRY_RUN) {
          logTargetAllocations(label, state, targetWeights, chainApys, HYPOTHETICAL_AMOUNT);
          continue;
        }

        if (isEmpty) {
          console.log(`  [${label}] Empty vault — nothing to rebalance`);
          continue;
        }

        logTargetAllocations(label, state, targetWeights, chainApys, null);

        if (isAuthorized || DRY_RUN) {
          await executeRebalance(
            DRY_RUN ? null : signer,
            state,
            targetWeights,
            apyOrderedAll,
            specialConditions,
            label,
            chain,
            chainApys,
          );
        }

      } catch (e) {
        console.log(`  [${label}] ❌ Error: ${e.message.slice(0, 120)}`);
        if (process.env.DEBUG) console.error(e);
      }
    }
  }

  console.log(`\n  Cycle complete: ${new Date().toISOString()}`);
}

// ─── Entry Point ──────────────────────────────────────────────────────────────

async function main() {
  console.log("╔══════════════════════════════════════════════════════════════════════╗");
  console.log("║        Yeeld V2 — Multi-chain Yield Optimizer Engine                ║");
  console.log("╚══════════════════════════════════════════════════════════════════════╝");
  console.log(`Mode: ${DRY_RUN ? "DRY RUN (read-only, shows hypothetical $10K targets for empty vaults)" : "LIVE (will send transactions)"}`);
  console.log(`Chains: Base / Ethereum / Arbitrum`);
  console.log(`Cycle interval: ${CYCLE_INTERVAL_MS / 60000} minutes`);
  console.log(`Drift threshold: ${DRIFT_THRESHOLD_BPS / 100}%  Min move: ${fmtUsdc(MIN_REBALANCE_MOVE)}  Min interval: ${MIN_REBALANCE_INTERVAL_S / 3600}h`);
  console.log(`Gas thresholds: Base $${GAS_PRICE_THRESHOLDS.base}/tx | Arb $${GAS_PRICE_THRESHOLDS.arbitrum}/tx | ETH $${GAS_PRICE_THRESHOLDS.ethereum}/tx`);
  console.log(`Gain/cost ratio: ${MIN_GAIN_COST_RATIO}× minimum\n`);
  console.log(`Tier strategy:`);
  for (const [t, cfg] of Object.entries(TIERS)) console.log(`  ${cfg.label}`);
  console.log();

  // batchMaxCount:1 — public RPCs only return 1 result per batch array
  const providers = {
    base:     new ethers.JsonRpcProvider(RPCS.base,     null, { batchMaxCount: 1 }),
    ethereum: new ethers.JsonRpcProvider(RPCS.ethereum, null, { batchMaxCount: 1 }),
    arbitrum: new ethers.JsonRpcProvider(RPCS.arbitrum, null, { batchMaxCount: 1 }),
  };

  // NonceManager: auto-increments nonce between txs without waiting for confirmation.
  // reset() is called by sendWithRetry on nonce errors to re-read from chain.
  const signers = {};
  if (process.env.PRIVATE_KEY && !DRY_RUN) {
    for (const [chain, provider] of Object.entries(providers)) {
      signers[chain] = new ethers.NonceManager(new ethers.Wallet(process.env.PRIVATE_KEY, provider));
    }
    const addr = new ethers.Wallet(process.env.PRIVATE_KEY).address;
    console.log(`Engine wallet: ${addr}`);
  } else {
    console.log(`Engine wallet: (read-only${DRY_RUN ? " — dry run" : " — no PRIVATE_KEY"})`);
  }

  console.log("\nVerifying RPC connections...");
  await Promise.all(Object.entries(providers).map(async ([chain, p]) => {
    try {
      const bn = await p.getBlockNumber();
      console.log(`  ${chain.padEnd(10)} ✅ block #${bn}`);
    } catch (e) {
      console.log(`  ${chain.padEnd(10)} ❌ ${e.message.slice(0, 60)}`);
    }
  }));

  console.log("\nFetching DefiLlama APY data...");
  let llamaData = await fetchDefiLlamaAPYs();
  console.log(`  Got ${llamaData.length} pools from DefiLlama`);

  await runCycle(providers, signers, llamaData);

  if (ONCE) {
    console.log("\n✅ Single cycle complete. Exiting.");
    process.exit(0);
  }

  console.log(`\nScheduling cycles every ${CYCLE_INTERVAL_MS / 60000} minutes...`);
  setInterval(async () => {
    const fresh = await fetchDefiLlamaAPYs();
    if (fresh.length > 0) llamaData = fresh;
    await runCycle(providers, signers, llamaData);
  }, CYCLE_INTERVAL_MS);
}

main().catch((e) => {
  console.error("Fatal:", e);
  process.exit(1);
});
