/**
 * Yeeld Telegram Bot
 *
 * Commands:
 *   /start        — Welcome + prompt for wallet address
 *   /status       — 📊 Portfolio Overview
 *   /allocations  — 📍 Protocol Allocations
 *   /apy          — 📈 Live Protocol APYs
 *   /yield        — 💰 Your Yield Earnings
 *   /help         — 🤖 Yeeld Bot Commands
 *
 * Auto notifications:
 *   - Rebalance alerts (engine appends to rebalance-alerts.json, polled every 30s)
 *   - APY change > 2% alerts (polled every 10 min, max 1 alert per protocol per 6h)
 *   - Daily summary at 09:00 UTC
 *
 * Performance:
 *   - DefiLlama responses cached 5 min in memory
 *   - Vault on-chain data cached 2 min per wallet, refreshed in background
 *   - All 9 vaults + all contract calls within each vault fetched in parallel
 *
 * Run:  node telegram-bot.js
 * Env:  TELEGRAM_BOT_TOKEN  (required)
 */

import TelegramBot from "node-telegram-bot-api";
import { ethers }  from "ethers";
import { readFileSync, writeFileSync, existsSync, statSync } from "fs";
import dotenv from "dotenv";
dotenv.config();

// ─── Config ──────────────────────────────────────────────────────────────────

const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
if (!TOKEN) {
  console.error("Error: TELEGRAM_BOT_TOKEN not set in .env");
  process.exit(1);
}

const USERS_FILE            = "./users.json";
const APY_CACHE_FILE        = "./apy-cache.json";
const REBALANCE_ALERTS_FILE = "./rebalance-alerts.json";
const DEFILLAMA_URL         = "https://yields.llama.fi/pools";

const RPCS = {
  base:     "https://mainnet.base.org",
  ethereum: process.env.ETH_RPC_URL,
  arbitrum: "https://arb1.arbitrum.io/rpc",
};

const VAULTS = {
  base: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  ethereum: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
  arbitrum: {
    conservative: "0x0000000000000000000000000000000000000000",
    balanced:     "0x0000000000000000000000000000000000000000",
    aggressive:   "0x0000000000000000000000000000000000000000",
  },
};

const PROTOCOLS = {
  1:  { name: "Aave V3",              emoji: "🔵", fallbackApy: 4.2,  defiLlamaProject: "aave-v3",     chains: ["base","ethereum","arbitrum"] },
  2:  { name: "Moonwell",             emoji: "🌙", fallbackApy: 4.8,  defiLlamaProject: "moonwell",    chains: ["base"]                       },
  3:  { name: "Morpho Blue",          emoji: "🦋", fallbackApy: 5.5,  defiLlamaProject: "morpho-blue", chains: ["base","ethereum"]            },
  4:  { name: "YO yoUSD",             emoji: "🟡", fallbackApy: 8.0,  defiLlamaProject: null,          chains: ["base","ethereum","arbitrum"] },
  5:  { name: "Upshift upUSDC",       emoji: "📈", fallbackApy: 7.5,  defiLlamaProject: null,          chains: ["ethereum"]                   },
  6:  { name: "GAIB sAID",            emoji: "🤖", fallbackApy: 6.0,  defiLlamaProject: null,          chains: ["ethereum"]                   },
  7:  { name: "Morpho mTBILL",        emoji: "🏛",  fallbackApy: 4.5,  defiLlamaProject: null,          chains: ["ethereum"]                   },
  8:  { name: "Pendle PT",            emoji: "⏰", fallbackApy: 12.0, defiLlamaProject: null,          chains: ["ethereum"], deprecated: true  },
  9:  { name: "Apyx apyUSD",          emoji: "🔶", fallbackApy: 12.0, defiLlamaProject: null,          chains: ["ethereum"], lockedSleeve: true },
  10: { name: "mPT-sUSDe (mStable)", emoji: "📐", fallbackApy: 8.0,  defiLlamaProject: null,          chains: ["ethereum"], maxAlloc: "15%"   },
};

// Deployed helper contracts (Ethereum mainnet) — set via environment after deploy
const LOCKED_SLEEVE_MANAGER_ETH = process.env.LOCKED_SLEEVE_MANAGER_ETH ?? null;
const MSTABLE_ADAPTER_ETH       = process.env.MSTABLE_ADAPTER_ETH       ?? null;

const LOCKED_SLEEVE_ABI = [
  "function totalLockedAssetsUsdc() view returns (uint256)",
  "function getPosition(address user) view returns (uint256 apyShares, uint256 assetsEstimateUsdc, uint256 depositTimestamp, uint256 unlockRequestTs, uint256 unlockAvailableTs, uint8 tier, bool withdrawRequested, int256 daysUntilUnlock)",
  "function curvePool() view returns (address)",
];

const CHAIN_EMOJI    = { base: "🔵", ethereum: "⟠", arbitrum: "🔷" };
const DEFILLAMA_CHAIN = { base: "Base", ethereum: "Ethereum", arbitrum: "Arbitrum" };

const VAULT_ABI = [
  "function totalAssets() view returns (uint256)",
  "function bufferBalance() view returns (uint256)",
  "function sharePrice() view returns (uint256)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address) view returns (uint256)",
  "function protocolAllocations(uint8) view returns (uint256)",
  "function maxExposureBps() view returns (uint256)",
  "function liquidityBufferBps() view returns (uint256)",
];

// ─── Providers ───────────────────────────────────────────────────────────────

const providers = {
  base:     new ethers.JsonRpcProvider(RPCS.base,     null, { batchMaxCount: 1 }),
  ethereum: new ethers.JsonRpcProvider(RPCS.ethereum, null, { batchMaxCount: 1 }),
  arbitrum: new ethers.JsonRpcProvider(RPCS.arbitrum, null, { batchMaxCount: 1 }),
};

// ─── User Store ──────────────────────────────────────────────────────────────
// users.json: { "telegramUserId": { wallet, username, joinedAt }, ... }

function loadUsers() {
  if (!existsSync(USERS_FILE)) return {};
  try { return JSON.parse(readFileSync(USERS_FILE, "utf8")); }
  catch { return {}; }
}

