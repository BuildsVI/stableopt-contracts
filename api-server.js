/**
 * Yeeld API Server — Railway deployment
 *
 * GET  /health
 *   Health check endpoint for Railway.
 *
 * GET  /api/protocols/live-apys
 *   Returns live APYs for all 10 protocol IDs across Base/Ethereum/Arbitrum.
 *   Cached for 60 seconds. Same filters as the engine (TVL > $1M, APY < 50%).
 *
 * GET  /api/user/:address/locked-positions
 *   Returns the user's Apyx locked position from LockedSleeveManager.
 *   Requires LOCKED_SLEEVE_MANAGER_ETH env var.
 *
 * GET  /api/vaults/stats
 *   Returns totalAssets and sharePrice for all 9 vaults (3 chains × 3 tiers).
 *   Cached for 120 seconds.
 *
 * Deploy to Railway:
 *   railway up  (or connect GitHub repo)
 *   Set env vars: PORT (Railway sets automatically), LOCKED_SLEEVE_MANAGER_ETH
 *
 * Run locally: node api-server.js
 */

import http   from "http";
import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const PORT           = process.env.PORT ?? 3000;
const DEFILLAMA_URL  = "https://yields.llama.fi/pools";
const CACHE_TTL_MS   = 60  * 1000;   // 60-second cache for APY data
const VAULT_TTL_MS   = 120 * 1000;   // 120-second cache for vault stats

const LOCKED_SLEEVE_MANAGER_ETH = process.env.LOCKED_SLEEVE_MANAGER_ETH ?? null;
const SKY_SAVINGS_ADAPTER_ETH   = process.env.SKY_SAVINGS_ADAPTER_ETH   ?? null;

// ─── Protocol registry (mirrors engine) ──────────────────────────────────────

const PROTOCOLS = {
  1:  { name: "Aave V3",              chains: ["base","ethereum","arbitrum"], defiLlamaProject: "aave-v3",    fallbackApy: 4.2,  riskScore: 95                        },
  2:  { name: "Moonwell",             chains: ["base"],                       defiLlamaProject: "moonwell",   fallbackApy: 4.8,  riskScore: 85                        },
  3:  { name: "Morpho Blue",          chains: ["base","ethereum"],            defiLlamaProject: "morpho-blue",fallbackApy: 5.5,  riskScore: 80                        },
  4:  { name: "YO yoUSD",             chains: ["base","ethereum","arbitrum"], defiLlamaProject: null,         fallbackApy: 8.0,  riskScore: 72                        },
  5:  { name: "Upshift upUSDC",       chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 7.5,  riskScore: 78                        },
  6:  { name: "GAIB sAID",            chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 6.0,  riskScore: 70                        },
  7:  { name: "Morpho mTBILL Lender", chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 4.5,  riskScore: 88                        },
  8:  { name: "Pendle PT",            chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 12.0, riskScore: 65, expiryDate: "2026-04-30", deprecated: true },
  9:  { name: "Apyx apyUSD",          chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 12.0, riskScore: 72, lockedSleeve: true     },
  10: { name: "mPT-sUSDe (mStable)",  chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 8.0,  riskScore: 65, maxAlloc: "15%"        },
  11: { name: "Sky sUSDS",            chains: ["ethereum"],                  defiLlamaProject: null,         fallbackApy: 3.6,  riskScore: 90, maxAlloc: "40%", type: "savings_rate" },
};

// ─── On-chain providers (read-only) ──────────────────────────────────────────

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const VAULTS = {
  base:     { conservative: "0x0000000000000000000000000000000000000000", balanced: "0x0000000000000000000000000000000000000000", aggressive: "0x0000000000000000000000000000000000000000" },
  ethereum: { conservative: "0x0000000000000000000000000000000000000000", balanced: "0x0000000000000000000000000000000000000000", aggressive: "0x0000000000000000000000000000000000000000" },
  arbitrum: { conservative: "0x0000000000000000000000000000000000000000", balanced: "0x0000000000000000000000000000000000000000", aggressive: "0x0000000000000000000000000000000000000000" },
};

