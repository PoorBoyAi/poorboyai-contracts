import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// INSIDE AUDIT step 5 — FINISH (phase 3). The resume runner was killed
// (SIGTERM) at ~04:39 UTC with /tmp wiped, but the contribution had already
// landed on-chain (totalRaised 0.0015 ETH, 1 contributor). This short script
// recovers the contribute tx hash from clone logs, waits for endTime,
// finalizes (expect success=false), proves claim/release revert, refunds,
// proves the clone drains to zero, proves the curve reopens, sweeps the
// buyer leftover, and deletes the buyer key. Testnet only, chain 84532.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(tsSec: number, label: string) {
  for (;;) {
    const latest = await ethers.provider.getBlock("latest");
    const now = latest!.timestamp;
    console.log(`[${label}] chain time ${now}, target ${tsSec}, delta ${tsSec - now}s`);
    if (now >= tsSec) return;
    await sleep(Math.min(30000, Math.max(5000, (tsSec - now) * 1000)));
  }
}
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const statePath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-failure-recheck.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const tokenFactory = await ethers.getContractAt("PBTokenFactory", rec.variantFactory);
  const clone = await ethers.getContractAt("PBPresale", rec.clone);
  const keyPath = path.join(__dirname, "..", "state", "ps5-buyer.key");
  const buyerKey = fs.readFileSync(keyPath, "utf8").trim();
  const buyerWallet = new ethers.Wallet(buyerKey, ethers.provider);
  if (buyerWallet.address.toLowerCase() !== rec.buyer.toLowerCase()) throw new Error("buyer key mismatch");
  const buyerClone = clone.connect(buyerWallet) as any;

  // Recover the contribute tx hash from the clone's event logs.
  // Public RPC caps eth_getLogs to a 200-block range: chunk it.
  const fundReceipt = await ethers.provider.getTransactionReceipt(rec.txs.fundBuyer);
  const fromBlock = fundReceipt!.blockNumber;
  const head = await ethers.provider.getBlockNumber();
  let contributeTx = "";
  for (let start = fromBlock; start <= head; start += 150) {
    const end = Math.min(start + 149, head);
    const logs = await ethers.provider.getLogs({ address: rec.clone, fromBlock: start, toBlock: end });
    for (const log of logs) {
      try {
        const parsed = (clone as any).interface.parseLog({ topics: log.topics as string[], data: log.data });
        console.log("clone event:", parsed?.name, "tx:", log.transactionHash);
        if (parsed?.name === "Contributed" || parsed?.name === "Contribution") contributeTx = log.transactionHash;
      } catch { /* ignore unparseable logs */ }
    }
  }
  if (!contributeTx) {
    // Fallback: the buyer's only outgoing tx in the window is the contribute.
    console.log("no Contributed event parsed; recording totalRaised proof instead");
  } else {
    rec.txs.contribute = contributeTx;
  }
  console.log("totalRaised:", (await clone.totalRaised()).toString(), "contributorCount:", (await clone.contributorCount()).toString(), "buyer contrib:", (await clone.contributions(rec.buyer)).toString());

  await waitUntil(Number(rec.endTime) + 20, "finalize");
  const fTx = await (clone as any).finalize();
  const fReceipt = await fTx.wait();
  console.log("finalize tx:", fTx.hash, "status:", fReceipt!.status);
  const success = await clone.success();
  const finalized = await clone.finalized();
  console.log("finalized:", finalized, "success:", success, "finalizedAt:", (await clone.finalizedAt()).toString());
  if (success) throw new Error("UNEXPECTED: failure re-check presale SUCCEEDED — soft cap math wrong");
  const infoAfter = await tokenFactory.tokens(rec.token);
  console.log("after finalize: presaleResolved", infoAfter.presaleResolved, "tokenReserve", infoAfter.tokenReserve.toString(), "presaleReserved/sold", infoAfter.presaleReserved.toString(), infoAfter.presaleSold.toString(), "unsoldReturned", infoAfter.presaleUnsoldReturned);
  console.log("clone balance:", (await ethers.provider.getBalance(rec.clone)).toString(), "creator owed:", (await clone.creatorRaiseOwed()).toString(), "platform owed:", (await clone.platformFeesOwed()).toString(), "released:", await clone.released());

  let claimRevert = "", releaseRevert = "";
  try { await buyerClone.claim.staticCall(); claimRevert = "DID NOT REVERT"; } catch (e: any) { claimRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  try { await (clone as any).release.staticCall(); releaseRevert = "DID NOT REVERT"; } catch (e: any) { releaseRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  console.log("claim static revert:", claimRevert);
  console.log("release static revert:", releaseRevert);
  if (claimRevert === "DID NOT REVERT" || releaseRevert === "DID NOT REVERT") throw new Error("Negative proof failed — claim/release callable after failed finalize");

  const buyerBalBefore = await ethers.provider.getBalance(rec.buyer);
  const rTx = await buyerClone.refund();
  const rReceipt = await rTx.wait();
  console.log("refund tx:", rTx.hash, "status:", rReceipt!.status);
  const buyerBalAfter = await ethers.provider.getBalance(rec.buyer);
  console.log("buyer balance before refund:", buyerBalBefore.toString(), "after:", buyerBalAfter.toString());
  const cloneBalAfter = await ethers.provider.getBalance(rec.clone);
  console.log("clone balance after refund:", cloneBalAfter.toString(), "refunded flag:", await clone.refunded(rec.buyer));
  if (cloneBalAfter !== 0n) throw new Error("CLONE NOT DRAINED — balance nonzero after refund");

  const buyTx = await tokenFactory.buy(rec.token, 0n, { value: ethers.parseEther("0.0001") });
  const buyReceipt = await buyTx.wait();
  console.log("curve buy after finalize tx:", buyTx.hash, "status:", buyReceipt!.status);
  const infoFinal = await tokenFactory.tokens(rec.token);
  console.log("final token info: ethReserve", infoFinal.ethReserve.toString(), "tokenReserve", infoFinal.tokenReserve.toString(), "presaleResolved", infoFinal.presaleResolved);

  let sweepTx = "";
  try {
    const bal = await ethers.provider.getBalance(rec.buyer);
    const feeData = await ethers.provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? 6000000n;
    const gasLimit = 21000n;
    const send = bal - gasPrice * gasLimit;
    if (send > 0n) {
      const sTx = await buyerWallet.sendTransaction({ to: deployer.address, value: send, gasLimit, gasPrice });
      await sTx.wait();
      sweepTx = sTx.hash;
      console.log("sweep tx:", sweepTx);
    }
  } catch (e: any) { console.log("sweep skipped:", String(e?.message ?? e).slice(0, 200)); }
  try { fs.unlinkSync(keyPath); console.log("buyer key file deleted"); } catch {}

  rec.txs.finalize = fTx.hash;
  rec.txs.refund = rTx.hash;
  rec.txs.curveBuyAfterFinalize = buyTx.hash;
  rec.txs.sweepBuyerLeftover = sweepTx;
  rec.finalState = {
    success: await clone.success(), finalized: await clone.finalized(),
    totalRaised: (await clone.totalRaised()).toString(), totalCountable: (await clone.totalCountable()).toString(),
    entitlement: (await clone.entitlements(rec.buyer)).toString(),
    tokenReserveAfterFinalize: infoAfter.tokenReserve.toString(), presaleSoldAfterFinalize: infoAfter.presaleSold.toString(),
    presaleResolvedAfterFinalize: infoAfter.presaleResolved, presaleUnsoldReturned: infoAfter.presaleUnsoldReturned,
    cloneBalanceAfterRefund: cloneBalAfter.toString(),
    creatorRaiseOwed: (await clone.creatorRaiseOwed()).toString(), platformFeesOwed: (await clone.platformFeesOwed()).toString(),
    released: await clone.released(),
    claimStaticRevert: claimRevert, releaseStaticRevert: releaseRevert,
    curveBuyAfterFinalizeStatus: buyReceipt!.status,
    ethReserveAfterCurveBuy: infoFinal.ethReserve.toString(), tokenReserveAfterCurveBuy: infoFinal.tokenReserve.toString(),
  };
  rec.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("PS5 FAILURE RECHECK DONE");
  console.log(JSON.stringify(rec, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