function saveUsers(users) {
  writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function getUser(chatId) {
  return loadUsers()[String(chatId)] ?? null;
}

function setUser(chatId, data) {
  const users = loadUsers();
  users[String(chatId)] = { ...users[String(chatId)], ...data };
  saveUsers(users);
}

// ─── APY Cache (file-based, for alert history across restarts) ────────────────

function loadApyCache() {
  if (!existsSync(APY_CACHE_FILE)) return {};
  try { return JSON.parse(readFileSync(APY_CACHE_FILE, "utf8")); }
  catch { return {}; }
}

function saveApyCache(cache) {
  writeFileSync(APY_CACHE_FILE, JSON.stringify(cache, null, 2));
}

// ─── In-Memory Cache ──────────────────────────────────────────────────────────

let   _llamaMap       = null;
let   _lastLlamaFetch = 0;
const LLAMA_TTL       = 5 * 60 * 1000;   // 5 min

const _vaultCache     = {};               // wallet.toLowerCase() → { wallet, positions, ts }
const VAULT_TTL       = 2 * 60 * 1000;   // 2 min

async function getCachedLlamaMap() {
  if (_llamaMap && Date.now() - _lastLlamaFetch < LLAMA_TTL) return _llamaMap;
  const map     = await fetchDefiLlamaAPYs();
  _llamaMap     = map;
  _lastLlamaFetch = Date.now();
  return map;
}

async function getCachedPositions(wallet) {
  const key   = wallet.toLowerCase();
  const entry = _vaultCache[key];
  if (entry && Date.now() - entry.ts < VAULT_TTL) return entry.positions;
  const positions       = await getUserPositions(wallet);
  _vaultCache[key]      = { wallet, positions, ts: Date.now() };
  return positions;
}

// Refreshes stale wallet caches in the background — called on a timer
async function refreshVaultCacheBackground() {
  const now = Date.now();
  for (const entry of Object.values(_vaultCache)) {
    if (now - entry.ts >= VAULT_TTL) {
      try {
        entry.positions = await getUserPositions(entry.wallet);
        entry.ts        = Date.now();
      } catch { /* silently skip */ }
    }
  }
}

// ─── DefiLlama ───────────────────────────────────────────────────────────────

const OUR_CHAINS = new Set(["Ethereum", "Base", "Arbitrum"]);

// Returns raw pool objects — pre-filtered to USDC + our chains only
async function fetchDefiLlamaAPYs() {
  try {
    const res = await fetch(DEFILLAMA_URL, { signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data  = await res.json();
    const pools = data.data || [];
    return pools.filter(p =>
      p.project && p.chain && p.symbol && p.apy != null &&
      p.symbol.toUpperCase().includes("USDC") &&
      OUR_CHAINS.has(p.chain)
    );
  } catch {
    return [];
  }
}

// Returns the highest-APY pool for a project that passes quality filters.
// Requires TVL > $1M and APY < 50% to exclude illiquid / inflated pools.
function getBestAPY(pools, project, chains = ["Ethereum", "Base", "Arbitrum"]) {
  const filtered = pools.filter(p =>
    p.project === project &&
    p.symbol?.toUpperCase().includes("USDC") &&
    chains.includes(p.chain) &&
    (p.tvlUsd || 0) > 1_000_000 &&
    (p.apy || 0) < 50
  );
  if (filtered.length === 0) return null;
  return filtered.sort((a, b) => (b.apy || 0) - (a.apy || 0))[0];
}

// Returns { protocolId: apy } — best supply APY across all our chains
async function getAllApys() {
  const pools = await getCachedLlamaMap();
  const apys  = {};
  for (const [id, proto] of Object.entries(PROTOCOLS)) {
    let best = proto.fallbackApy;
    if (proto.defiLlamaProject) {
      const pool = getBestAPY(pools, proto.defiLlamaProject);
      if (pool) best = pool.apy;
    }
    apys[Number(id)] = best;
  }
  return apys;
}

// Returns { protocolId: { apy, tvlUsd, chain } } — used for enriched alert messages
async function getAllApyDetails() {
  const pools   = await getCachedLlamaMap();
  const details = {};
  for (const [id, proto] of Object.entries(PROTOCOLS)) {
    if (proto.defiLlamaProject) {
      const pool = getBestAPY(pools, proto.defiLlamaProject);
      details[Number(id)] = pool
        ? { apy: pool.apy, tvlUsd: pool.tvlUsd ?? null, chain: pool.chain }
        : { apy: proto.fallbackApy, tvlUsd: null, chain: null };
    } else {
      details[Number(id)] = { apy: proto.fallbackApy, tvlUsd: null, chain: null };
    }
  }
  return details;
}

// Per-chain APY lookup — used by /allocations to show chain-specific rates
function getChainApys(pools, chain) {
  const chainName = DEFILLAMA_CHAIN[chain];
  const apys      = {};
  for (const [id, proto] of Object.entries(PROTOCOLS)) {
    let apy = proto.fallbackApy;
    if (proto.defiLlamaProject) {
      const pool = getBestAPY(pools, proto.defiLlamaProject, [chainName]);
      if (pool) apy = pool.apy;
    }
    apys[Number(id)] = apy;
  }
  return apys;
}

// ─── On-chain Readers ─────────────────────────────────────────────────────────

async function safeCall(fn, def) {
  try { return await fn(); } catch { return def; }
}

// Reads one vault — all contract calls in parallel
async function readVault(chain, tier, walletAddr) {
  const addr = VAULTS[chain][tier];
  const v    = new ethers.Contract(addr, VAULT_ABI, providers[chain]);

  const [totalAssets, bufferBal, sharePrice, totalSupply, userShares, ...allocsRaw] = await Promise.all([
    safeCall(() => v.totalAssets(),   0n),
    safeCall(() => v.bufferBalance(),  0n),
    safeCall(() => v.sharePrice(),     1_000_000n),
    safeCall(() => v.totalSupply(),    0n),
    walletAddr ? safeCall(() => v.balanceOf(walletAddr), 0n) : Promise.resolve(0n),
    ...Array.from({ length: 10 }, (_, i) => safeCall(() => v.protocolAllocations(i + 1), 0n)),
  ]);

  const allocs = {};
  allocsRaw.forEach((a, i) => { if (a > 0n) allocs[i + 1] = a; });

  return { chain, tier, addr, totalAssets, bufferBal, sharePrice, totalSupply, userShares, allocs };
}

// Reads all 9 vaults in parallel, returns only those where user has shares
async function getUserPositions(wallet) {
  const tasks = [];
  for (const [chain, tiers] of Object.entries(VAULTS)) {
    for (const tier of Object.keys(tiers)) {
      tasks.push(readVault(chain, tier, wallet));
    }
  }
  const results = await Promise.all(tasks);
  return results.filter(v => v.userShares > 0n);
}

// ─── Formatting Helpers ───────────────────────────────────────────────────────

function fmtUsdc(bigint) {
  return `$${(Number(bigint) / 1e6).toFixed(2)}`;
}

function fmtShares(bigint) {
  return (Number(bigint) / 1e6).toFixed(4);
}

function capitalize(s) {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// Yield earned since deposit: (sharePrice - 1.0) × shares
// Returns $ amount and % gain
function computeYield(userShares, sharePrice) {
  const sharePriceF = Number(sharePrice) / 1e6;
  const sharesF     = Number(userShares) / 1e6;
  const principal   = sharesF;                          // 1 share = $1 at deposit
  const current     = sharesF * sharePriceF;
  const earned      = current - principal;
  const yieldPct    = principal > 0 ? (earned / principal) * 100 : 0;
  return { earned, current, principal, sharePriceF, sharesF, yieldPct };
}

// ─── Message Builders ─────────────────────────────────────────────────────────

function buildStatusMessage(positions) {
  if (positions.length === 0) {
    return (
      "📊 *Portfolio Overview*\n\n" +
      "You have no active positions in any Yeeld vault.\n\n" +
      "Deposit USDC at app.yeeld.xyz to get started."
    );
  }

  let totalValue     = 0;
  let totalEarned    = 0;
  let totalPrincipal = 0;

  for (const v of positions) {
    const { earned, current, principal } = computeYield(v.userShares, v.sharePrice);
    totalValue     += current;
    totalEarned    += earned;
    totalPrincipal += principal;
  }

  const totalYieldPct = totalPrincipal > 0 ? (totalEarned / totalPrincipal) * 100 : 0;

  let msg =
    "📊 *Portfolio Overview*\n" +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n" +
    `💼 Total Value:   *$${totalValue.toFixed(2)}*\n` +
    `💰 Total Yield:   *+$${totalEarned.toFixed(4)}* _(+${totalYieldPct.toFixed(4)}%)_\n` +
    `🏦 Active Vaults: ${positions.length}\n` +
    "━━━━━━━━━━━━━━━━━━━━━━━━━━\n\n";

  for (const v of positions) {
    const { earned, current, principal, sharePriceF, yieldPct } = computeYield(v.userShares, v.sharePrice);
    const bufPct = v.totalAssets > 0n
      ? ((Number(v.bufferBal) / Number(v.totalAssets)) * 100).toFixed(1)
      : "0.0";

    const chainEmo = CHAIN_EMOJI[v.chain] || "🌐";
    msg += `${chainEmo} *${v.chain.toUpperCase()} / ${capitalize(v.tier)}*\n`;
    msg += `  💵 Value:        $${current.toFixed(2)}\n`;
    msg += `  💰 Yield:       +$${earned.toFixed(4)} (+${yieldPct.toFixed(4)}%)\n`;
    msg += `  📊 Share Price:  $${sharePriceF.toFixed(6)}\n`;
    msg += `  🏦 Vault TVL:    ${fmtUsdc(v.totalAssets)}\n`;
    msg += `  💧 Buffer:       ${bufPct}%\n\n`;
  }

  return msg.trimEnd();
}

function buildAllocationsMessage(vault, chainApys) {
  const { chain, tier, totalAssets, bufferBal, allocs } = vault;

  if (totalAssets === 0n) {
    return `The ${chain}/${tier} vault is currently empty.`;
  }

  const chainEmo = CHAIN_EMOJI[chain] || "🌐";
  let msg = `📍 *${chainEmo} ${chain.toUpperCase()} / ${capitalize(tier)} — Allocations*\n`;
  msg += `Vault TVL: ${fmtUsdc(totalAssets)}\n\n`;

  // Fixed column widths for monospace alignment
  const W_NAME = 16;
  const W_AMT  = 10;
  const W_PCT  =  7;
  const W_APY  =  7;
  const W_TOT  = W_NAME + W_AMT + W_PCT + W_APY;

  const header  = "Protocol".padEnd(W_NAME) + "Allocated".padStart(W_AMT) + "Weight".padStart(W_PCT) + "APY".padStart(W_APY);
  const divider = "─".repeat(W_TOT);

  let table = header + "\n" + divider + "\n";

  const sortedAllocs = Object.entries(allocs).sort(([, a], [, b]) => Number(b) - Number(a));
  for (const [pid, amt] of sortedAllocs) {
    const name   = (PROTOCOLS[pid]?.name ?? `ID${pid}`).slice(0, W_NAME - 1).padEnd(W_NAME);
    const amtStr = fmtUsdc(amt).padStart(W_AMT);
    const pct    = ((Number(amt) / Number(totalAssets)) * 100).toFixed(1);
    const pctStr = (pct + "%").padStart(W_PCT);
    const apy    = (chainApys?.[Number(pid)] ?? PROTOCOLS[Number(pid)]?.fallbackApy ?? 0).toFixed(2);
    const apyStr = (apy + "%").padStart(W_APY);
    table += name + amtStr + pctStr + apyStr + "\n";
  }

  // Buffer row
  const bufPct    = ((Number(bufferBal) / Number(totalAssets)) * 100).toFixed(1);
  const bufName   = "Buffer (idle)".padEnd(W_NAME);
  const bufAmtStr = fmtUsdc(bufferBal).padStart(W_AMT);
  const bufPctStr = (bufPct + "%").padStart(W_PCT);
  table += bufName + bufAmtStr + bufPctStr + "      —\n";
  table += divider;

  msg += "```\n" + table + "\n```\n";

  // Weighted APY
  let weightedApy = 0;
  for (const [pid, amt] of Object.entries(allocs)) {
    const frac = Number(amt) / Number(totalAssets);
    weightedApy += frac * (chainApys?.[Number(pid)] ?? PROTOCOLS[Number(pid)]?.fallbackApy ?? 0);
  }
  msg += `\n📈 Weighted APY: *${weightedApy.toFixed(2)}%*`;

  return msg;
}

function buildApyMessage(details) {
  let msg = "📈 *Live Protocol APYs* _(USDC, TVL>$1M)_\n\n";
  // Sort by APY descending
  const sorted = Object.entries(details).sort(([, a], [, b]) => b.apy - a.apy);
  for (const [id, info] of sorted) {
    const proto  = PROTOCOLS[id];
    const name   = proto?.name  ?? `Protocol ${id}`;
    const emoji  = proto?.emoji ?? "•";
    const apy    = info.apy;
    const chain  = info.chain  ? ` · ${info.chain}` : "";
    const tvl    = info.tvlUsd ? ` · TVL ${fmtTvl(info.tvlUsd)}` : "";
    const bar    = "█".repeat(Math.max(1, Math.round(apy / 2)));
    msg += `${emoji} *${name}*${chain}\n${apy.toFixed(2)}%${tvl} ${bar}\n\n`;
  }
  return msg;
}

function buildYieldMessage(positions) {
  if (positions.length === 0) {
    return "💰 *Your Yield Earnings*\n\nNo active positions. Deposit USDC to start earning.";
  }

  let msg            = "💰 *Your Yield Earnings*\n\n";
  let totalEarned    = 0;
  let totalValue     = 0;
  let totalPrincipal = 0;

  for (const v of positions) {
    const { earned, current, principal, sharePriceF, yieldPct } = computeYield(v.userShares, v.sharePrice);
    totalEarned    += earned;
    totalValue     += current;
    totalPrincipal += principal;

    const chainEmo = CHAIN_EMOJI[v.chain] || "🌐";
    msg += `${chainEmo} *${v.chain.toUpperCase()} / ${capitalize(v.tier)}*\n`;
    msg += `  Principal:    $${principal.toFixed(2)}\n`;
    msg += `  Current:      $${current.toFixed(2)}\n`;
    msg += `  Yield:       +$${earned.toFixed(4)} _(+${yieldPct.toFixed(4)}%)_\n`;
    msg += `  Share price:  $${sharePriceF.toFixed(6)}\n\n`;
  }

  const totalYieldPct = totalPrincipal > 0 ? (totalEarned / totalPrincipal) * 100 : 0;
  msg += "━━━━━━━━━━━━━━━━━━━━━━━━━━\n";
  msg += `💼 Total: *$${totalValue.toFixed(2)}*\n`;
  msg += `📈 Total Yield: *+$${totalEarned.toFixed(4)}* _(+${totalYieldPct.toFixed(4)}%)_\n`;
  msg += `\n_Yield = (sharePrice − 1.0) × shares held_`;
  return msg;
}

function buildHelpMessage() {
  return `🤖 *Yeeld Bot Commands*

/start — 🔗 Link your wallet
/status — 📊 Portfolio Overview
/allocations — 📍 Protocol Allocations
/apy — 📈 Live Protocol APYs
/yield — 💰 Your Yield Earnings
/locked — 🔒 Apyx locked sleeve position
/summary — 📋 Full portfolio + locked + blended APY
/protocols — 🗂 All 10 protocols with status
/help — 🤖 This command list

*Protocol Legend*
🔵 Aave V3  •  🌙 Moonwell  •  🦋 Morpho Blue
🟡 YO yoUSD  •  📈 Upshift  •  🤖 GAIB sAID
🏛 Morpho mTBILL  •  ⏰ Pendle PT _(deprecated)_
🔶 Apyx apyUSD _(locked opt-in)_  •  📐 mPT-sUSDe

*Auto Notifications*
🔄 Rebalance alerts when engine moves funds
📊 APY alerts when a protocol changes >2% (max 1 per 6h)
📅 Daily summary at 09:00 UTC
🔓 Unlock alert 7 days before Apyx cooldown expires

_Powered by Yeeld — DeFi yield optimization_`;
}

// ─── Bot Setup ────────────────────────────────────────────────────────────────

const bot = new TelegramBot(TOKEN, { polling: true });

const awaitingWallet = new Set();

function sendMsg(chatId, text, opts = {}) {
  return bot.sendMessage(chatId, text, { parse_mode: "Markdown", ...opts });
}

async function editMsg(chatId, messageId, text) {
  return bot.editMessageText(text, { chat_id: chatId, message_id: messageId, parse_mode: "Markdown" });
}

// ─── Command Handlers ─────────────────────────────────────────────────────────

bot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);

  if (user?.wallet) {
    await sendMsg(chatId,
      `👋 Welcome back!\n\nLinked wallet: \`${user.wallet}\`\n\nUse /status to see your positions.`
    );
    return;
  }

  awaitingWallet.add(chatId);
  await sendMsg(chatId,
    `👋 *Welcome to Yeeld Bot*\n\n` +
    `Yeeld optimizes your USDC yield across DeFi protocols on Base, Ethereum, and Arbitrum.\n\n` +
    `To get started, please send your wallet address (0x...):`
  );
});

bot.onText(/\/status/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);
  if (!user?.wallet) {
    await sendMsg(chatId, "Please link your wallet first with /start");
    return;
  }
  const loading = await sendMsg(chatId, "⏳ Loading...");
  try {
    const positions = await getCachedPositions(user.wallet);
    await editMsg(chatId, loading.message_id, buildStatusMessage(positions));
  } catch (e) {
    await bot.editMessageText(`❌ Error: ${e.message}`, { chat_id: chatId, message_id: loading.message_id });
  }
});