const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function paused() view returns (bool)",
];

const LOCKED_SLEEVE_ABI = [
  "function totalLockedAssetsUsdc() view returns (uint256)",
  "function getPosition(address user) view returns (uint256 apyShares, uint256 assetsEstimateUsdc, uint256 depositTimestamp, uint256 unlockRequestTs, uint256 unlockAvailableTs, uint8 tier, bool withdrawRequested, int256 daysUntilUnlock)",
];
const SKY_ADAPTER_ABI = [
  "function getCurrentApyBps() view returns (uint256)",
  "function totalAssets() view returns (uint256)",
];

let _ethProvider = null;
function getEthProvider() {
  if (!_ethProvider) _ethProvider = new ethers.JsonRpcProvider(RPCS.ethereum, null, { batchMaxCount: 1 });
  return _ethProvider;
}

const OUR_CHAINS   = new Set(["Ethereum", "Base", "Arbitrum"]);
const CHAIN_MAP    = { base: "Base", ethereum: "Ethereum", arbitrum: "Arbitrum" };
const APY_CAP      = 50;
const MIN_TVL      = 1_000_000;

// ─── Cache ────────────────────────────────────────────────────────────────────

let _cache       = null;
let _cacheTs     = 0;
let _vaultCache  = null;
let _vaultCacheTs = 0;

// ─── DefiLlama fetch ──────────────────────────────────────────────────────────

async function fetchPools() {
  const res = await fetch(DEFILLAMA_URL, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`DefiLlama HTTP ${res.status}`);
  const data = await res.json();
  return data.data ?? [];
}

function filterPools(pools) {
  return pools.filter(p =>
    p.project && p.chain && p.symbol && p.apy != null &&
    p.symbol.toUpperCase().includes("USDC") &&
    OUR_CHAINS.has(p.chain) &&
    (p.tvlUsd || 0) >= MIN_TVL &&
    (p.apy || 0) < APY_CAP
  );
}

// Returns best APY + TVL for a project on a given chain
function bestForProject(filtered, project, chainLabel) {
  const candidates = filtered.filter(p => p.project === project && p.chain === chainLabel);
  if (candidates.length === 0) return null;
  return candidates.sort((a, b) => (b.apy || 0) - (a.apy || 0))[0];
}

// ─── Build response ───────────────────────────────────────────────────────────

async function fetchSkyAdapterApy() {
  if (!SKY_SAVINGS_ADAPTER_ETH) return null;
  try {
    const adapter = new ethers.Contract(SKY_SAVINGS_ADAPTER_ETH, SKY_ADAPTER_ABI, getEthProvider());
    const apyBps = await adapter.getCurrentApyBps();
    return Number(apyBps) / 100;  // bps → percent
  } catch (e) {
    console.warn(`[API] Sky adapter APY fetch failed: ${e.message}`);
    return null;
  }
}

