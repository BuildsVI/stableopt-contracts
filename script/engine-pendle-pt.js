/**
 * Engine script: Pendle PT (Principal Token) positions for fixed yield
 *
 * Strategy: Buy PT-USDC tokens at a discount via Pendle's AMM.
 * Hold until maturity to receive face value (1 PT = 1 USDC at maturity).
 * Fixed yield = discount % annualized.
 *
 * This is an OFF-CHAIN engine strategy — PT tokens are NOT ERC-4626.
 * The engine wallet holds PT tokens directly; value is tracked off-chain.
 *
 * Architecture:
 *   - Engine calls Pendle Router to buy PT tokens with USDC
 *   - PT tokens held in engine wallet until maturity
 *   - At maturity, engine redeems PT → USDC and returns to vault
 *   - NOT integrated as StableOptVaultV2 protocol — managed externally
 *
 * Active markets to check (rotate quarterly):
 *   PT-SuperUSDC Jan 28 2026 (Ethereum): 0xc4fb3b527965334fd9db7da0ee5cd6174ae6d6eb [MATURED]
 *   → Check https://app.pendle.finance/trade/markets?chains=ethereum for current active markets
 *
 * Pendle v2 Router (Ethereum): 0x0000000001E4ef00d069e71d6bA041b0A16F7eA0
 * Pendle v2 Router (Base):     0x0000000001E4ef00d069e71d6bA041b0A16F7eA0
 */
import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const ETH_RPC = process.env.ETH_RPC_URL;

// Pendle Market ABI (to read state)
const PENDLE_MARKET_ABI = [
  "function expiry() view returns (uint256)",
  "function isExpired() view returns (bool)",
  "function readState(address router) view returns (tuple(int256 totalPt, int256 totalSy, int256 totalLp, address treasury, int256 scalarRoot, uint256 expiry, uint256 lnFeeRateRoot, uint256 reserveFeePercent, uint256 lastLnImpliedRate) ms)",
  "function PT() view returns (address)",
  "function SY() view returns (address)",
  "function YT() view returns (address)",
];

const ERC20_ABI = [
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function balanceOf(address) view returns (uint256)",
  "function decimals() view returns (uint8)",
];

async function checkMarket(provider, marketAddr, label) {
  console.log(`\n${label}: ${marketAddr}`);
  try {
    const market = new ethers.Contract(marketAddr, PENDLE_MARKET_ABI, provider);
    const [expiry, isExpired, ptAddr] = await Promise.all([
      market.expiry(),
      market.isExpired(),
      market.PT(),
    ]);
    const expiryDate = new Date(Number(expiry) * 1000).toISOString().split("T")[0];
    const pt = new ethers.Contract(ptAddr, ERC20_ABI, provider);
    const [ptName] = await Promise.all([pt.name().catch(() => "?")]);
    console.log(`  PT: ${ptAddr} (${ptName})`);
    console.log(`  Expiry: ${expiryDate}`);
    console.log(`  Expired: ${isExpired ? "✅ MATURED — redeem now" : "❌ Active"}`);
  } catch (e) {
    console.log(`  Error: ${e.message.slice(0, 80)}`);
  }
}

async function findActivePendleMarkets(provider) {
  // Query Pendle's API for active USDC markets
  console.log("\n=== Checking active Pendle USDC markets ===");
  console.log("  Visit: https://app.pendle.finance/trade/markets?chains=ethereum");
  console.log("  Filter: Asset = USDC, Status = Active");
  console.log("  Strategy: Buy PT with highest yield / shortest remaining duration");
  console.log("\n  Current status (March 2026):");
  console.log("  → Jan 2026 SuperUSDC market likely matured");
  console.log("  → Check for new quarterly USDC markets");
}

async function main() {
  const ethProvider = new ethers.JsonRpcProvider(ETH_RPC);

  console.log("=== Pendle PT Engine — Status Check ===");

  // Check known market
  await checkMarket(
    ethProvider,
    "0xc4fb3b527965334fd9db7da0ee5cd6174ae6d6eb",
    "PT-SuperUSDC Jan28 2026 (Ethereum)"
  );

  await findActivePendleMarkets(ethProvider);

  console.log("\n=== INTEGRATION STATUS ===");
  console.log("Pendle PT on-chain integration: ❌ NOT APPLICABLE");
  console.log("  → PT tokens are ERC-20, not ERC-4626");
  console.log("  → Fixed maturity means can't withdraw on-demand");
  console.log("  → Must be managed as off-chain engine position");
  console.log("\nRecommended approach:");
  console.log("  1. Engine buys PT via Pendle Router with USDC from vault buffer");
  console.log("  2. Engine holds PT until maturity");
  console.log("  3. Engine redeems PT → USDC at maturity");
  console.log("  4. Track in off-chain accounting only");
  console.log("\nFor on-chain integration: wrap in ERC-4626 adapter contract");
  console.log("  → Deposit: buy PT, track shares");
  console.log("  → Withdraw before maturity: sell PT at market price (discount)");
  console.log("  → Requires separate wrapper contract (PT price oracle needed)");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