bot.onText(/\/allocations/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);
  if (!user?.wallet) {
    await sendMsg(chatId, "Please link your wallet first with /start");
    return;
  }
  const loading = await sendMsg(chatId, "⏳ Loading...");
  try {
    const [positions, llamaMap] = await Promise.all([
      getCachedPositions(user.wallet),
      getCachedLlamaMap(),
    ]);
    if (positions.length === 0) {
      await editMsg(chatId, loading.message_id, "📍 You have no active positions.");
      return;
    }
    await bot.deleteMessage(chatId, loading.message_id).catch(() => {});
    for (const vault of positions) {
      const chainApys = getChainApys(llamaMap, vault.chain);
      await sendMsg(chatId, buildAllocationsMessage(vault, chainApys));
    }
  } catch (e) {
    await bot.editMessageText(`❌ Error: ${e.message}`, { chat_id: chatId, message_id: loading.message_id });
  }
});

bot.onText(/\/apy/, async (msg) => {
  const chatId  = msg.chat.id;
  const loading = await sendMsg(chatId, "⏳ Loading...");
  try {
    const details = await getAllApyDetails();
    await editMsg(chatId, loading.message_id, buildApyMessage(details));
  } catch (e) {
    await bot.editMessageText(`❌ Error: ${e.message}`, { chat_id: chatId, message_id: loading.message_id });
  }
});

