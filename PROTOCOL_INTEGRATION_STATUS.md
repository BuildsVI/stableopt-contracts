# StableOpt V2 — Protocol Integration Status

**Last updated:** 2026-05-14
**Vaults:** 9 total (3 Conservative / 3 Balanced / 3 Aggressive) on Base, Ethereum, Arbitrum
**Protocols:** 11 registered (10 optimizer-managed + 1 locked sleeve)
**Contract:** `StableOptVaultV2` — supports interfaceType 0 (Aave), 1 (Compound), 2 (Morpho), 3 (ERC-4626)

---

## ✅ INTEGRATED & LIVE

### Protocol ID 1 — Aave V3
- **InterfaceType:** 0 (INTERFACE_AAVE)
- **Chains:** Base, Ethereum, Arbitrum (all 9 vaults)
- **Addresses:**
  - Ethereum: `0x87870Bca3F3fD6335C3F4ce8392D69350B4fA4E2`
  - Base: `0xA238Dd80C259a72e81d7e4664a9801593F98d1c5`
  - Arbitrum: `0x794a61358D6845594F94dc1DB02A252b5b4814aD`

### Protocol ID 2 — Moonwell (Compound-style)
- **InterfaceType:** 1 (INTERFACE_COMPOUND)
- **Chains:** Base (Balanced + Aggressive only)

### Protocol ID 3 — Morpho Blue
- **InterfaceType:** 2 (INTERFACE_MORPHO)
- **Chains:** Ethereum (Balanced + Aggressive), Base (Balanced + Aggressive)
- **Base Market:** USR/USDC — configured 2026-05-08 ✅
  - loanToken: `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` (USDC)
  - collateralToken: `0x35E5dB674D8e93a03d814FA0ADa70731efe8a4b9` (USR)
  - oracle: `0xa40E4a5C4ff8ec8ae05648A4F34E02CeD8Ae9EFB`
  - irm: `0x46415998764C29aB2a25CbeA6254146D50D22687`
  - lltv: 91.5%  |  TVL: $1.37M
  - Configure txs (Base):
    - Conservative: `0x<tx-hash-redacted>`
    - Balanced:     `0x<tx-hash-redacted>`
    - Aggressive:   `0x<tx-hash-redacted>`

### Protocol ID 4 — YO Protocol yoUSD
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Contract:** `0x0000000f2eB9f69274678c76222B35eEc7588a65` (same on all chains)
- **Chains:** Base ✅, Ethereum ✅, Arbitrum ✅ (all 9 vaults)

### Protocol ID 5 — Upshift upUSDC
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Contract:** `0x80E1048eDE66ec4c364b4F22C8768fc657FF6A42`
- **Chains:** Ethereum only (3 vaults) ✅

### Protocol ID 6 — GAIB sAID Wrapper
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Wrapper Contract:** `0x0000000000000000000000000000000000000000` (Ethereum)
- **Chains:** Ethereum only ✅
- **⚠️ LIQUIDITY WARNING:** AID/USDC Curve pool ~$5,444 USDC. Max $500/tx.
- **Contracts:** AID `0x18F52B3fb465118731d9e0d276d4Eb3599D57596` · sAID `0xB3B3c527BA57cd61648e2EC2F5e006A0B390A9F8` · Curve `0xC4Ad0f4a231E8071dCCcbbaDfcdF78935d7C41c3`

### Protocol ID 7 — Morpho mTBILL Lender Wrapper
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Wrapper Contract:** `0x0000000000000000000000000000000000000000` (Ethereum)
- **Chains:** Ethereum only ✅
- **Market ID:** `0x3924d0c6a624892fd2f26e1f920c30a1ccd010cc3af03e1e0678a3760aebee7a`