async function buildApyResponse() {
  let filtered = [];
  try {
    const raw = await fetchPools();
    filtered = filterPools(raw);
  } catch (e) {
    console.warn(`[API] DefiLlama fetch failed: ${e.message} — using fallbacks`);
  }

  // Fetch Sky adapter live APY (non-blocking)
  const skyApyPct = await fetchSkyAdapterApy().catch(() => null);

  const now = new Date().toISOString();
  const protocols = [];

  for (const [id, proto] of Object.entries(PROTOCOLS)) {
    const pid = Number(id);

    // Determine status
    let status = "live";
    if (proto.lockedSleeve) status = "locked_opt_in";
    if (proto.deprecated || pid === 8) {
      const expiry = proto.expiryDate ? new Date(proto.expiryDate) : null;
      status = expiry && expiry < new Date() ? "expired" : "deprecated";
    }

    const chainEntries = [];
    for (const chain of ["base", "ethereum", "arbitrum"]) {
      if (!proto.chains.includes(chain) && pid !== 3) {
        // Skip chains this protocol doesn't operate on
        // Exception: Morpho Blue on base is configured but may not have DefiLlama data
        if (!proto.chains.includes(chain)) continue;
      }
      if (!proto.chains.includes(chain)) continue;

      const chainLabel = CHAIN_MAP[chain];
      let apy    = proto.fallbackApy;
      let tvlUsd = null;

      // ID11 Sky sUSDS: use live adapter APY if available
      if (pid === 11 && skyApyPct !== null) {
        apy = skyApyPct;
      } else if (proto.defiLlamaProject) {
        const pool = bestForProject(filtered, proto.defiLlamaProject, chainLabel);
        if (pool) {
          apy    = pool.apy;
          tvlUsd = pool.tvlUsd ?? null;
        }
      }

      chainEntries.push({ chain, apy: parseFloat(apy.toFixed(4)), tvlUsd });
    }

    // For protocols with no chain entries (e.g. Apyx, ID9)
    const apys = chainEntries.map(c => c.apy);

    const entry = {
      id:     pid,
      name:   proto.name,
      chains: chainEntries,
      minApy: apys.length ? Math.min(...apys) : proto.fallbackApy,
      maxApy: apys.length ? Math.max(...apys) : proto.fallbackApy,
      status,
    };

    if (pid === 8) entry.expiry = proto.expiryDate ?? null;
    if (proto.lockedSleeve) entry.locked = true;
    if (proto.maxAlloc) entry.maxAlloc = proto.maxAlloc;
    if (proto.deprecated) entry.deprecated = true;

    protocols.push(entry);
  }

  return {
    updatedAt: now,
    cacheTtlSeconds: CACHE_TTL_MS / 1000,
    protocols,
  };
}

// ─── Vault Stats Builder ──────────────────────────────────────────────────────

async function buildVaultStats() {
  const providers = {};
  for (const [chain, rpc] of Object.entries(RPCS)) {
    providers[chain] = new ethers.JsonRpcProvider(rpc, null, { batchMaxCount: 1 });
  }

  const stats = {};
  const now = new Date().toISOString();

  for (const [chain, tiers] of Object.entries(VAULTS)) {
    stats[chain] = {};
    for (const [tier, addr] of Object.entries(tiers)) {
      try {
        const v = new ethers.Contract(addr, VAULT_ABI, providers[chain]);
        const [totalAssets, sharePrice, totalSupply, paused] = await Promise.all([
          v.totalAssets().catch(() => 0n),
          v.sharePrice().catch(() => 1_000_000n),
          v.totalSupply().catch(() => 0n),
          v.paused().catch(() => false),
        ]);
        stats[chain][tier] = {
          address:      addr,
          totalAssetsUsd: parseFloat((Number(totalAssets) / 1e6).toFixed(2)),
          sharePrice:   parseFloat((Number(sharePrice) / 1e6).toFixed(6)),
          totalShares:  parseFloat((Number(totalSupply) / 1e6).toFixed(4)),
          paused,
        };
      } catch (e) {
        stats[chain][tier] = { address: addr, error: e.message.slice(0, 60) };
      }
    }
  }

  return { updatedAt: now, cacheTtlSeconds: VAULT_TTL_MS / 1000, vaults: stats };
}

// ─── Locked Position Builder ──────────────────────────────────────────────────

async function buildLockedPosition(walletAddr) {
  if (!LOCKED_SLEEVE_MANAGER_ETH) {
    return { deployed: false, note: "LockedSleeveManager not deployed — set LOCKED_SLEEVE_MANAGER_ETH env var" };
  }
  if (!ethers.isAddress(walletAddr)) {
    throw new Error("Invalid Ethereum address");
  }
  const mgr = new ethers.Contract(LOCKED_SLEEVE_MANAGER_ETH, LOCKED_SLEEVE_ABI, getEthProvider());
  const pos = await mgr.getPosition(walletAddr);

  const apyShares = pos.apyShares;
  if (apyShares === 0n) {
    return { address: walletAddr, hasPosition: false };
  }

  const unlockAvailableTs = Number(pos.unlockAvailableTs);
  return {
    address:            walletAddr,
    hasPosition:        true,
    apyShares:          pos.apyShares.toString(),
    assetsEstimateUsdc: parseFloat((Number(pos.assetsEstimateUsdc) / 1e6).toFixed(2)),
    depositTimestamp:   Number(pos.depositTimestamp),
    unlockRequestTs:    Number(pos.unlockRequestTs),
    unlockAvailableTs,
    unlockDate:         unlockAvailableTs > 0 ? new Date(unlockAvailableTs * 1000).toISOString().split("T")[0] : null,
    tier:               Number(pos.tier) === 1 ? "balanced" : Number(pos.tier) === 2 ? "aggressive" : "unknown",
    withdrawRequested:  pos.withdrawRequested,
    daysUntilUnlock:    Number(pos.daysUntilUnlock),
    managerAddress:     LOCKED_SLEEVE_MANAGER_ETH,
  };
}

