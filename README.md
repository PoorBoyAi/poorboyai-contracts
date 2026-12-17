# PoorBoyAI Contracts

Smart contracts for [PoorBoyAI](https://poorboyai.com) — the LaunchPad token
factory, presale system, NFT factory, and the $PBLP staking vault with its
non-transferable receipt token (stPBLP).

## Layout

- `src/` — contract sources (Hardhat, Solidity)
- `test/` — test suites
- `scripts/` — deployment, rehearsal, and proof scripts
- `deployments/` — deployment records and on-chain proof runs
- `verification/` — explorer verification helpers and records
- `multichain-usdc/` — USDC-denominated factory variant (testnets)

## Deployed — Base mainnet (chain 8453)

| Contract | Address |
| --- | --- |
| PBTokenFactory (LaunchPad) | `0x57cd2b67e266945a028f013a60dcaf7e66a67a7d` |
| PBLiquidityLocker | `0xB49780a46339DeD5af83927b575Bd62135838b61` |
| $PBLP (PBToken) | `0xfaecc885ab4a4604ac0d751bc911276d58276b44` |
| PBStakingVaultV2 | `0x10a455D461867357c30b73332839c385995eDEB3` |
| PBStakingReceipt (stPBLP) | `0x39888960A1Fb8077e572B65ecfe0554b415A1af8` |

stPBLP is a **non-transferable staking receipt**: it is minted 1:1 by
PBStakingVaultV2 when $PBLP is staked and burned on unstake. Transfers and
approvals revert by design — it can never be traded or listed. Both staking
contracts are source-verified (exact match) on BaseScan and Sourcify.

## Deployed — Base Sepolia (chain 84532)

| Contract | Address |
| --- | --- |
| PBStakingVaultV2 | `0x00Dd1a440aFb00cc433d62878620306F637b8651` |
| PBStakingReceipt (stPBLP) | `0xBB0985739CdE52d3249197Ad0F93E9AD025e90EF` |

Full deployment records, transaction hashes, and lifecycle proofs (stake,
claim, unstake) are in `deployments/`.
