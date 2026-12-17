// Staking revenue-slice deposit executor (go-live wave 2026-12-07).
// Repointed 2026-12-07 to PBStakingVaultV2 (receipt-token version,
// PB-REV-2026-003) — the depositRewards/totalStaked ABI surface it
// uses is identical in V2 (same signatures, same selectors).
// Called by launch-run/staking-slice.py ONLY when its accrual ledger says
// a deposit is due. Re-verifies every condition on-chain before signing:
//   - vault totalStaked > 0 (depositRewards reverts on an empty pool —
//     revenue is never burned into a pool of nobody, by design)
//   - amount >= 10 USDC (the $10 weekly minimum from STAKING-DESIGN §7)
//   - owner (deployer 0xAD7A…) USDC balance >= amount
// Then: approve USDC if needed, depositRewards(amount, 604800) — streamed
// over 7 days. Prints exactly one JSON summary line. Dry-run unless
// --execute is passed.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const VAULT = "0x10a455D461867357c30b73332839c385995eDEB3";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const EXPECTED_OWNER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const STREAM_SECONDS = 604800; // 7 days
const MIN_DEPOSIT = 10000000n; // $10 USDC (6 dec)

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
];
function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}

(async () => {
  const amount = BigInt(process.argv[2]);
  const execute = process.argv.includes("--execute");
  const out = { amount: amount.toString(), execute };
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);
  const raw = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (raw.address !== EXPECTED_OWNER) throw new Error("deployer mismatch: " + raw.address);
  const owner = new ethers.NonceManager(raw);

  const svArt = artifact("PBStakingVault", "PBStakingVault.sol");
  const vault = new ethers.Contract(VAULT, svArt.abi, provider);
  const usdc = new ethers.Contract(USDC, ERC20_ABI, provider);
  const totalStaked = await vault.totalStaked();
  const vaultOwner = await vault.owner();
  const bal = await usdc.balanceOf(raw.address);
  out.totalStaked = totalStaked.toString();
  out.ownerUsdc = bal.toString();
  if (vaultOwner.toLowerCase() !== raw.address.toLowerCase()) throw new Error("vault owner is not the deployer");
  if (totalStaked === 0n) { out.result = "skip_no_stakers"; console.log(JSON.stringify(out)); return; }
  if (amount < MIN_DEPOSIT) { out.result = "skip_below_min"; console.log(JSON.stringify(out)); return; }
  if (bal < amount) { out.result = "skip_owner_usdc_short"; console.log(JSON.stringify(out)); return; }
  if (!execute) { out.result = "would_execute"; console.log(JSON.stringify(out)); return; }

  const vaultW = new ethers.Contract(VAULT, svArt.abi, owner);
  const usdcW = new ethers.Contract(USDC, ERC20_ABI, owner);
  const allow = await usdc.allowance(raw.address, VAULT);
  if (allow < amount) {
    const txA = await usdcW.approve(VAULT, amount);
    const rcA = await txA.wait();
    if (rcA.status !== 1) throw new Error("approve failed");
    out.approveTx = txA.hash;
  }
  const txD = await vaultW.depositRewards(amount, STREAM_SECONDS);
  const rcD = await txD.wait();
  if (rcD.status !== 1) throw new Error("depositRewards failed");
  out.depositTx = txD.hash;
  out.periodFinish = (await vault.periodFinish()).toString();
  out.rewardRate = (await vault.rewardRate()).toString();
  out.result = "deposited";
  console.log(JSON.stringify(out));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
