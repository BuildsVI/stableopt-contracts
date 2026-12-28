/**
 * protocols-registry.js — Single source of truth for all 10 Yeeld V2 protocols.
 *
 * Imported by engine-v2-optimizer.js, telegram-bot.js, and api-server.js.
 * Keeps protocol metadata DRY across all three processes.
 *
 * Fields:
 *   name             Display name.
 *   riskScore        0–100. Drives tier eligibility (Conservative≥85, Balanced≥70, Aggressive≥60).
 *   fallbackApy      APY % used when no live DefiLlama data is available.
 *   chains           Chains where this protocol is targeted by the optimizer.
 *   defiLlamaProject If set, APY is sourced from DefiLlama (filtered TVL>$1M, APY<50%).
 *   lockedSleeve     true → managed by LockedSleeveManager, never by optimizer.
 *   deprecated       true → excluded from optimizer unless specialCondition marks available.
 *   maxAllocationBps If set, per-protocol cap (bps) overrides vault's global maxExposureBps.
 *   emoji            Telegram display emoji.
 */

export const PROTOCOLS = {
  1: {
    name:             "Aave V3",
    riskScore:        95,
    fallbackApy:      4.2,
    chains:           ["base", "ethereum", "arbitrum"],
    defiLlamaProject: "aave-v3",
    emoji:            "🔵",
  },
  2: {
    name:             "Moonwell",
    riskScore:        85,
    fallbackApy:      4.8,
    chains:           ["base"],
    defiLlamaProject: "moonwell",
    emoji:            "🌙",
  },
  3: {
    name:             "Morpho Blue",
    riskScore:        80,
    fallbackApy:      5.5,
    chains:           ["base", "ethereum"],
    defiLlamaProject: "morpho-blue",
    emoji:            "🦋",
  },
  4: {
    name:             "YO yoUSD",
    riskScore:        72,
    fallbackApy:      8.0,
    chains:           ["base", "ethereum", "arbitrum"],
    defiLlamaProject: null,
    emoji:            "🟡",
  },
  5: {
    name:             "Upshift upUSDC",
    riskScore:        78,
    fallbackApy:      7.5,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    emoji:            "📈",
  },
  6: {
    name:             "GAIB sAID",
    riskScore:        70,
    fallbackApy:      6.0,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    emoji:            "🤖",
    // ⚠️ Pool depth ~$5,500 — engine caps at $500/tx and checks poolUsdcLiquidity() each cycle
  },
  7: {
    name:             "Morpho mTBILL Lender",
    riskScore:        88,
    fallbackApy:      4.5,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    emoji:            "🏛",
  },
  8: {
    name:             "Pendle PT",
    riskScore:        65,
    fallbackApy:      12.0,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    deprecated:       true,
    emoji:            "⏰",
    // Deprecated: market PT-superUSDC expired 2026-04-30.
    // Owner must call PendlePTWrapper.setMarket(newAddr) on rotation.
    // Engine excludes this automatically when market.isExpired() == true.
  },
  9: {
    name:             "Apyx apyUSD",
    riskScore:        72,
    fallbackApy:      12.0,
    chains:           ["ethereum"],   // locked sleeve — in optimizer chains[] only for display
    defiLlamaProject: null,
    lockedSleeve:     true,
    emoji:            "🔶",
    // Opt-in locked yield sleeve managed by LockedSleeveManager.sol.
    // 30-day withdrawal cooldown. Balanced + Aggressive tiers only.
    // Engine never targets this protocol. APY ~12% fallback estimate.
  },
  10: {
    name:             "mPT-sUSDe (mStable)",
    riskScore:        65,
    fallbackApy:      8.0,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    maxAllocationBps: 1500,   // 15% max — mStable is a newer protocol, higher concentration risk
    emoji:            "📐",
    // Aggressive ETH only. APY read from MStablePendleSUSDeAdapter.getTrailingApy30d().
    // Excluded from targets if APY < 4% or adapter not deployed.
    // BLOCKED: mPT vault (0xfec2adfa296fe189f53089fd5ccd8c28dd559cf2) does not implement
    // standard ERC-4626 deposit/redeem. Engine auto-skips until vault interface is resolved.
  },
  11: {
    name:             "Sky sUSDS",
    riskScore:        90,
    fallbackApy:      3.6,
    chains:           ["ethereum"],
    defiLlamaProject: null,
    maxAllocationBps: 4000,   // 40% max — Sky/Maker blue-chip, $5.93B TVL
    emoji:            "🌤",
    type:             "savings_rate",
    // All 3 ETH tiers (Conservative, Balanced, Aggressive). riskScore 90.
    // APY read from SkySavingsAdapter.getCurrentApyBps() — tracks Sky Savings Rate (SSR).
    // Current APY: ~3.58%. Route: USDC→DAI (Curve 3pool)→USDS (DaiUsds 1:1)→sUSDS (ERC-4626).
    // Adapter: contracts/src/adapters/SkySavingsAdapter.sol
  },
};

// Convenience lookups
export function getProtocol(id) {
  return PROTOCOLS[id] ?? null;
}

export function getChainProtocols(chainName) {
  return Object.entries(PROTOCOLS)
    .filter(([, p]) => p.chains.includes(chainName) && !p.lockedSleeve)
    .map(([id, p]) => ({ id: Number(id), ...p }));
}

export function getTierEligibleProtocols(chainName, minRiskScore) {
  return getChainProtocols(chainName)
    .filter(p => p.riskScore >= minRiskScore && !p.deprecated);
}