bot.onText(/\/yield/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);
  if (!user?.wallet) {
    await sendMsg(chatId, "Please link your wallet first with /start");
    return;
  }
  const loading = await sendMsg(chatId, "⏳ Loading...");
  try {
    const positions = await getCachedPositions(user.wallet);
    await editMsg(chatId, loading.message_id, buildYieldMessage(positions));
  } catch (e) {
    await bot.editMessageText(`❌ Error: ${e.message}`, { chat_id: chatId, message_id: loading.message_id });
  }
});

bot.onText(/\/help/, async (msg) => {
  await sendMsg(msg.chat.id, buildHelpMessage());
});

bot.onText(/\/locked/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);
  if (!user?.wallet) {
    await sendMsg(chatId, "Please link your wallet first with /start");
    return;
  }

  const loading = await sendMsg(chatId, "🔒 Loading Apyx locked position...");

  if (!LOCKED_SLEEVE_MANAGER_ETH) {
    await editMsg(chatId, loading.message_id,
      "🔒 *Apyx Locked Yield Sleeve*\n\n" +
      "⏳ *Status:* Pending deployment\n" +
      "  • LockedSleeveManager not yet deployed to Ethereum\n" +
      "  • Available for Balanced + Aggressive tiers\n" +
      "  • 30-day withdrawal cooldown applies\n\n" +
      "_Fallback APY: ~12% · Risk score: 72 · Chain: Ethereum only_"
    );
    return;
  }

  try {
    const mgr = new ethers.Contract(LOCKED_SLEEVE_MANAGER_ETH, LOCKED_SLEEVE_ABI, providers.ethereum);
    const pos = await mgr.getPosition(user.wallet);

    const apyShares        = pos.apyShares;
    const assetsUsdc       = pos.assetsEstimateUsdc;
    const depositTs        = Number(pos.depositTimestamp);
    const unlockRequestTs  = Number(pos.unlockRequestTs);
    const unlockAvailableTs = Number(pos.unlockAvailableTs);
    const tier             = Number(pos.tier);
    const withdrawRequested = pos.withdrawRequested;
    const daysLeft         = Number(pos.daysUntilUnlock);

    if (apyShares === 0n) {
      await editMsg(chatId, loading.message_id,
        "🔒 *Apyx Locked Yield Sleeve*\n\n" +
        "You have no locked position.\n\n" +
        "To deposit, call `depositToApyx(amount, tier)` on the LockedSleeveManager contract directly.\n\n" +
        `_Manager: \`${LOCKED_SLEEVE_MANAGER_ETH}\`_\n` +
        "_Eligible: Balanced (tier 1) + Aggressive (tier 2) only_"
      );
      return;
    }

    const tierLabel = tier === 1 ? "Balanced" : tier === 2 ? "Aggressive" : "Unknown";
    const valueUsdc = (Number(assetsUsdc) / 1e6).toFixed(2);
    const depositDate = depositTs > 0 ? new Date(depositTs * 1000).toISOString().split("T")[0] : "—";

    let msg = `🔒 *Apyx Locked Yield Sleeve*\n\n`;
    msg += `*Tier:* ${tierLabel}\n`;
    msg += `*Value:* $${valueUsdc} USDC\n`;
    msg += `*Deposited:* ${depositDate}\n\n`;

    if (!withdrawRequested) {
      msg += `*Status:* Earning yield 🟢\n`;
      msg += `*Next step:* Call \`requestWithdrawApyx()\` to start 30-day cooldown\n`;
    } else if (daysLeft > 0) {
      const unlockDate = new Date(unlockAvailableTs * 1000).toISOString().split("T")[0];
      msg += `*Status:* Withdraw requested ⏳\n`;
      msg += `*Unlock date:* ${unlockDate} (${daysLeft} days remaining)\n`;
      if (daysLeft <= 7) {
        msg += `\n⚡ *Almost ready to claim!* Call \`claimApyx()\` after ${unlockDate}`;
      }
    } else {
      msg += `*Status:* Ready to claim ✅\n`;
      msg += `*Action:* Call \`claimApyx()\` to receive USDC`;
    }

    msg += `\n\n_Manager: \`${LOCKED_SLEEVE_MANAGER_ETH.slice(0, 10)}...\`_`;
    await editMsg(chatId, loading.message_id, msg);
  } catch (e) {
    await editMsg(chatId, loading.message_id, `❌ Error reading position: ${e.message.slice(0, 100)}`);
  }
});