### Protocol ID 9 — Apyx apyUSD (Locked Sleeve)
- **Architecture:** User opt-in Locked Yield Sleeve — NOT managed by optimizer.
- **Manager Contract:** `0x0000000000000000000000000000000000000000` (**deployed ✅ 2026-05-14**)
- **Deploy TX:** `0x<tx-hash-redacted>`
- **Etherscan:** https://etherscan.io/address/0x0000000000000000000000000000000000000000
- **Flow:** USDC → apxUSD (Curve 0xE1B96555BbecA40E583BbB41a11C68Ca4706A414, $25.5M TVL) → apyUSD (ERC-4626)
- **Withdrawal:** 30-day cooldown (user initiates, engine never touches)
- **Eligible tiers:** Balanced + Aggressive only (Conservative blocked by 30-day lockup risk)
- **Curve pool:** `0xE1B96555BbecA40E583BbB41a11C68Ca4706A414` — USDC idx=1, apxUSD idx=0
- **Tokens:** apxUSD `0x98A878b1Cd98131B271883B390f68D2c90674665` · apyUSD `0x38EEb52F0771140d10c4E9A9a72349A329Fe8a6A`
- **Env:** `LOCKED_SLEEVE_MANAGER_ETH=0x0000000000000000000000000000000000000000`

### Protocol ID 10 — mPT-sUSDe (mStable auto-rollover)
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Adapter:** `0x0000000000000000000000000000000000000000` (**deployed ✅ 2026-05-14**)
- **Etherscan:** https://etherscan.io/address/0x0000000000000000000000000000000000000000
- **Status:** ⚠️ DEPLOYED but ENGINE SKIPS — mPT vault (`0xfec2adfa...`) does NOT implement standard ERC-4626. `deposit()`/`redeem()` revert. Engine auto-excludes because `getTrailingApy30d()` returns 0 < 4% minimum gate.
- **Chains:** Ethereum only (Aggressive vault configured)
- **Max allocation:** 15% (`maxAllocationBps: 1500`)
- **Engine guards:** Excluded if APY < 4% or adapter not deployed (currently excluded)
- **Curve pool used:** `0x02950460E2b9529D0E00284A5fA2d7bDF3fA4d72` (USDe/USDC, $697k TVL), USDe idx=0, USDC idx=1
- **Key addresses:**
  - USDe: `0x4c9EDD5852cd905f086C759E8383e09bff1E68B3`
  - sUSDe: `0x9D39A5DE30e57443BfF2A8307A4256c8797A3497`
  - mPT vault: `0xfec2adfa296fe189f53089fd5ccd8c28dd559cf2` (UUPS proxy, non-standard)
- **Env:** `MSTABLE_ADAPTER_ETH=0x0000000000000000000000000000000000000000`
- **To activate:** mStable must fix vault ERC-4626 interface. Then engine auto-includes when APY ≥ 4%.

### Protocol ID 11 — Sky sUSDS
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Adapter:** `0x0000000000000000000000000000000000000000` (**deployed ✅ 2026-05-14**)
- **Deploy TX:** `0x<tx-hash-redacted>`
- **Etherscan:** https://etherscan.io/address/0x0000000000000000000000000000000000000000
- **Chains:** Ethereum all 3 tiers (Conservative, Balanced, Aggressive) — riskScore 90
- **Current APY:** ~3.58% (Sky Savings Rate, reads live from sUSDS contract)
- **Max allocation:** 40% (`maxAllocationBps: 4000`)
- **TVL:** $5.93B (sUSDS, Sky/MakerDAO)
- **Flow:** USDC → DAI (Curve 3pool 0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7) → USDS (DaiUsds 1:1 migration 0x3225737a9Bbb6473CB4a45b7244ACa2BeFdB276A) → sUSDS (ERC-4626)
- **Configure TXs (Ethereum vaults):**
  - Conservative: `0x<tx-hash-redacted>`
  - Balanced: `0x<tx-hash-redacted>`
  - Aggressive: `0x<tx-hash-redacted>`
- **APY deploy-time:** 358 bps (3.58%)
- **Env:** `SKY_SAVINGS_ADAPTER_ETH=0x0000000000000000000000000000000000000000`

---

## ❌ DEPRECATED

### Protocol ID 8 — Pendle PT Wrapper
- **InterfaceType:** 3 (INTERFACE_ERC4626)
- **Wrapper Contract:** `0x0000000000000000000000000000000000000000` (Ethereum)
- **Status:** ❌ EXPIRED — Market PT-superUSDC expired 2026-04-30
- **Engine behavior:** Automatically excluded when `isExpired=true`. No manual intervention needed.
- **Replacement:** Protocol ID 10 (mPT-sUSDe mStable) — auto-rollover, no manual rotation.
- **If rotating:** Owner calls `PendlePTWrapper.setMarket(newMarketAddr)` with next active PT market.