// ─── Request handler ──────────────────────────────────────────────────────────

function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function json(res, data, status = 200) {
  cors(res);
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data, null, 2));
}

const server = http.createServer(async (req, res) => {
  const url = req.url?.split("?")[0];

  // CORS preflight
  if (req.method === "OPTIONS") {
    cors(res);
    res.writeHead(204);
    res.end();
    return;
  }

  if (url === "/health") {
    json(res, { status: "ok", uptime: process.uptime().toFixed(0) + "s" });
    return;
  }

  if (url === "/api/protocols/live-apys") {
    try {
      if (_cache && Date.now() - _cacheTs < CACHE_TTL_MS) {
        res.setHeader("X-Cache", "HIT");
        json(res, _cache);
        return;
      }
      const data = await buildApyResponse();
      _cache   = data;
      _cacheTs = Date.now();
      res.setHeader("X-Cache", "MISS");
      json(res, data);
    } catch (e) {
      console.error("[API] Error:", e.message);
      json(res, { error: "Internal server error", message: e.message }, 500);
    }
    return;
  }

  if (url === "/api/vaults/stats") {
    try {
      if (_vaultCache && Date.now() - _vaultCacheTs < VAULT_TTL_MS) {
        res.setHeader("X-Cache", "HIT");
        json(res, _vaultCache);
        return;
      }
      const data = await buildVaultStats();
      _vaultCache   = data;
      _vaultCacheTs = Date.now();
      res.setHeader("X-Cache", "MISS");
      json(res, data);
    } catch (e) {
      console.error("[API] Vault stats error:", e.message);
      json(res, { error: "Internal server error", message: e.message }, 500);
    }
    return;
  }

  // /api/user/:address/locked-positions
  const lockedMatch = url?.match(/^\/api\/user\/(0x[0-9a-fA-F]{40})\/locked-positions$/);
  if (lockedMatch) {
    try {
      const data = await buildLockedPosition(lockedMatch[1]);
      json(res, data);
    } catch (e) {
      const status = e.message === "Invalid Ethereum address" ? 400 : 500;
      json(res, { error: e.message }, status);
    }
    return;
  }

  json(res, { error: "Not found", endpoints: ["/health", "/api/protocols/live-apys", "/api/vaults/stats", "/api/user/:address/locked-positions"] }, 404);
});

server.listen(PORT, () => {
  console.log(`╔══════════════════════════════════════════════════════╗`);
  console.log(`║           Yeeld API Server                          ║`);
  console.log(`╚══════════════════════════════════════════════════════╝`);
  console.log(`Listening on port ${PORT}`);
  console.log(`Endpoints:`);
  console.log(`  GET /health`);
  console.log(`  GET /api/protocols/live-apys                   (60s cache)`);
  console.log(`  GET /api/vaults/stats                          (120s cache)`);
  console.log(`  GET /api/user/:address/locked-positions        (live)`);
  console.log(`Locked sleeve manager: ${LOCKED_SLEEVE_MANAGER_ETH ?? "(not set)"}`);
  console.log(`Sky savings adapter:   ${SKY_SAVINGS_ADAPTER_ETH   ?? "(not set)"}`);
});

server.on("error", (e) => {
  console.error("Server error:", e.message);
  process.exit(1);
});
