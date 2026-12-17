import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// Task 3 phases 2–3 (testnet only, chain 84532). Time-locked by contract:
// start >= creation+1h, duration >=1h, so this script sleeps in-process
// until startTime, contributes, sleeps until endTime, then finalizes,
// refunds, and proves curve-open. Updates deployments/base-sepolia-presale-lifecycle.json.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(tsSec: number, label: string) {
  for (;;) {
    const latest = await ethers.provider.getBlock("latest");
    const now = latest!.timestamp;
    console.log(`[${label}] chain time ${now}, target ${tsSec}, delta ${tsSec - now}s`);
    if (now >= tsSec) return;
    await sleep(Math.min(60000, Math.max(5000, (tsSec - now) * 1000)));
  }
}
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const statePath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-lifecycle.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const tf = await ethers.getContractAt("PBTokenFactory", rec.ps0Factory);
  const clone = await ethers.getContractAt("PBPresale", rec.clone);
  const buyerKey = fs.readFileSync(path.join(__dirname, "..", "state", "ps3-buyer.key"), "utf8").trim();
  const buyer = new ethers.Wallet(buyerKey, ethers.provider);
  if (buyer.address.toLowerCase() !== rec.buyer.toLowerCase()) throw new Error("buyer key mismatch");
  const buyerClone = clone.connect(buyer) as any;

  await waitUntil(Number(rec.startTime) + 20, "contribute");
  const contrib = BigInt(rec.plannedContributionWei);
  const cTx = await buyerClone.contribute([], { value: contrib });
  const cReceipt = await cTx.wait();
  console.log("contribute tx:", cTx.hash, "status:", cReceipt!.status);
  console.log("totalRaised:", (await clone.totalRaised()).toString(), "totalCountable:", (await clone.totalCountable()).toString(), "entitlement:", (await clone.entitlements(rec.buyer)).toString(), "contributorCount:", (await clone.contributorCount()).toString());

  await waitUntil(Number(rec.endTime) + 20, "finalize");
  const fTx = await (clone as any).finalize();
  const fReceipt = await fTx.wait();
  console.log("finalize tx:", fTx.hash, "status:", fReceipt!.status);
  console.log("finalized:", await clone.finalized(), "success:", await clone.success(), "finalizedAt:", (await clone.finalizedAt()).toString());
  const infoAfter = await tf.tokens(rec.token);
  console.log("after finalize: presaleResolved", infoAfter.presaleResolved, "tokenReserve", infoAfter.tokenReserve.toString(), "presaleReserved/sold", infoAfter.presaleReserved.toString(), infoAfter.presaleSold.toString(), "unsoldReturned", infoAfter.presaleUnsoldReturned);
  console.log("clone balance:", (await ethers.provider.getBalance(rec.clone)).toString(), "feeBps owed buckets before release-attempt: creator", (await clone.creatorRaiseOwed()).toString(), "platform", (await clone.platformFeesOwed()).toString(), "released", await clone.released());

  // Negative proofs (static calls must revert; no tx spent).
  let claimRevert = "", releaseRevert = "";
  try { await buyerClone.claim.staticCall(); claimRevert = "DID NOT REVERT"; } catch (e: any) { claimRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  try { await (clone as any).release.staticCall(); releaseRevert = "DID NOT REVERT"; } catch (e: any) { releaseRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  console.log("claim static revert:", claimRevert);
  console.log("release static revert:", releaseRevert);

  const buyerBalBefore = await ethers.provider.getBalance(rec.buyer);
  const rTx = await buyerClone.refund();
  const rReceipt = await rTx.wait();
  console.log("refund tx:", rTx.hash, "status:", rReceipt!.status);
  const buyerBalAfter = await ethers.provider.getBalance(rec.buyer);
  console.log("buyer balance before refund:", buyerBalBefore.toString(), "after:", buyerBalAfter.toString());
  console.log("clone balance after refund:", (await ethers.provider.getBalance(rec.clone)).toString(), "refunded flag:", await clone.refunded(rec.buyer));

  // Curve-open proof after finalize: a real curve buy must now succeed.
  const buyTx = await tf.buy(rec.token, 0n, { value: ethers.parseEther("0.0001") });
  const buyReceipt = await buyTx.wait();
  console.log("curve buy after finalize tx:", buyTx.hash, "status:", buyReceipt!.status);
  const infoFinal = await tf.tokens(rec.token);
  console.log("final token info: ethReserve", infoFinal.ethReserve.toString(), "tokenReserve", infoFinal.tokenReserve.toString(), "presaleResolved", infoFinal.presaleResolved);

  // Sweep buyer leftover back to deployer (testnet tidy-up), then drop the key.
  let sweepTx = "";
  try {
    const bal = await ethers.provider.getBalance(rec.buyer);
    const feeData = await ethers.provider.getFeeData();
    const gasPrice = feeData.gasPrice ?? 6000000n;
    const gasLimit = 21000n;
    const send = bal - gasPrice * gasLimit;
    if (send > 0n) {
      const sTx = await buyer.sendTransaction({ to: deployer.address, value: send, gasLimit, gasPrice });
      await sTx.wait();
      sweepTx = sTx.hash;
      console.log("sweep tx:", sweepTx);
    }
  } catch (e: any) { console.log("sweep skipped:", String(e?.message ?? e).slice(0, 200)); }
  try { fs.unlinkSync(path.join(__dirname, "..", "state", "ps3-buyer.key")); console.log("buyer key file deleted"); } catch {}

  rec.txs.contribute = cTx.hash;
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
    cloneBalanceAfterRefund: (await ethers.provider.getBalance(rec.clone)).toString(),
    creatorRaiseOwed: (await clone.creatorRaiseOwed()).toString(), platformFeesOwed: (await clone.platformFeesOwed()).toString(),
    released: await clone.released(),
    claimStaticRevert: claimRevert, releaseStaticRevert: releaseRevert,
    curveBuyAfterFinalizeStatus: buyReceipt!.status,
    ethReserveAfterCurveBuy: infoFinal.ethReserve.toString(), tokenReserveAfterCurveBuy: infoFinal.tokenReserve.toString(),
  };
  rec.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("PHASE23 DONE");
  console.log(JSON.stringify(rec, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