---

## ❌ BLOCKED — Insufficient DEX Liquidity

### Midas mTBILL / mBASIS
- No viable USDC DEX liquidity on Ethereum or Base mainnet
- Indirect exposure via Protocol ID 7 (Morpho mTBILL Lender)

### Yuzu Money yzUSD / syzUSD
- Deployed on Plasma L2 only — incompatible chain

---

## 🔧 Engine Rules (engine-v2-optimizer.js — updated 2026-05-08)

### Rebalance gate (4 conditions all must pass):
1. **Drift > 10%** between target and current allocation
2. **Amount ≥ $50** total to move (below this, gas exceeds yield)
3. **≥ 6h** since last on-chain rebalance of that vault (in-process memory)
4. **Expected daily gain ≥ 3× gas cost** (gain = movedAmount × ΔaverageAPY / 365)

### Cycle frequency: **60 minutes** (was: 5 min)
### Gas cost estimates: Base $0.05/tx · Arbitrum $0.10/tx · Ethereum $5.00/tx

### Protocol ID 8 (Pendle PT)
- If `isExpired=true`, excluded from target allocations automatically
- Deprecated flag — engine skips unless specialCondition.pendle.available = true

### Protocol ID 6 (GAIB sAID)
- Max $500/tx, capped to 20% of pool depth
- Engine checks `poolUsdcLiquidity()` before every deposit

### Protocol ID 9 (Apyx apyUSD)
- **NOT managed by engine.** `lockedSleeve=true` — never targeted.
- Managed by LockedSleeveManager (user opt-in, 30-day cooldown)
- Engine reads `totalLockedAssetsUsdc()` for display/logging only

### Protocol ID 10 (mPT-sUSDe)
- Aggressive ETH only, max 15% (`maxAllocationBps: 1500`)
- Excluded if `getTrailingApy30d()` < 400 bps (4%) or adapter not deployed
- `perf30d < 0` → auto-excluded from targets (engine check via `checkMptPerformance()`)

---

## 🐛 Bug Fixes Applied (2026-05-08)

### BUG 1: Rebalance every 5 minutes (GAS LEAK) — FIXED
- **Root cause:** `CYCLE_INTERVAL_MS = 5min`, no economic gate
- **Fix:** 60-min cycle + 4-condition economic gate (drift ≥ 10%, move ≥ $50, 6h cooldown, 3× gain/cost)

### BUG 2: "Morpho not set" simulation revert on Base — FIXED
- **Root cause:** `configureMorphoMarket()` never called on Base vaults
- **Fix:** Called on all 3 Base vaults (tx hashes above). USR/USDC market ($1.37M TVL) configured.

### BUG 3: Nonce collision errors — FIXED
- **Root cause:** Stale nonce after failed tx, NonceManager counter not reset
- **Fix:** `sendWithRetry()` wrapper with exponential backoff + `signer.reset()` on nonce errors

### BUG 4: Pendle PT "expired" still in optimizer — FIXED
- **Root cause:** `computeTargetAllocations` included Pendle regardless of expiry
- **Fix:** `specialConditions.pendle.available` checked before adding to eligible set

### BUG 5: OVERFLOW(17) panic in Morpho deposits — MITIGATED
- **Root cause:** `buf - amount` underflows when buffer ≤ minimum AND amount > buffer (Panic 0x11)
- **Engine fix:** `trackedBuffer` tracking through deposit cycle prevents submitting impossible deposits
- **Contract fix:** `if (amount > buf || ...)` guard added to `StableOptVaultV2.sol` (applies to future redeployments)
- **Note:** Deployed contracts still have old code — engine buffer tracking is the active protection

### BUG 6: APY frontend showing 297,995% Morpho — FIXED (previously)
- Engine now filters: TVL > $1M, APY < 50%, our chains only
- Frontend should use `/api/protocols/live-apys` endpoint (see `api-server.js`)

---

## 📋 Protocol ID Assignments

