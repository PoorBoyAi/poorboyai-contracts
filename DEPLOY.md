# PoorBoyAI — Contract Deployment Guide

## Overview

Two contracts power the on-chain launchpad:

| Contract | Purpose |
|---|---|
| `PBToken.sol` | Standard ERC-20 deployed for each meme coin |
| `PBTokenFactory.sol` | Factory that creates tokens and manages the bonding curve |
| `PBLiquidityLocker.sol` | Time-locks the Uniswap V3 position NFT after graduation |

Only **PBTokenFactory** needs to be deployed — it deploys `PBToken` instances automatically when someone calls `createToken()`.

---

## Bonding Curve Parameters

| Parameter | Value | Notes |
|---|---|---|
| Initial supply | 1,000,000,000 tokens | Per coin |
| Virtual ETH offset | 1.073 ETH | Sets starting price |
| Starting price | ~$0.000001 | At 0 real ETH in |
| Graduation threshold | 4.2 ETH | ~$14,000 at $3,300/ETH |
| Platform fee | 1.0% | Collected by factory owner |
| Creator fee | 0.5% | Accrues in the factory (`creatorFeesOwed`); the creator claims it (pull-based) — never sent automatically |
| LP lock duration | Set per coin at creation ($PBLP: 365 days) | The locker enforces a 180-day minimum (`MIN_LOCK_DURATION` in PBLiquidityLocker.sol) — a floor, not the term. This is the value `/api/lp/status` reports as `curve.minLockSeconds` (15552000); it is not any coin's actual lock. Factory v2 burns the LP instead (locked forever) |

---

## Step 1 — Set Up Environment

Create a `.env` file inside `contracts/`:

```
DEPLOYER_PRIVATE_KEY=0xYOUR_PRIVATE_KEY_HERE
BASESCAN_API_KEY=YOUR_BASESCAN_API_KEY
BASE_SEPOLIA_DEPLOYER_ADDRESS=0xYOUR_TESTNET_WALLET_ADDRESS
LIQUIDITY_POSITION_MANAGER_ADDRESS=0xUNISWAP_V3_POSITION_MANAGER
```

Get a Basescan API key free at https://basescan.org/myapikey

`BASE_SEPOLIA_DEPLOYER_ADDRESS` is the public address of the same dedicated
testnet wallet represented by `DEPLOYER_PRIVATE_KEY`. The deploy script checks
that they match before broadcasting.

---

## Step 2 — Install Dependencies

```bash
cd contracts
pnpm install
```

---

## Step 3 — Compile

```bash
pnpm compile
```

This generates ABI artifacts in `artifacts/` and TypeChain types in `typechain-types/`.

Before deploying to Sepolia, run the complete local contract suite:

```bash
pnpm test
```

The suite uses Hardhat's local accounts and checks token creation, bonding-curve
quote and reserve math, both fee paths, slippage and invalid-trade reverts,
graduation, and post-graduation trading locks.

---

## Step 4 — Test on Base Sepolia (Free)

Base Sepolia is the free testnet. Get test ETH at https://faucet.quicknode.com/base/sepolia

```bash
pnpm deploy:testnet
```

When `LIQUIDITY_POSITION_MANAGER_ADDRESS` is set, the deploy script also deploys
`PBLiquidityLocker` and prints its address. Set that address as
`LIQUIDITY_LOCKER_ADDRESS` for the API graduation worker.

---

## Step 5 — Deploy to Base Mainnet

Only do this when you are fully ready.

```bash
pnpm deploy:mainnet
```

---

## Step 6 — Activate in the Frontend

> **PRODUCTION REALITY (2026-11-22) — the Replit-era mode system that used to
> be documented here (`VITE_LAUNCHPAD_MODE=sepolia|mainnet|demo` with
> per-mode factory-address variables, configured through Replit environment
> variables) is LEGACY. It described the pre-launch Replit app and was never
> the production path.**
>
> Production today: LaunchPad launched on Base mainnet on 2026-11-15. The
> factory is a matter of record — `0x57cd2b67e266945a028f013a60dcaf7e66a67a7d`
> (locker `0xB49780a46339DeD5af83927b575Bd62135838b61`) — and the site is the
> Cloudflare Pages project `poorboyai`, built from
> `~/workspace/poorboyai-website-build` and deployed under the SITE-DEPLOY-LOG
> discipline (brain goal `hidden_files/SITE-DEPLOY-LOG.md`). The LaunchPad
> surface reads chain state through the site worker's `/api/lp/*` routes
> (pb_web D1 config + the production LP indexer), not through build-time
> `VITE_` mode variables. There is no mode switch to flip.

---

## Step 7 — Configure automatic graduation

> **PRODUCTION REALITY (2026-11-22) — the Replit-era instructions that used
> to be documented here (an API-server worker configured with "the same
> deployer key that owns the factory" and `BLOCKCHAIN_*` / `LIQUIDITY_*`
> environment variables) are LEGACY and WRONG for production. Do not
> recreate that setup.**
>
> Production today: graduation is executed by the armed graduation runner —
> `~/workspace/poorboyai-launchpad-build/launch-run/graduation-runner-armed.py`,
> driven by the `pb-graduation-runner-prod` cron on a 30-minute cadence
> (Rowdy's arm order, 2026-11-17). When a coin's reserve reaches the 4.2 ETH
> threshold, the runner seeds the Uniswap pool and locks the LP per the
> coin's own creation terms.
>
> Key separation is settled and non-negotiable (see BUILD_NOTES.md KEY
> PLAN): the master key is never involved in LaunchPad; the factory owner
> is the creator/cold wallet; the graduator is a separate key that pays out
> ONLY to the owner-configured `graduationRecipient`. No production
> component holds "the deployer key that owns the factory" as a worker
> credential. Lock duration is set per coin at creation ($PBLP: 365 days),
> never by a worker environment variable.

---

## Step 8 — Accept the full graduation flow on a Base fork

Before using real Base liquidity, run the repeatable fork acceptance test. It
forks the configured Base RPC at the current head, uses the real Base Uniswap
V3 factory, WETH, and position manager, then deploys fresh launchpad contracts
and a fresh token into the fork:

```bash
BASE_FORK_RPC_URL=https://mainnet.base.org pnpm validate:graduation-fork
```

The test creates a pool, settles the bonding-curve reserves, wraps and deposits
ETH and tokens, mints a position, and transfers the position NFT into a fresh
`PBLiquidityLocker`. It prints and verifies the persisted pool address,
settlement transaction, pool-creation transaction, position token ID, and lock
transaction. It also simulates an interruption after NFT approval and verifies
that the retry completes custody and that a second retry is idempotent.

`BASE_FORK_RPC_URL` may point to an archival or dedicated Base RPC when the
public endpoint is rate-limited. The command never broadcasts to Base; all
transactions are mined only inside the disposable Hardhat fork.

---

## Step 9 — Verify on Basescan

```bash
npx hardhat verify --network base 0xYOUR_DEPLOYED_ADDRESS
```

This makes the contract source publicly readable on Basescan — important for trust.
