/**
 * Engine script: Midas mTBILL / mBASIS positions
 *
 * Strategy: Off-chain managed. The engine buys mTBILL/mBASIS on secondary DEX markets
 * and holds them in a designated wallet. Yield comes from token appreciation.
 *
 * Tokens (Ethereum mainnet — permissioned mint/redeem, secondary market only):
 *   mTBILL:  0xDD629E5241CbC5919847783e6C96B2De4754e438
 *   mBASIS:  0x2a8c22E3b10036f3AEF5875d04f8441d4188b656
 *
 * DEX Liquidity as of 2026-03-26:
 *   mTBILL/USDC  Uniswap V3 Base: 0xd18c5c71d3b25b54309bc3afafabe91c536b054c (~$2.3K — DO NOT USE for large positions)
 *   mBASIS/USDC  Uniswap V4 Base: 0xba3bca2a55c048cef9eb965f2b207e217bce83d80b95cd8574319eaf04030111 (~$47 — DO NOT USE)
 *   Primary liquidity: IguanaDEX on Etherlink (Tezos L2 — different network, incompatible)
 *
 * RECOMMENDATION: Do NOT integrate mTBILL/mBASIS on-chain into StableOpt V2 vaults.
 * Reasons:
 *   1. No sufficient DEX liquidity on Ethereum/Base mainnet for automated trading
 *   2. Permissioned mint/redeem requires KYC whitelist
 *   3. Primary liquidity is on Etherlink (different chain)
 *
 * This script is a MONITOR ONLY — checks prices and flags when conditions improve.
 */
import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const BASE_RPC = "https://mainnet.base.org";
const ETH_RPC = process.env.ETH_RPC_URL;

const MTBILL_ETH = "0xDD629E5241CbC5919847783e6C96B2De4754e438";
const MBASIS_ETH = "0x2a8c22E3b10036f3AEF5875d04f8441d4188b656";
const MTBILL_USDC_POOL_BASE = "0xd18c5c71d3b25b54309bc3afafabe91c536b054c"; // Uniswap V3 Base

const ERC20_ABI = [
  "function name() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function decimals() view returns (uint8)",
];

const UNISWAP_V3_POOL_ABI = [
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function liquidity() view returns (uint128)",
];

const MIN_VIABLE_POOL_LIQUIDITY_USDC = 500_000; // $500K minimum for production use

async function main() {
  const ethProvider = new ethers.JsonRpcProvider(ETH_RPC);
  const baseProvider = new ethers.JsonRpcProvider(BASE_RPC);

  console.log("=== Midas mTBILL / mBASIS Status Check ===\n");

  // Check mTBILL token info
  for (const [name, addr, provider] of [
    ["mTBILL", MTBILL_ETH, ethProvider],
    ["mBASIS", MBASIS_ETH, ethProvider],
  ]) {
    const token = new ethers.Contract(addr, ERC20_ABI, provider);
    const [tName, supply, dec] = await Promise.all([
      token.name().catch(() => "?"),
      token.totalSupply().catch(() => 0n),
      token.decimals().catch(() => 18),
    ]);
    console.log(`${name} (Ethereum): ${addr}`);
    console.log(`  name: ${tName}`);
    console.log(`  totalSupply: ${ethers.formatUnits(supply, dec)}`);
  }

  // Check mTBILL/USDC pool on Base
  console.log(`\nmTBILL/USDC Uniswap V3 pool (Base): ${MTBILL_USDC_POOL_BASE}`);
  try {
    const pool = new ethers.Contract(MTBILL_USDC_POOL_BASE, UNISWAP_V3_POOL_ABI, baseProvider);
    const [t0, t1, slot0, liquidity] = await Promise.all([
      pool.token0(),
      pool.token1(),
      pool.slot0(),
      pool.liquidity(),
    ]);
    console.log(`  token0: ${t0}`);
    console.log(`  token1: ${t1}`);
    console.log(`  liquidity: ${liquidity.toString()}`);
    console.log(`  tick: ${slot0.tick}`);

    const liquidityUsd = Number(liquidity) / 1e6; // rough estimate
    const viable = liquidityUsd >= MIN_VIABLE_POOL_LIQUIDITY_USDC;
    console.log(`  Viable for production: ${viable ? "✅" : "❌ (too thin)"}`);
  } catch (e) {
    console.log("  Error:", e.message.slice(0, 80));
  }

  console.log("\n=== INTEGRATION STATUS ===");
  console.log("mTBILL on-chain integration: ❌ BLOCKED");
  console.log("  → Pool too thin, permissioned token");
  console.log("  → Recommended: Re-evaluate when DEX liquidity exceeds $500K");
  console.log("\nmBASIS on-chain integration: ❌ BLOCKED");
  console.log("  → Same constraints as mTBILL");
  console.log("\nAction for ops team:");
  console.log("  1. Monitor pool liquidity growth");
  console.log("  2. Evaluate direct whitelisting for mTBILL/mBASIS mint/redeem");
  console.log("  3. Consider Etherlink deployment if cross-chain bridge available");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