| ID | Protocol                     | InterfaceType | Chains                      | Status |
|----|------------------------------|---------------|-----------------------------|--------|
| 1  | Aave V3                      | 0             | Base, Ethereum, Arbitrum    | ✅ Live |
| 2  | Moonwell (Compound)          | 1             | Base                        | ✅ Live |
| 3  | Morpho Blue                  | 2             | Ethereum, Base              | ✅ Live (Base configured 2026-05-08) |
| 4  | YO yoUSD                     | 3 (ERC-4626)  | Base, Ethereum, Arbitrum    | ✅ Live |
| 5  | Upshift upUSDC               | 3 (ERC-4626)  | Ethereum                    | ✅ Live |
| 6  | GAIB sAID Wrapper            | 3 (ERC-4626)  | Ethereum                    | ✅ Live |
| 7  | Morpho mTBILL Lender Wrapper | 3 (ERC-4626)  | Ethereum                    | ✅ Live |
| 8  | Pendle PT Wrapper            | 3 (ERC-4626)  | Ethereum                    | ❌ Expired 2026-04-30, deprecated |
| 9  | Apyx apyUSD (Locked Sleeve)  | N/A           | Ethereum                    | ✅ Deployed 2026-05-14 — live |
| 10 | mPT-sUSDe (mStable)         | 3 (ERC-4626)  | Ethereum (Aggressive only)  | ⚠️ Deployed 2026-05-14 — engine skips (mPT non-standard) |
| 11 | Sky sUSDS                    | 3 (ERC-4626)  | Ethereum (all 3 tiers)      | ✅ Deployed 2026-05-14 — live, 3.58% APY |

---

## 📦 New / Updated Files (2026-05-14 — Production Launch Session)

| File | Purpose |
|------|---------|
| `contracts/src/adapters/SkySavingsAdapter.sol` | Protocol ID 11 — USDC↔DAI (Curve 3pool)↔USDS (DaiUsds 1:1)↔sUSDS |
| `script/deploy-sky-adapter.js` | Deploy SkySavingsAdapter + configure all 3 ETH vaults |
| `protocols-registry.js` | Added Protocol ID 11 (Sky sUSDS, riskScore=90, 40% cap) |
| `engine-v2-optimizer.js` | Added ID11 eligibility checks, checkSkyPerformance(), all-tier support |
| `api-server.js` | Added ID11 live APY fetch from SkySavingsAdapter.getCurrentApyBps() |
| `railway.toml` | Railway deploy config (startCommand = node api-server.js) |
| `HANDOFF_TO_FRONTEND.md` | Complete frontend integration guide |
| `PROTOCOL_INTEGRATION_STATUS.md` | This file — updated with all deploy TXs |
| `POOL_RESEARCH.md` | On-chain pool research: apxUSD/USDC ($25.5M), USDe/USDC ($697k), Sky PSM (insufficient) |

## 📦 New / Updated Files (2026-05-08 — Session 2)

| File | Purpose |
|------|---------|
| `contracts/src/LockedSleeveManager.sol` | Full Apyx locked sleeve — Curve swap + 30-day cooldown |
| `contracts/src/adapters/MStablePendleSUSDeAdapter.sol` | Protocol ID 10 — USDC→USDe→sUSDe→mPT-sUSDe adapter |
| `script/deploy-locked-sleeve.js` | Deploy LockedSleeveManager + configure Curve pool |
| `script/deploy-mstable-adapter.js` | Deploy mPT adapter + configure Aggressive ETH vault |
| `protocols-registry.js` | Single source of truth for all 11 protocols (imported by engine/bot/API) |
| `api-server.js` | Updated: ID10, `/api/vaults/stats`, `/api/user/:address/locked-positions` |
| `telegram-bot.js` | Updated: /locked (live), /summary, /protocols, unlock notifications |
| `engine-v2-optimizer.js` | Updated: ID10 guards, Apyx read-only metrics, per-protocol max caps |
| `LAUNCH_CHECKLIST.md` | Pre-launch verification checklist |

## 📦 New Files (2026-05-08 — Session 1)

| File | Purpose |
|------|---------|
| `script/configure-morpho-base.js` | Queries Morpho API, configures USR/USDC market on Base vaults |
| `script/pause-engine.js` | `pm2 stop yeeld-engine` |
| `script/resume-engine.js` | `pm2 restart yeeld-engine` (or start if new) |
| `script/health-check.js` | Verifies RPCs, nonces, vault status, PM2 processes, logs |
| `script/dry-run.js` | Runs engine in `--dry-run --once` mode |
| `api-server.js` | Railway API server — GET /api/protocols/live-apys (60s cache) |
