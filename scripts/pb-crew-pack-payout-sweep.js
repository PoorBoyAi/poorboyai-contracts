// PB CREW PACK — daily payout sweep signer (2026-12-06).
// Rowdy's tap: "Make payouts automatic — daily claim + prize pay."
// Driven by launch-run/pack-payout-sweep.py, which owns ALL decisions
// (thresholds, ledger, D1 prize rows). This script is hands only:
//   read  — creatorProceedsOwed + wallet balance + gas price (no key use
//           beyond deriving the asserted signer address)
//   claim — claimCreatorProceeds() on the Crew Pack collection ONLY
//   pay   — send an exact wei amount to one address (params via stdin)
// The creator/cold wallet's mnemonic arrives via DEPLOYER_MNEMONIC in
// the process env ONLY (the creator-fee-route.py pattern) — never
// printed, echoed, logged, or written anywhere. State-changing modes
// require SWEEP_CONFIRM=1. Signer is ASSERTED == creator/cold wallet
// and chainId == 8453 before any transaction. Platform fees are NEVER
// claimed here — claimPlatformFees is out of scope by design.
// Usage:
//   node pb-crew-pack-payout-sweep.js read
//   SWEEP_CONFIRM=1 node pb-crew-pack-payout-sweep.js claim
//   SWEEP_CONFIRM=1 node pb-crew-pack-payout-sweep.js pay   (stdin: {"to":"0x..","amountWei":"123"})
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const COLLECTION = "0x51fAa673f9eCb7F44725B888a7f0E64151D5C4ED";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];
const RECEIPT_TIMEOUT_MS = 150000;
const RECEIPT_POLL_MS = 4000;

function out(obj) {
  console.log("RESULT_JSON:", JSON.stringify(obj));
}

async function connect() {
  let lastErr = null;
  const providers = [];
  for (const rpc of RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(rpc, 8453);
      const net = await p.getNetwork();
      if (Number(net.chainId) !== 8453) throw new Error(`chainId ${net.chainId} != 8453`);
      providers.push(p);
    } catch (e) {
      lastErr = e;
    }
  }
  if (!providers.length) throw new Error(`No Base RPC reachable: ${lastErr && lastErr.message}`);
  return providers;
}

function loadWallet(providers) {
  const mnemonic = process.env.DEPLOYER_MNEMONIC;
  if (!mnemonic) throw new Error("DEPLOYER_MNEMONIC not in env. Refusing.");
  const wallet = ethers.Wallet.fromPhrase(mnemonic).connect(providers[0]);
  if (wallet.address.toLowerCase() !== COLD.toLowerCase())
    throw new Error(`Derived signer ${wallet.address} != creator/cold wallet. Refusing.`);
  return wallet;
}

function collContract(providers, signerOrProvider) {
  const abi = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "src", "PBCollection.sol", "PBCollection.json"),
      "utf8"
    )
  ).abi;
  return new ethers.Contract(COLLECTION, abi, signerOrProvider || providers[0]);
}

// Poll the receipt across ALL providers (publicnode's archive-token
// quirk killed a tx.wait() during the reveal — never rely on one RPC).
async function awaitReceipt(providers, hash) {
  const deadline = Date.now() + RECEIPT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    for (const p of providers) {
      try {
        const r = await p.getTransactionReceipt(hash);
        if (r) return r;
      } catch {
        /* try next provider / next poll */
      }
    }
    await new Promise((res) => setTimeout(res, RECEIPT_POLL_MS));
  }
  return null;
}

async function readState(providers) {
  const provider = providers[0];
  const drop = collContract(providers);
  const [owed, fees, balance, feeData, creator] = await Promise.all([
    drop.creatorProceedsOwed(),
    drop.platformFeesOwed(),
    provider.getBalance(COLD),
    provider.getFeeData(),
    drop.creator(),
  ]);
  if (creator.toLowerCase() !== COLD.toLowerCase())
    throw new Error(`On-chain creator ${creator} != cold wallet. Refusing.`);
  const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? 0n;
  return {
    signer: COLD,
    chainId: 8453,
    collection: COLLECTION,
    creatorProceedsOwedWei: owed.toString(),
    platformFeesOwedWei: fees.toString(),
    walletBalanceWei: balance.toString(),
    gasPriceWei: gasPrice.toString(),
  };
}

