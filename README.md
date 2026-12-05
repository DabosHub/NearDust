# NearDust 🧹✨

**NearDust** is an open-source multi-chain dust sweeper Mini App built for **NEAR Protocol** and **HOT Wallet**. It scans your connected wallets for small, fragmented token balances ("dust") across supported networks and consolidates them into a single stablecoin (`USDC`) on NEAR via **NEAR Intents**.

## Key Features
- **Cross-Chain Dust Aggregation:** Sweep small balances from NEAR, Base, Arbitrum, Solana, and TON into `USDC` on NEAR.
- **Powered by NEAR Intents:** Leverages competitive solver quotes and chain abstraction for seamless settlement without manual bridging.
- **Smart Viability Filtering:** Automatically filters out spam tokens and dust amounts below network/solver fee thresholds.
- **Native Wallet Experience:** Built with `@hot-wallet/sdk` for one-tap connection and signing inside HOT Wallet.

## License
MIT