// ─── /summary ────────────────────────────────────────────────────────────────

bot.onText(/\/summary/, async (msg) => {
  const chatId = msg.chat.id;
  const user   = getUser(chatId);
  if (!user?.wallet) {
    await sendMsg(chatId, "Please link your wallet first with /start");
    return;
  }

  const loading = await sendMsg(chatId, "📋 Building your summary...");
  try {
    const positions = await getUserPositions(user.wallet);
    const apys      = await fetchCachedApys();

    let totalValueUsd  = 0;
    let totalEarned    = 0;
    let totalPrincipal = 0;
    let weightedApyNum = 0;
    let lastRebalance  = "—";

    let msg = "📋 *Portfolio Summary*\n\n";

    // Optimizer positions — compute blended APY from per-protocol allocations × APY
    for (const v of positions) {
      const { earned, current, principal } = computeYield(v.userShares, v.sharePrice);
      totalValueUsd  += current;
      totalEarned    += earned;
      totalPrincipal += principal;

      // Blended APY contribution: each protocol's allocation fraction × its live APY
      const allocMap = v.allocs ?? {};
      for (const [pid, allocBn] of Object.entries(allocMap)) {
        const allocFrac = v.totalAssets > 0n ? Number(allocBn) / Number(v.totalAssets) : 0;
        const proto = PROTOCOLS[Number(pid)];
        if (!proto) continue;
        const protApy = proto.defiLlamaProject
          ? (apys[`${proto.defiLlamaProject}:${DEFILLAMA_CHAIN[v.chain]}`] ?? proto.fallbackApy)
          : proto.fallbackApy;
        weightedApyNum += allocFrac * current * protApy;
      }
    }

    // Locked sleeve
    let lockedUsdc = 0;
    let lockedDaysLeft = null;
    if (LOCKED_SLEEVE_MANAGER_ETH) {
      try {
        const mgr = new ethers.Contract(LOCKED_SLEEVE_MANAGER_ETH, LOCKED_SLEEVE_ABI, providers.ethereum);
        const pos = await mgr.getPosition(user.wallet);
        if (pos.apyShares > 0n) {
          lockedUsdc = Number(pos.assetsEstimateUsdc) / 1e6;
          lockedDaysLeft = Number(pos.daysUntilUnlock);
        }
      } catch { /* non-critical */ }
    }

    const totalWithLocked = totalValueUsd + lockedUsdc;
    // Blended APY = (sum of allocation-weighted APYs + locked sleeve estimate) / total value
    const lockedApyContrib = lockedUsdc * 12.0;  // Apyx fallback ~12%
    const blendedApy = totalWithLocked > 0
      ? (weightedApyNum + lockedApyContrib) / totalWithLocked
      : 0;

    msg += `*Total Value:* $${totalWithLocked.toFixed(2)}\n`;
    msg += `  Optimizer:    $${totalValueUsd.toFixed(2)}\n`;
    if (lockedUsdc > 0) {
      msg += `  Apyx locked:  $${lockedUsdc.toFixed(2)}`;
      if (lockedDaysLeft !== null && lockedDaysLeft >= 0) {
        msg += lockedDaysLeft === 0 ? " ✅ ready to claim" : ` ⏳ ${lockedDaysLeft}d until unlock`;
      }
      msg += "\n";
    }
    msg += `\n*Blended APY:* ~${blendedApy.toFixed(2)}%\n`;
    msg += `*Total Yield:* +$${totalEarned.toFixed(4)}\n`;

    // Last rebalance from alerts file
    try {
      const lines = readFileSync(REBALANCE_ALERTS_FILE, "utf8").trim().split("\n").filter(Boolean);
      const last  = JSON.parse(lines[lines.length - 1]);
      const minsAgo = Math.floor((Date.now() - last.timestamp) / 60000);
      lastRebalance = `${minsAgo}min ago (${last.chain}/${last.tier})`;
    } catch { /* file may not exist yet */ }
    msg += `*Last rebalance:* ${lastRebalance}\n`;

    msg += `\n_Use /allocations for breakdown · /locked for Apyx detail_`;
    await editMsg(chatId, loading.message_id, msg);
  } catch (e) {
    await editMsg(chatId, loading.message_id, `❌ Error: ${e.message.slice(0, 100)}`);
  }
});

