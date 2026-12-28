# StableOpt - Contracts & Engine

Vaults (Conservative / Balanced / Aggressive) on Ethereum, Base and Arbitrum, venue wrappers and adapters, and the Node.js rebalancing engine.

- `contracts/src` - `StableOptVault(V2)`, `LockedSleeveManager`, wrappers (Morpho, Pendle PT, Apyx, GAIB) and adapters (Sky sUSDS, mStable)
- `engine*.js`, `protocols-registry.js` - allocation engine and venue registry
- `script/` - deployment and configuration scripts
- `deployments/` - deployed addresses per chain

Copy `.env.example` to `.env` and set `ETH_RPC_URL` and your keys before running any script. Never commit `.env`.
