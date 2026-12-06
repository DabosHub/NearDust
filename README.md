# NearDust 🧹✨

**NearDust** is an open-source multi-chain dust sweeper Mini App built for **NEAR Protocol** and **HOT Wallet**. It scans your connected wallets for small, fragmented token balances ("dust") across supported networks and consolidates them into a single stablecoin (`USDC`) on NEAR via **NEAR Intents**.

## Key Features
- **Cross-Chain Dust Aggregation:** Sweep small balances from NEAR, Base, Arbitrum, Solana, and TON into `USDC` on NEAR.
- **Powered by NEAR Intents:** Leverages competitive solver quotes and chain abstraction for seamless settlement without manual bridging.
- **Smart Viability Filtering:** Automatically filters out spam tokens and dust amounts below network/solver fee thresholds.
- **Native Wallet Experience:** Built with `@hot-wallet/sdk` for one-tap connection and signing inside HOT Wallet.

## Run locally

```sh
npm install
cp .env.example .env.local
npm run dev
```

HOT Wallet is required to connect and approve transfers. NEAR and TON scans work
without API keys; set the optional Alchemy, Helius, and TonAPI values in
`.env.local` to enable or improve scanning on the other networks. All `VITE_*`
values are included in the browser build, so only use public/restricted client
keys and never put private wallet credentials in this file.

## Checks

```sh
npm run build
npx tsc --noEmit
npm run lint
npm run verify
```

`npm run verify` checks the transaction encoders offline and then runs live,
read-only provider and quote smoke checks.

## License
MIT