async function doClaim(providers, wallet) {
  const provider = providers[0];
  const drop = collContract(providers, wallet);
  const owedBefore = await drop.creatorProceedsOwed();
  const balBefore = await provider.getBalance(COLD);
  if (owedBefore === 0n) {
    out({ outcome: "nothing", txHash: null, claimedWei: "0", gasWei: "0", owedAfterWei: "0", balanceBeforeWei: balBefore.toString(), balanceAfterWei: balBefore.toString() });
    return;
  }
  const tx = await drop.claimCreatorProceeds();
  const receipt = await awaitReceipt(providers, tx.hash);
  if (!receipt) {
    // Broadcast happened; confirmation unknown. The caller stops the
    // run and does NOT credit the ledger — next run reconciles.
    out({ outcome: "unknown", txHash: tx.hash, claimedWei: owedBefore.toString(), gasWei: null, owedAfterWei: null, balanceBeforeWei: balBefore.toString(), balanceAfterWei: null });
    return;
  }
  const gasWei = receipt.gasUsed * receipt.gasPrice;
  const owedAfter = await drop.creatorProceedsOwed();
  const balAfter = await provider.getBalance(COLD);
  out({
    outcome: receipt.status === 1 ? "claimed" : "reverted",
    txHash: tx.hash,
    claimedWei: owedBefore.toString(),
    gasWei: gasWei.toString(),
    owedAfterWei: owedAfter.toString(),
    balanceBeforeWei: balBefore.toString(),
    balanceAfterWei: balAfter.toString(),
  });
}

async function doPay(providers, wallet, params) {
  const to = String(params.to || "");
  const amountWei = BigInt(String(params.amountWei || "0"));
  if (!/^0x[0-9a-fA-F]{40}$/.test(to)) throw new Error(`Bad recipient address: ${to}`);
  if (to.toLowerCase() === COLLECTION.toLowerCase()) throw new Error("Recipient is the collection itself. Refusing.");
  if (amountWei <= 0n) throw new Error("Non-positive amount. Refusing.");
  const provider = providers[0];
  const balBefore = await provider.getBalance(COLD);
  // Pre-broadcast checks: a failure here means NO tx exists, which the
  // caller treats distinctly ('not_sent') from a broadcast outcome.
  let gasEstimate;
  try {
    gasEstimate = await provider.estimateGas({ from: COLD, to, value: amountWei });
  } catch (e) {
    out({ outcome: "not_sent", reason: `estimateGas failed: ${e.shortMessage || e.message}`, txHash: null, amountWei: amountWei.toString(), to, gasWei: null, balanceBeforeWei: balBefore.toString(), balanceAfterWei: balBefore.toString() });
    return;
  }
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.gasPrice ?? feeData.maxFeePerGas ?? 0n;
  if (balBefore < amountWei + gasEstimate * gasPrice) {
    out({ outcome: "not_sent", reason: "insufficient wallet balance for amount + gas", txHash: null, amountWei: amountWei.toString(), to, gasWei: null, balanceBeforeWei: balBefore.toString(), balanceAfterWei: balBefore.toString() });
    return;
  }
  const tx = await wallet.sendTransaction({ to, value: amountWei });
  const receipt = await awaitReceipt(providers, tx.hash);
  if (!receipt) {
    out({ outcome: "unknown", txHash: tx.hash, amountWei: amountWei.toString(), to, gasWei: null, balanceBeforeWei: balBefore.toString(), balanceAfterWei: null });
    return;
  }
  const gasWei = receipt.gasUsed * receipt.gasPrice;
  const balAfter = await provider.getBalance(COLD);
  out({
    outcome: receipt.status === 1 ? "paid" : "reverted",
    txHash: tx.hash,
    amountWei: amountWei.toString(),
    to,
    gasWei: gasWei.toString(),
    balanceBeforeWei: balBefore.toString(),
    balanceAfterWei: balAfter.toString(),
  });
}

async function main() {
  const mode = process.argv[2];
  if (!["read", "claim", "pay"].includes(mode)) throw new Error("Usage: read|claim|pay");
  if (mode !== "read" && process.env.SWEEP_CONFIRM !== "1")
    throw new Error("Not armed: SWEEP_CONFIRM=1 required for claim/pay.");
  const providers = await connect();
  const code = await providers[0].getCode(COLLECTION);
  if (!code || code === "0x") throw new Error("No code at collection address. Refusing.");

  if (mode === "read") {
    // Derive + assert the signer too, so a bad mnemonic fails here,
    // in read-only mode, before any armed run depends on it.
    loadWallet(providers);
    out(await readState(providers));
    return;
  }
  const wallet = loadWallet(providers);
  console.log("Signer (asserted == creator/cold):", wallet.address, "| ChainId: 8453 OK | Collection:", COLLECTION);
  if (mode === "claim") await doClaim(providers, wallet);
  else {
    const raw = fs.readFileSync(0, "utf8");
    await doPay(providers, wallet, JSON.parse(raw));
  }
}

main().catch((e) => {
  console.error("ERROR:", e.message || e);
  process.exit(1);
});
