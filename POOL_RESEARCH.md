# Pool Research — 2026-05-14

## Summary of On-Chain Findings

All addresses verified against Ethereum mainnet block ~25,089,765.

---

## USDC/apxUSD (for LockedSleeveManager — Protocol ID 9)

Curve MetaRegistry returned 2 pools. Pool 1 has $0 TVL. **Pool 2 selected.**

| Field | Value |
|-------|-------|
| Address | `0xE1B96555BbecA40E583BbB41a11C68Ca4706A414` |
| TVL | ~$25.5M |
| coin[0] | apxUSD `0x98A878b1Cd98131B271883B390f68D2c90674665` |
| coin[1] | USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| CURVE_USDC_IDX | **1** |
| CURVE_APXUSD_IDX | **0** |
| apxUSD balance | 12,742,711 |
| USDC balance | 12,791,534 |

> ✅ $25.5M TVL — sufficient for $500k+ swaps with minimal slippage.
> No Uniswap V4 fallback needed.

### Discarded Pool
- 0x1D9008eDfEA355905Ba5668417a227D46962F4DD: $0 TVL — empty, unusable.

---

## USDC/USDe (for MStablePendleSUSDeAdapter — Protocol ID 10)

Curve MetaRegistry returned 3 pools. **Pool at 0x029... selected (highest TVL).**

| Field | Value |
|-------|-------|
| Address | `0x02950460E2b9529D0E00284A5fA2d7bDF3fA4d72` |
| TVL | ~$697k |
| coin[0] | USDe `0x4c9EDD5852cd905f086C759E8383e09bff1E68B3` |
| coin[1] | USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| CURVE_USDE_IDX | **0** |
| CURVE_USDC_IDX | **1** |
| $1k USDC→USDe slippage | +0.028% (near-zero) |

> ✅ $697k TVL — sufficient for $10k+ swaps with <0.1% slippage.

---

## USDC/DAI (for SkySavingsAdapter — Protocol ID 11)

Curve 3pool — most established stablecoin pool on Ethereum.

| Field | Value |
|-------|-------|
| Address | `0xbEbc44782C7dB0a1A60Cb6fe97d0b483032FF1C7` |
| TVL | ~$90M (DAI+USDC+USDT) |
| coin[0] | DAI `0x6B175474E89094C44Da98b954EedeAC495271d0F` |
| coin[1] | USDC `0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48` |
| coin[2] | USDT `0xdAC17F958D2ee523a2206206994597C13D831ec7` |
| DAI_IDX | **0** |
| USDC_IDX | **1** |
| $100 USDC→DAI slippage | 0.01% (essentially free) |

---

## Sky Protocol Contracts (for Protocol ID 11)

| Contract | Address | Notes |
|----------|---------|-------|
| USDS | `0xdC035D45d973E3EC169d2276DDab16f1e407384F` | Sky stablecoin |
| sUSDS | `0xa3931d71877C0E7a3148CB7Eb4463524FEc27fbD` | ERC-4626 yield vault |
| DaiUsds | `0x3225737a9Bbb6473CB4a45b7244ACa2BeFdB276A` | 1:1 DAI↔USDS migration, no fees |
| DssLitePsm (USDC) | `0xf6e72Db5454dd049d0788e411b06CfAF16853042` | PSM — only used as reference |

> PSM NOT used in adapter: buf=400 USDS, 0 USDC balance — too small for production.
> Instead: Curve 3pool (USDC→DAI) + DaiUsds.daiToUsds/usdsToDai (1:1, gas only).

### sUSDS Current State
- totalAssets: 5,930,425,317 USDS ($5.93B)
- totalSupply: 5,409,037,936 shares
- 1 share = 1.09639 USDS
- SSR (per-second): 1000000001136785036595443334
- APY from SSR: ~3.65% (current, varies)

---

## mPT-sUSDe Vault (Protocol ID 10 — BLOCKED)

| Field | Value |
|-------|-------|
| Address | `0xfec2adfa296fe189f53089fd5ccd8c28dd559cf2` |
| Name | mStable Pendled sUSDe |
| Symbol | mPT-sUSDe |
| Implementation | UUPS proxy → `0x96d33bcf84dde326014248e2896f79bbb9c13d6d` |
| totalSupply | 3,023,332 shares |
| asset() | **REVERTS** — non-standard ERC-4626 |
| deposit() | **REVERTS** — not implemented |
| redeem() | **REVERTS** — not implemented |

> ❌ BLOCKED: The vault does not implement standard ERC-4626 deposit/redeem.
> MStablePendleSUSDeAdapter deployed but setMptVault() NOT called.
> Engine auto-skips ID10 (adapter.totalAssets()=0 → APY=0 < 4% threshold).
> Remediation: Contact mStable team for correct vault interface or updated vault address.