// ─── /protocols ───────────────────────────────────────────────────────────────

bot.onText(/\/protocols/, async (msg) => {
  const chatId = msg.chat.id;
  const loading = await sendMsg(chatId, "🗂 Loading protocols...");
  try {
    const apys = await fetchCachedApys();

    let text = "🗂 *All Protocols*\n\n";
    for (const [id, p] of Object.entries(PROTOCOLS)) {
      let apy = p.fallbackApy;
      if (p.defiLlamaProject) {
        for (const chain of (p.chains ?? [])) {
          const key = `${p.defiLlamaProject}:${DEFILLAMA_CHAIN[chain]}`;
          if (apys[key] != null) { apy = apys[key]; break; }
        }
      }

      let status = "✅ Live";
      if (p.lockedSleeve) status = "🔒 Locked opt-in";
      else if (p.deprecated) status = "❌ Deprecated";

      const chainsStr = (p.chains ?? []).map(c => c.charAt(0).toUpperCase() + c.slice(1)).join(", ") || "—";
      const maxStr    = p.maxAlloc ? ` · max ${p.maxAlloc}` : "";

      text += `${p.emoji} *ID${id} ${p.name}*\n`;
      text += `  APY: ~${apy.toFixed(1)}%  ·  ${chainsStr}${maxStr}\n`;
      text += `  ${status}\n\n`;
    }
    text += `_APYs from DefiLlama (live pools) or fallback estimates_`;
    await editMsg(chatId, loading.message_id, text);
  } catch (e) {
    await editMsg(chatId, loading.message_id, `❌ Error: ${e.message.slice(0, 100)}`);
  }
});

// ─── Wallet Linking (free-text handler) ──────────────────────────────────────

bot.on("message", async (msg) => {
  const chatId = msg.chat.id;
  const text   = msg.text?.trim();

  if (!text || text.startsWith("/")) return;
  if (!awaitingWallet.has(chatId)) return;

  if (!ethers.isAddress(text)) {
    await sendMsg(chatId, "❌ Invalid Ethereum address. Please send a valid 0x address:");
    return;
  }

  const wallet = ethers.getAddress(text);
  awaitingWallet.delete(chatId);

  setUser(chatId, {
    wallet,
    username: msg.from?.username ?? null,
    joinedAt: new Date().toISOString(),
  });

  await sendMsg(chatId,
    `✅ Wallet linked: \`${wallet}\`\n\n` +
    `Use /status to see your positions, or /help for all commands.`
  );
});

// ─── Auto Notifications ───────────────────────────────────────────────────────

async function broadcast(text) {
  const users = loadUsers();
  for (const [chatId, user] of Object.entries(users)) {
    if (!user?.wallet) continue;
    try { await sendMsg(Number(chatId), text); }
    catch (e) {
      if (!e.message.includes("blocked")) console.error(`Broadcast error ${chatId}: ${e.message}`);
    }
  }
}

// APY change alerts — poll every 10 minutes
const MIN_APY_CHANGE      = 2.0;                    // minimum absolute % change to trigger alert
const MIN_ALERT_INTERVAL  = 6 * 60 * 60 * 1000;    // 6 hours between alerts per protocol

// lastAlertTime is persisted inside the APY cache file under key "_alertTs"
// so it survives bot restarts (prevents re-alerting on every startup)
function loadLastAlertTimes() {
  const cache = loadApyCache();
  return cache._alertTs || {};
}

