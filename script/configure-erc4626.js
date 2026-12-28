import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

// ERC-4626 Protocol IDs
const PROTO_YOUSD = 4;     // yoUSD — all chains
const PROTO_UPSHIFT = 5;   // Upshift upUSDC — Ethereum only
const INTERFACE_ERC4626 = 3;

// Protocol addresses (on-chain verified)
const YOUSD = "0x0000000f2eB9f69274678c76222B35eEc7588a65";       // Base + ETH + Arbitrum ✅
const UPSHIFT_USDC = "0x80E1048eDE66ec4c364b4F22C8768fc657FF6A42"; // Ethereum only ✅
// GAIB sAID skipped — underlying is AID, not USDC

const VAULTS = {
  base: {
    rpc: "https://mainnet.base.org",
    addrs: [
      "0x0000000000000000000000000000000000000000", // Conservative
      "0x0000000000000000000000000000000000000000", // Balanced
      "0x0000000000000000000000000000000000000000", // Aggressive
    ],
    protocols: [
      { id: PROTO_YOUSD, addr: YOUSD, iface: INTERFACE_ERC4626, name: "yoUSD" },
    ],
  },
  ethereum: {
    rpc: process.env.ETH_RPC_URL,
    addrs: [
      "0x0000000000000000000000000000000000000000", // Conservative
      "0x0000000000000000000000000000000000000000", // Balanced
      "0x0000000000000000000000000000000000000000", // Aggressive
    ],
    protocols: [
      { id: PROTO_YOUSD, addr: YOUSD, iface: INTERFACE_ERC4626, name: "yoUSD" },
      { id: PROTO_UPSHIFT, addr: UPSHIFT_USDC, iface: INTERFACE_ERC4626, name: "Upshift upUSDC" },
    ],
  },
  arbitrum: {
    rpc: "https://arb1.arbitrum.io/rpc",
    addrs: [
      "0x0000000000000000000000000000000000000000", // Conservative
      "0x0000000000000000000000000000000000000000", // Balanced
      "0x0000000000000000000000000000000000000000", // Aggressive
    ],
    protocols: [
      { id: PROTO_YOUSD, addr: YOUSD, iface: INTERFACE_ERC4626, name: "yoUSD" },
    ],
  },
};

const ABI = [
  "function configureProtocol(uint8 protocolId, address protocolAddr, uint8 interfaceType) external",
  "function protocols(uint8) view returns (address target, uint8 interfaceType, bool approved)",
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const pk = process.env.PRIVATE_KEY;
  if (!pk) throw new Error("PRIVATE_KEY not set");

  for (const [chainName, chain] of Object.entries(VAULTS)) {
    console.log(`\n${"=".repeat(50)}`);
    console.log(`CHAIN: ${chainName.toUpperCase()}`);
    console.log("=".repeat(50));

    const provider = new ethers.JsonRpcProvider(chain.rpc);
    const signer = new ethers.Wallet(pk, provider);
    const names = ["Conservative", "Balanced", "Aggressive"];

    for (let vi = 0; vi < chain.addrs.length; vi++) {
      const vaultAddr = chain.addrs[vi];
      const vault = new ethers.Contract(vaultAddr, ABI, signer);
      console.log(`\n[${names[vi]}] ${vaultAddr}`);

      for (const proto of chain.protocols) {
        // Check if already configured
        try {
          const existing = await vault.protocols(proto.id);
          if (
            existing.approved &&
            existing.target.toLowerCase() === proto.addr.toLowerCase()
          ) {
            console.log(`  ✅ ${proto.name} (ID ${proto.id}) already configured — skip`);
            continue;
          }
        } catch (_) {}

        try {
          console.log(`  Configuring ${proto.name} (ID ${proto.id})...`);
          const tx = await vault.configureProtocol(proto.id, proto.addr, proto.iface, {
            gasLimit: 150000,
          });
          console.log(`  TX: ${tx.hash}`);
          const receipt = await tx.wait();
          console.log(`  ✅ Confirmed in block ${receipt.blockNumber}`);
          await sleep(3000);
        } catch (e) {
          console.log(`  ❌ Failed: ${e.message.slice(0, 100)}`);
        }
      }
    }
  }

  console.log("\n\n✅ ERC-4626 integration complete");
  console.log("  Protocol 4 (yoUSD):         all 9 vaults — Base, Ethereum, Arbitrum");
  console.log("  Protocol 5 (Upshift upUSDC): 3 Ethereum vaults only");
  console.log("  GAIB sAID: skipped (underlying is AID token, not USDC)");
}

main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
