# stPBLP "Flagged as a scam" — appeal packet (prepared 2026-12-16)

## The token
- Name / symbol: Staked PoorBoyAI / stPBLP
- Contract (Base, chainId 8453): 0x39888960A1Fb8077e572B65ecfe0554b415A1af8
- What it is: the NON-TRANSFERABLE receipt token of the PoorBoyAI staking
  vault PBStakingVaultV2 (0x10a455D461867357c30b73332839c385995eDEB3).
  Minted 1:1 by the vault to the staker at stake time, burned at unstake.
  transfer / transferFrom / approve all revert BY DESIGN — the receipt can
  never be sold, moved, or approved away. It exists only so a stake shows
  as a balance in the staker's wallet.
- Deployer / vault owner: 0xAD7A299803a78c02360D04ca15F184d47CC390F1
- Creation tx (vault deploy, creates the receipt internally):
  0xc9c2df5a81255d8e899188b50bf2d4f730e03829b44a553d8a75074cb118e591 (block 67597181)
- Project: PoorBoyAI — https://poorboyai.com — staking page https://poorboyai.com/staking
- Contact for listings: poorboyai01@gmail.com

## Why it was flagged (diagnosis)
Coinbase Wallet's token warnings are Blockaid verdicts (Blockaid has been
integrated into Coinbase Wallet since late 2023; Base's own docs —
docs.base.org/specifications/security/avoid-malicious-flags — tell builders
flagged in Coinbase Wallet to (1) verify contract source, then (2) report
to Blockaid). At flag time stPBLP matched the classic bait-token profile:
UNVERIFIED contract source (GoPlus is_open_source=0), 1 holder, no DEX
listing, $0 price, transfers revert. Every one of those traits is the
receipt-token design, not a scam — except "unverified", which was on us.

## DONE 2026-12-16 ( Digi, no Rowdy tap needed )
- PBStakingReceipt VERIFIED on BaseScan — "Pass - Verified",
  GUID uff4jg7fi21cke5ltugr2tzuvjjtzxkueqmyiagp7zhuggtgyl
- PBStakingVaultV2 VERIFIED on BaseScan — "Pass - Verified",
  GUID tfmdk1fk81mf6kgyxus7tjdsj3cxdereumw6hc5miysgtttxnj
- Both also verified on Sourcify with EXACT match (creation + runtime):
  receipt verificationId 6f8a6274-b50a-4313-a85b-836113c3fd3f,
  vault verificationId 5a74017b-185d-4909-95d1-b78b99cd6468
- Script: verification/verify-staking-v2.mjs (build-info
  a6ab39859a1af2a168f4456d366718d9, solc 0.8.24, optimizer 200, viaIR)
- GoPlus recheck minutes after verification: holder_count corrected to 1;
  is_open_source still 0 — GoPlus re-crawl lag, expected to flip on their
  next crawl. No GoPlus risk items (no honeypot, no blacklist, no tax).

## STILL TO FILE — needs the live browser (forms), packet ready below
1. **Blockaid false-positive report** — https://report.blockaid.io/mistake
   (this is THE route that owns the Coinbase Wallet banner)
   + optionally project verification — https://report.blockaid.io/verifiedProject
   Evidence to paste/attach:
   - Chain ID 8453; token 0x39888960A1Fb8077e572B65ecfe0554b415A1af8;
     vault 0x10a455D461867357c30b73332839c385995eDEB3
   - BaseScan verified links:
     https://basescan.org/address/0x39888960A1Fb8077e572B65ecfe0554b415A1af8#code
     https://basescan.org/address/0x10a455D461867357c30b73332839c385995eDEB3#code
   - Explanation: non-transferable staking receipt token (soulbound-style);
     transfers revert by design; minted/burned only by the staking vault,
     1:1 against $PBLP (0xfaecc885ab4a4604ac0d751bc911276d58276b44) actually
     staked; source verified and readable — mint/burn gating is in the code.
   - Rowdy's screenshot of the banner (Coinbase Wallet, 2026-12-16 19:43 PT).
2. **BaseScan token-info update for stPBLP** (logo/description/socials —
   the token page still shows the placeholder empty-token icon).
   Route: basescan.org token-update form, signed into the project BaseScan
   account, ownership proven by signing BaseScan's message with the
   deployer wallet 0xAD7A299803a78c02360D04ca15F184d47CC390F1
   (same flow as the $PBLP filing; $PBLP description-fix thread = ticket 884964).
   - Logo file: verification/pblp-logo-256-form.png (256px, same PB mark)
   - Description: "stPBLP (Staked PoorBoyAI) is the non-transferable
     receipt token of the PoorBoyAI staking vault on Base. It is minted
     1:1 to stakers of $PBLP and burned on unstake; it cannot be
     transferred, sold, or approved. Staking: https://poorboyai.com/staking
     Vault: 0x10a455D461867357c30b73332839c385995eDEB3"
   - Website: https://poorboyai.com — X: https://x.com/Poorboyai —
     Telegram: https://t.me/poorboyai

## Expected path
Verification (done) removes the biggest machine-readable strike. Blockaid
publishes no turnaround; false-positive reviews typically take days to a
few weeks, and the wallet banner clears only after Blockaid re-scores and
Coinbase Wallet refreshes — recheck the token page in Coinbase Wallet
after filing. Do NOT claim the banner is gone until a recheck shows it.
