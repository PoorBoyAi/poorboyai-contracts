import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// INSIDE AUDIT step 5 — resume (phase 2) for the failure-path re-check.
// Phase 1 (create/deploy/curve-closed proof) is already on-chain; see
// deployments/base-sepolia-presale-failure-recheck.json. This script funds
// an ephemeral buyer, contributes 0.0015 ETH (< 0.05 soft cap), waits for
// endTime, finalizes (expect success=false), proves claim/release revert,
// refunds, and proves the clone drains to zero. Testnet only, chain 84532.
// Sleeps in-process until the window closes (~2h). Ephemeral buyer key at
// state/ps5-buyer.key (0600) is deleted at the end.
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
  const statePath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-failure-recheck.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  const tokenFactory = await ethers.getContractAt("PBTokenFactory", rec.variantFactory);
  const clone = await ethers.getContractAt("PBPresale", rec.clone);
  if ((await tokenFactory.presaleFactory()) !== rec.presaleFactory) throw new Error("variant pointer mismatch");

  const buyer = ethers.Wallet.createRandom();
  const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.002") });
  await fundTx.wait();
  console.log("Buyer wallet:", buyer.address, "fund tx:", fundTx.hash);
  const keyPath = path.join(__dirname, "..", "state", "ps5-buyer.key");
  fs.writeFileSync(keyPath, buyer.privateKey, { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch {}
  rec.buyer = buyer.address;
  rec.txs.fundBuyer = fundTx.hash;
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));

  const buyerWallet = new ethers.Wallet(buyer.privateKey, ethers.provider);
  const buyerClone = clone.connect(buyerWallet) as any;

  await waitUntil(Number(rec.startTime) + 20, "contribute");
  const contrib = ethers.parseEther("0.0015");
  const cTx = await buyerClone.contribute([], { value: contrib });
  const cReceipt = await cTx.wait();
  console.log("contribute tx:", cTx.hash, "status:", cReceipt!.status);
  console.log("totalRaised:", (await clone.totalRaised()).toString(), "totalCountable:", (await clone.totalCountable()).toString(), "entitlement:", (await clone.entitlements(buyer.address)).toString(), "contributorCount:", (await clone.contributorCount()).toString());

  await waitUntil(Number(rec.endTime) + 20, "finalize");
  const fTx = await (clone as any).finalize();
  const fReceipt = await fTx.wait();
  console.log("finalize tx:", fTx.hash, "status:", fReceipt!.status);
  console.log("finalized:", await clone.finalized(), "success:", await clone.success(), "finalizedAt:", (await clone.finalizedAt()).toString());
  const infoAfter = await tokenFactory.tokens(rec.token);
  console.log("after finalize: presaleResolved", infoAfter.presaleResolved, "tokenReserve", infoAfter.tokenReserve.toString(), "presaleReserved/sold", infoAfter.presaleReserved.toString(), infoAfter.presaleSold.toString(), "unsoldReturned", infoAfter.presaleUnsoldReturned);
  console.log("clone balance:", (await ethers.provider.getBalance(rec.clone)).toString(), "creator owed:", (await clone.creatorRaiseOwed()).toString(), "platform owed:", (await clone.platformFeesOwed()).toString(), "released:", await clone.released());

  let claimRevert = "", releaseRevert = "";
  try { await buyerClone.claim.staticCall(); claimRevert = "DID NOT REVERT"; } catch (e: any) { claimRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  try { await (clone as any).release.staticCall(); releaseRevert = "DID NOT REVERT"; } catch (e: any) { releaseRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  console.log("claim static revert:", claimRevert);
  console.log("release static revert:", releaseRevert);
  if (claimRevert === "DID NOT REVERT" || releaseRevert === "DID NOT REVERT") throw new Error("Negative proof failed — claim/release callable after failed finalize");

  const buyerBalBefore = await ethers.provider.getBalance(buyer.address);
  const rTx = await buyerClone.refund();
  const rReceipt = await rTx.wait();
  console.log("refund tx:", rTx.hash, "status:", rReceipt!.status);
  const buyerBalAfter = await ethers.provider.getBalance(buyer.address);
  console.log("buyer balance before refund:", buyerBalBefore.toString(), "after:", buyerBalAfter.toString());
  const cloneBalAfter = await ethers.provider.getBalance(rec.clone);
  console.log("clone balance after refund:", cloneBalAfter.toString(), "refunded flag:", await clone.refunded(buyer.address));
  if (cloneBalAfter !== 0n) throw new Error("CLONE NOT DRAINED — balance nonzero after refund");

  const buyTx = await tokenFactory.buy(rec.token, 0n, { value: ethers.parseEther("0.0001") });
  const buyReceipt = await buyTx.wait();
  console.log("curve buy after finalize tx:", buyTx.hash, "status:", buyReceipt!.status);
  const infoFinal = await tokenFactory.tokens(rec.token);
  console.log("final token info: ethReserve", infoFinal.ethReserve.toString(), "tokenReserve", infoFinal.tokenReserve.toString(), "presaleResolved", infoFinal.presaleResolved);

  let sweepTx = "";
  try {
    const bal = await ethers.provider.getBalance(buyer.address);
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

  rec.txs.contribute = cTx.hash;
  rec.txs.finalize = fTx.hash;
  rec.txs.refund = rTx.hash;
  rec.txs.curveBuyAfterFinalize = buyTx.hash;
  rec.txs.sweepBuyerLeftover = sweepTx;
  rec.finalState = {
    success: await clone.success(), finalized: await clone.finalized(),
    totalRaised: (await clone.totalRaised()).toString(), totalCountable: (await clone.totalCountable()).toString(),
    entitlement: (await clone.entitlements(buyer.address)).toString(),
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
