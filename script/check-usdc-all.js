import { ethers } from "ethers";
import dotenv from "dotenv";
dotenv.config();

const chains = {
  base: { rpc: "https://mainnet.base.org", usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913" },
  ethereum: { rpc: process.env.ETH_RPC_URL || "https://eth.llamarpc.com", usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48" },
  arbitrum: { rpc: "https://arb1.arbitrum.io/rpc", usdc: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
};

const ABI = ["function balanceOf(address) view returns (uint256)"];
const wallet = new ethers.Wallet(process.env.PRIVATE_KEY);

for (const [name, cfg] of Object.entries(chains)) {
  try {
    const provider = new ethers.JsonRpcProvider(cfg.rpc);
    const usdc = new ethers.Contract(cfg.usdc, ABI, provider);
    const bal = await usdc.balanceOf(wallet.address);
    const eth = await provider.getBalance(wallet.address);
    console.log(name + ": " + (Number(bal)/1e6).toFixed(2) + " USDC | " + ethers.formatEther(eth).slice(0,8) + " ETH");
  } catch(e) { console.log(name + ": error - " + e.message.slice(0,50)); }
}