function saveLastAlertTime(protocol, ts) {
  const cache = loadApyCache();
  if (!cache._alertTs) cache._alertTs = {};
  cache._alertTs[protocol] = ts;
  saveApyCache(cache);
}

function shouldAlert(protocol, oldApy, newApy) {
  if (Math.abs(newApy - oldApy) < MIN_APY_CHANGE) return false;
  const alertTs = loadLastAlertTimes();
  const lastTime = alertTs[protocol] || 0;
  if (Date.now() - lastTime < MIN_ALERT_INTERVAL) return false;
  saveLastAlertTime(protocol, Date.now());
  return true;
}

function fmtTvl(tvlUsd) {
  if (!tvlUsd) return "N/A";
  if (tvlUsd >= 1e9) return `$${(tvlUsd / 1e9).toFixed(2)}B`;
  if (tvlUsd >= 1e6) return `$${(tvlUsd / 1e6).toFixed(1)}M`;
  return `$${tvlUsd.toFixed(0)}`;
}

async function checkApyChanges() {
  const details  = await getAllApyDetails();
  const cached   = loadApyCache();
  const alerts   = [];

  for (const [id, info] of Object.entries(details)) {
    const { apy, tvlUsd, chain } = info;
    const prev  = cached[id];
    const proto = PROTOCOLS[id];
    const name  = proto?.name  ?? `Protocol ${id}`;
    const emoji = proto?.emoji ?? "•";

    if (prev != null && shouldAlert(name, prev, apy)) {
      const dir    = apy > prev ? "📈" : "📉";
      const change = (apy - prev).toFixed(2);
      const sign   = apy > prev ? "+" : "";
      let alert = `${dir} *APY Alert:* ${emoji} ${name}\n`;
      alert    += `  Asset: USDC\n`;
      alert    += `  Chain: ${chain ?? "—"}\n`;
      alert    += `  Supply APY: ${prev.toFixed(2)}% → ${apy.toFixed(2)}% (${sign}${change}%)\n`;
      alert    += `  Pool TVL: ${fmtTvl(tvlUsd)}`;
      alerts.push(alert);
    }

    cached[id] = apy;
  }

  saveApyCache(cached);

  if (alerts.length > 0) {
    await broadcast("📊 *APY Update*\n\n" + alerts.join("\n\n"));
  }
}

// Daily summary at 09:00 UTC
async function sendDailySummary() {
  const users = loadUsers();

  for (const [chatId, user] of Object.entries(users)) {
    if (!user?.wallet) continue;
    try {
      const [positions, apys] = await Promise.all([
        getUserPositions(user.wallet),
        getAllApys(),
      ]);
      if (positions.length === 0) continue;

      let totalValue     = 0;
      let totalEarned    = 0;
      let totalPrincipal = 0;

      for (const v of positions) {
        const { earned, current, principal } = computeYield(v.userShares, v.sharePrice);
        totalValue     += current;
        totalEarned    += earned;
        totalPrincipal += principal;
      }

      let weightedApy = 0;
      let totalShares = 0;
      for (const v of positions) {
        const sharesF = Number(v.userShares) / 1e6;
        totalShares  += sharesF;
        for (const [pid, amt] of Object.entries(v.allocs)) {
          const frac = Number(amt) / Number(v.totalAssets);
          weightedApy += sharesF * frac * (apys[Number(pid)] ?? PROTOCOLS[Number(pid)]?.fallbackApy ?? 0);
        }
      }
      if (totalShares > 0) weightedApy /= totalShares;

      const totalYieldPct = totalPrincipal > 0 ? (totalEarned / totalPrincipal) * 100 : 0;

      const summary =
        `📅 *Daily Summary — ${new Date().toISOString().split("T")[0]}*\n\n` +
        `💼 Portfolio: *$${totalValue.toFixed(2)}* across ${positions.length} vault${positions.length > 1 ? "s" : ""}\n` +
        `💰 Yield earned: *+$${totalEarned.toFixed(4)}* _(+${totalYieldPct.toFixed(4)}%)_\n` +
        `📈 Weighted APY: ${weightedApy.toFixed(2)}%\n\n` +
        `_Use /status for details_`;

      await sendMsg(Number(chatId), summary);
    } catch (e) {
      if (!e.message.includes("blocked")) console.error(`Daily summary error ${chatId}: ${e.message}`);
    }
  }
}

function scheduleDailySummary() {
  const now  = new Date();
  const next = new Date();
  next.setUTCHours(9, 0, 0, 0);
  if (next <= now) next.setUTCDate(next.getUTCDate() + 1);
  const msUntil = next - now;

  setTimeout(() => {
    sendDailySummary().catch(console.error);
    setInterval(() => sendDailySummary().catch(console.error), 24 * 60 * 60 * 1000);
  }, msUntil);

  console.log(`  Daily summary scheduled for ${next.toISOString()}`);
}

function scheduleApyPolling() {
  checkApyChanges().catch(console.error);
  setInterval(() => checkApyChanges().catch(console.error), 10 * 60 * 1000);
  console.log("  APY polling active (every 10 min, alert threshold ≥2%, cooldown 6h per protocol)");
}

function scheduleVaultCacheRefresh() {
  setInterval(() => refreshVaultCacheBackground().catch(console.error), VAULT_TTL);
  console.log("  Vault cache refresh active (every 2 min)");
}

// ─── Rebalance Alerts (append-log from engine) ───────────────────────────────
// engine-v2-optimizer.js appends one JSON line per rebalance to rebalance-alerts.json.
// The bot tracks how many lines it has already processed and sends new ones.

let rebalanceAlertsProcessed = 0;

function buildRebalanceAlertMessage(ev) {
  const { chain, tier, actions, newAllocations } = ev;
  const chainEmo = CHAIN_EMOJI[chain] || "🌐";
  let msg = `🔄 *Rebalance Executed*\n${chainEmo} ${chain?.toUpperCase() ?? "?"} / ${capitalize(tier ?? "")}\n\n`;

  // Apyx (ID 9) is a locked sleeve — excluded from optimizer rebalance alerts.
  // Its updates appear under "Locked Position Update" via /locked command.
  const rebalanceActions = (actions ?? []).filter(a => a.pid !== 9);

  if (rebalanceActions.length) {
    for (const a of rebalanceActions) {
      const arrow  = a.type === "withdraw" ? "⬅️" : "➡️";
      const verb   = a.type === "withdraw" ? "Withdrew" : "Deposited";
      const prep   = a.type === "withdraw" ? "from" : "to";
      const amount = typeof a.amount === "number" ? a.amount.toFixed(2) : "?";
      msg += `${arrow} ${verb} $${amount} ${prep} ${a.protocol ?? `ID${a.pid}`}\n`;
    }
  } else {
    msg += "_No optimizer movements in this rebalance_\n";
  }

  if (newAllocations) {
    msg += "\n*New allocations:*\n";
    for (const [proto, pct] of Object.entries(newAllocations)) {
      msg += `  • ${proto}: ${pct}\n`;
    }
  }
  return msg;
}

async function checkRebalanceAlerts() {
  if (!existsSync(REBALANCE_ALERTS_FILE)) return;
  try {
    const content  = readFileSync(REBALANCE_ALERTS_FILE, "utf8");
    const lines    = content.trim().split("\n").filter(l => l.trim());
    const newLines = lines.slice(rebalanceAlertsProcessed);
    if (newLines.length === 0) return;

    rebalanceAlertsProcessed = lines.length;

    for (const line of newLines) {
      try {
        const ev  = JSON.parse(line);
        const msg = buildRebalanceAlertMessage(ev);
        await broadcast(msg);
      } catch { /* skip malformed lines */ }
    }
  } catch (e) {
    console.error("Rebalance alert read error:", e.message);
  }
}

// ─── Apyx Unlock Notifications ───────────────────────────────────────────────
// Polls each linked wallet's LockedSleeveManager position once per hour.
// Sends one alert when daysUntilUnlock <= 7 (and another when == 0 — ready to claim).
// Persisted via apy-cache.json under _unlockAlerts key to survive restarts.

const UNLOCK_ALERT_DAYS_EARLY = 7;  // alert N days before unlock

function loadUnlockAlerts() {
  try {
    const raw = JSON.parse(readFileSync(APY_CACHE_FILE, "utf8"));
    return raw._unlockAlerts ?? {};
  } catch { return {}; }
}

function saveUnlockAlerts(map) {
  let raw = {};
  try { raw = JSON.parse(readFileSync(APY_CACHE_FILE, "utf8")); } catch {}
  raw._unlockAlerts = map;
  try { writeFileSync(APY_CACHE_FILE, JSON.stringify(raw)); } catch {}
}

let unlockAlertsSent = loadUnlockAlerts();

async function checkUnlockNotifications() {
  if (!LOCKED_SLEEVE_MANAGER_ETH) return;
  const users = loadUsers();
  const mgr   = new ethers.Contract(LOCKED_SLEEVE_MANAGER_ETH, LOCKED_SLEEVE_ABI, providers.ethereum);

  for (const [chatId, user] of Object.entries(users)) {
    if (!user?.wallet) continue;
    try {
      const pos = await mgr.getPosition(user.wallet).catch(() => null);
      if (!pos || pos.apyShares === 0n) continue;

      const daysLeft = Number(pos.daysUntilUnlock);
      const unlockTs = Number(pos.unlockAvailableTs);
      const key      = `${user.wallet}:${unlockTs}`;

      // Alert: 7 days early
      if (daysLeft > 0 && daysLeft <= UNLOCK_ALERT_DAYS_EARLY && !unlockAlertsSent[`${key}:early`]) {
        const unlockDate = new Date(unlockTs * 1000).toISOString().split("T")[0];
        const valueStr = (Number(pos.assetsEstimateUsdc) / 1e6).toFixed(2);
        await sendMsg(Number(chatId),
          `🔓 *Apyx Unlock Coming Soon*\n\n` +
          `Your $${valueStr} locked position unlocks in *${daysLeft} days* (${unlockDate}).\n\n` +
          `After that date, call \`claimApyx()\` on LockedSleeveManager to receive your USDC.`
        ).catch(() => {});
        unlockAlertsSent[`${key}:early`] = Date.now();
        saveUnlockAlerts(unlockAlertsSent);
      }

      // Alert: ready to claim
      if (daysLeft === 0 && !unlockAlertsSent[`${key}:ready`]) {
        const valueStr = (Number(pos.assetsEstimateUsdc) / 1e6).toFixed(2);
        await sendMsg(Number(chatId),
          `✅ *Apyx Position Ready to Claim*\n\n` +
          `Your $${valueStr} locked position is now *unlocked and claimable*.\n\n` +
          `Call \`claimApyx()\` on LockedSleeveManager (\`${LOCKED_SLEEVE_MANAGER_ETH.slice(0, 10)}...\`) to receive your USDC.`
        ).catch(() => {});
        unlockAlertsSent[`${key}:ready`] = Date.now();
        saveUnlockAlerts(unlockAlertsSent);
      }
    } catch { /* skip this user */ }
  }
}

function scheduleUnlockNotifications() {
  if (!LOCKED_SLEEVE_MANAGER_ETH) {
    console.log("  Unlock notifications: disabled (LOCKED_SLEEVE_MANAGER_ETH not set)");
    return;
  }
  checkUnlockNotifications().catch(console.error);
  setInterval(() => checkUnlockNotifications().catch(console.error), 60 * 60 * 1000);
  console.log("  Unlock notification polling active (every 1h, alert ≤7 days before unlock)");
}

// ─── Startup ──────────────────────────────────────────────────────────────────

console.log("╔══════════════════════════════════════════════════════╗");
console.log("║         Yeeld Telegram Bot                          ║");
console.log("╚══════════════════════════════════════════════════════╝");
console.log(`Bot token: ${TOKEN.slice(0, 8)}...`);
console.log(`Users file: ${USERS_FILE}`);
console.log(`Starting polling...\n`);

scheduleDailySummary();
scheduleApyPolling();
scheduleVaultCacheRefresh();
scheduleUnlockNotifications();

// Poll rebalance-alerts.json (written by engine) every 30 seconds
setInterval(() => checkRebalanceAlerts().catch(console.error), 30 * 1000);

bot.on("polling_error", (err) => console.error("Polling error:", err.message));
bot.on("error",         (err) => console.error("Bot error:",     err.message));

console.log("✅ Bot is running. Press Ctrl+C to stop.\n");
