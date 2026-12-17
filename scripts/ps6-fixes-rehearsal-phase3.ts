import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PS6 — LaunchPad F8/F9/F16 fixes rehearsal, PHASE 3 (testnet only, chain 84532).
 * Runs after the presale window ends. Finalize -> graduate -> release -> claims.
 * Resume-safe: every step checks on-chain state first and skips if already done.
 *
 * SUCCESS leg (graduator key drives finalize + graduate + release — the F13
 * proposal, proven live here):
 *   1. graduator calls clone.finalize()            -> finalized, success=true
 *   2. deployer curve-buys 0.0105 ETH             -> graduationReady (needs the
 *      faucet drip: deployer must hold >= 0.011 ETH; FAILS CLOSED naming the
 *      drip if short — finalize already done is fine, re-run resumes past it)
 *   3. graduator calls variant.graduate(token)     -> payout to RECIPIENT only
 *   4. graduator calls clone.release()             -> buckets booked
 *   5. buyers claim() tokens; deployer claimCreatorRaise(); OWNER
 *      claimPlatformFees() (fee 3% of 0.0502 = 0.001506; creator 0.048694)
 *   6. verify: clone ETH 0, both buckets 0, claimable 0.
 * FAILURE leg (only if phase 2 funded it):
 *   finalize -> success=false; buyer refund(); verify clone ETH 0 + token 0.
 *   If phase 2 skipped it (blocked-on-faucet), this leg is recorded skipped.
 * Finally: sweep buyer ETH leftovers to the deployer, delete the ephemeral
 * buyer keys (Phase 23 pattern — sweep FIRST, then delete, no stranded dust).
 */
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const OWNER_ADDR = "0x7cCc8AAF59e6fF22d6657A8563EC8FffB17Ba0c7";
const GRADUATOR_ADDR = "0xFE0312da11379e8e310a46303013a7E493845e64";
const RECIPIENT_ADDR = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer`);
  }
  const owner = new ethers.Wallet(process.env.LP_OWNER_PRIVATE_KEY!, ethers.provider);
  const graduator = new ethers.Wallet(process.env.LP_GRADUATOR_PRIVATE_KEY!, ethers.provider);
  if (owner.address.toLowerCase() !== OWNER_ADDR.toLowerCase()) throw new Error("Owner key mismatch — ABORT");
  if (graduator.address.toLowerCase() !== GRADUATOR_ADDR.toLowerCase()) throw new Error("Graduator key mismatch — ABORT");

  const dir = path.join(__dirname, "..");
  const statePath = path.join(dir, "deployments", "base-sepolia-fixes-rehearsal.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (rec.phase !== "phase2-done") throw new Error(`Unexpected phase ${rec.phase} — expected phase2-done`);
  const endTime = BigInt(rec.window.endTime);
  const latest = await ethers.provider.getBlock("latest");
  if (BigInt(latest!.timestamp) < endTime) {
    throw new Error(`Too early — window ends ${rec.window.endISO} (now ${new Date(Number(latest!.timestamp) * 1000).toISOString()}). Re-run after the window ends.`);
  }
  const variant = await ethers.getContractAt("PBTokenFactoryVariant", rec.variantFactory);
  const sClone = await ethers.getContractAt("PBPresale", rec.successClone);
  const fClone = await ethers.getContractAt("PBPresale", rec.failureClone);
  const sToken = await ethers.getContractAt("PBToken", rec.successToken);
  const txs = rec.txs as Record<string, string>;
  const loadBuyer = (file: string, expected: string) => {
    const key = fs.readFileSync(path.join(dir, "state", file), "utf8").trim();
    const w = new ethers.Wallet(key, ethers.provider);
    if (w.address.toLowerCase() !== expected.toLowerCase()) throw new Error(`${file} key mismatch — ABORT`);
    return w;
  };
  const buyer1 = loadBuyer("ps6-success-buyer1.key", rec.buyers.successBuyer1);
  const buyer2 = loadBuyer("ps6-success-buyer2.key", rec.buyers.successBuyer2);

  // ── SUCCESS: finalize (graduator drives it — F13 proposal live) ───────
  if (!(await sClone.finalized())) {
    const tx = await sClone.connect(graduator).finalize();
    const r = await tx.wait();
    txs.finalizeSuccess = r!.hash;
    console.log("finalize (graduator):", r!.hash);
  } else console.log("finalize already done — skipping");
  if (!(await sClone.finalized()) || !(await sClone.success())) throw new Error("Success clone did not finalize successful — ABORT");
  console.log("success finalized:", await sClone.finalized(), "success:", await sClone.success());

  // ── Curve buy to graduation readiness (deployer; NEEDS the drip) ─────
  let info = await variant.tokens(rec.successToken);
  if (!info.graduationReady) {
    const bal = await ethers.provider.getBalance(deployer.address);
    console.log("deployer balance before curve buy:", ethers.formatEther(bal));
    if (bal < ethers.parseEther("0.011")) {
      throw new Error(`CURVE BUY BLOCKED: deployer holds ${ethers.formatEther(bal)} < 0.011 ETH — faucet drip ~0.02 Sepolia ETH to ${deployer.address} (Alchemy faucet, 0.1 ETH/24h, no account) then re-run phase 3; finalize is done and the run resumes past it.`);
    }
    const BUY = ethers.parseEther("0.0105");
    const [quotedOut] = await variant.getBuyQuote(rec.successToken, BUY);
    const buyTx = await variant.buy(rec.successToken, (quotedOut * 99n) / 100n, { value: BUY });
    const buyR = await buyTx.wait();
    txs.curveBuy = buyR!.hash;
    console.log("curve buy 0.0105 ETH (tx", buyR!.hash + "), tokens out ~", ethers.formatEther(quotedOut));
    info = await variant.tokens(rec.successToken);
  } else console.log("already graduationReady — skipping curve buy");
  if (!info.graduationReady) throw new Error("Token NOT graduationReady after curve buy — ABORT");
  console.log("ethReserve:", ethers.formatEther(info.ethReserve), "graduationReady:", info.graduationReady);

  // ── Graduate via the GRADUATOR key (no-arg) — payout to RECIPIENT only ─
  info = await variant.tokens(rec.successToken);
  if (!info.graduated) {
    const recEthBefore = await ethers.provider.getBalance(RECIPIENT_ADDR);
    const recTokBefore = await sToken.balanceOf(RECIPIENT_ADDR);
    const gTx = await variant.connect(graduator).graduate(rec.successToken);
    const gR = await gTx.wait();
    txs.graduate = gR!.hash;
    const recEthAfter = await ethers.provider.getBalance(RECIPIENT_ADDR);
    const recTokAfter = await sToken.balanceOf(RECIPIENT_ADDR);
    rec.graduationPayout = {
      tx: gR!.hash,
      calledBy: "graduator key " + GRADUATOR_ADDR,
      recipientEthBefore: recEthBefore.toString(), recipientEthAfter: recEthAfter.toString(),
      recipientEthReceived: (recEthAfter - recEthBefore).toString(),
      recipientTokensBefore: recTokBefore.toString(), recipientTokensAfter: recTokAfter.toString(),
      graduatorEthUnchanged: (await ethers.provider.getBalance(GRADUATOR_ADDR)).toString(),
    };
    console.log("graduate (graduator, no-arg):", gR!.hash, "recipient ETH +", ethers.formatEther(recEthAfter - recEthBefore), "tokens +", ethers.formatEther(recTokAfter - recTokBefore));
    if (recEthAfter <= recEthBefore || recTokAfter <= recTokBefore) throw new Error("Graduation payout did not reach the recipient — ABORT");
  } else console.log("already graduated — skipping");
  if (!(await variant.isGraduated(rec.successToken))) throw new Error("Token not graduated — ABORT");

  // ── Release (graduator drives it) ──────────────────────────────────────
  if (!(await sClone.released())) {
    const tx = await sClone.connect(graduator).release();
    const r = await tx.wait();
    txs.releaseSuccess = r!.hash;
    console.log("release (graduator):", r!.hash);
  } else console.log("release already done — skipping");
  const creatorOwed = await sClone.creatorRaiseOwed();
  const feeOwed = await sClone.platformFeesOwed();
  console.log("creatorRaiseOwed:", ethers.formatEther(creatorOwed), "platformFeesOwed:", ethers.formatEther(feeOwed));
  if (creatorOwed !== ethers.parseEther("0.048694") || feeOwed !== ethers.parseEther("0.001506")) {
    throw new Error(`Bucket math off: creator ${ethers.formatEther(creatorOwed)} (expect 0.048694), fee ${ethers.formatEther(feeOwed)} (expect 0.001506) — ABORT`);
  }

  // ── Buyer claims ───────────────────────────────────────────────────────
  for (const [name, b] of [["buyer1", buyer1], ["buyer2", buyer2]] as const) {
    const claimable = await sClone.claimableTokens(b.address);
    if (claimable > 0n) {
      const tx = await sClone.connect(b).claim();
      const r = await tx.wait();
      txs["claim" + name] = r!.hash;
      console.log(`${name} claimed ${ethers.formatEther(claimable)} tokens (tx ${r!.hash})`);
    } else console.log(`${name} nothing claimable — skipping`);
    if ((await sClone.claimableTokens(b.address)) !== 0n) throw new Error(`${name} still has claimable tokens — ABORT`);
    console.log(`${name} token balance:`, ethers.formatEther(await sToken.balanceOf(b.address)));
  }

  // ── Creator raise (deployer) + platform fee (OWNER key) ───────────────
  const depEthBefore = await ethers.provider.getBalance(deployer.address);
  if ((await sClone.creatorRaiseOwed()) > 0n) {
    const tx = await sClone.claimCreatorRaise();
    const r = await tx.wait();
    txs.claimCreatorRaise = r!.hash;
    console.log("creator raise claimed (tx", r!.hash + "), deployer ETH +", ethers.formatEther((await ethers.provider.getBalance(deployer.address)) - depEthBefore));
  }
  const ownerEthBefore = await ethers.provider.getBalance(OWNER_ADDR);
  if ((await sClone.platformFeesOwed()) > 0n) {
    const tx = await sClone.connect(owner).claimPlatformFees();
    const r = await tx.wait();
    txs.claimPlatformFees = r!.hash;
    console.log("platform fee claimed by OWNER key (tx", r!.hash + "), owner ETH +", ethers.formatEther((await ethers.provider.getBalance(OWNER_ADDR)) - ownerEthBefore));
  }
  const sCloneEth = await ethers.provider.getBalance(rec.successClone);
  console.log("success clone ETH after all claims:", ethers.formatEther(sCloneEth));
  if (sCloneEth !== 0n) throw new Error("Success clone still holds ETH — ABORT");
  if ((await sClone.creatorRaiseOwed()) !== 0n || (await sClone.platformFeesOwed()) !== 0n) throw new Error("Buckets not zero — ABORT");

  // ── FAILURE leg (only if phase 2 funded it) ───────────────────────────
  if (rec.failureLeg?.funded === true) {
    if (!(await fClone.finalized())) {
      const tx = await fClone.finalize();
      const r = await tx.wait();
      txs.finalizeFailure = r!.hash;
      console.log("failure finalize (deployer):", r!.hash);
    }
    if ((await fClone.success()) !== false) throw new Error("Failure clone finalized SUCCESS — wrong leg — ABORT");
    const buyerF = loadBuyer("ps6-failure-buyer.key", rec.buyers.failureBuyer);
    const refundable = await fClone.refundableWei(buyerF.address);
    if (refundable > 0n) {
      const tx = await fClone.connect(buyerF).refund();
      const r = await tx.wait();
      txs.refundFailureBuyer = r!.hash;
      console.log("failure buyer refunded", ethers.formatEther(refundable), "(tx", r!.hash + ")");
    }
    const fCloneEth = await ethers.provider.getBalance(rec.failureClone);
    const fCloneTok = await ethers.getContractAt("PBToken", rec.failureToken);
    console.log("failure clone ETH:", ethers.formatEther(fCloneEth), "token balance:", ethers.formatEther(await fCloneTok.balanceOf(rec.failureClone)));
    if (fCloneEth !== 0n) throw new Error("Failure clone still holds ETH — ABORT");
    if ((await fClone.refundableWei(buyerF.address)) !== 0n) throw new Error("Failure buyer still refundable — ABORT");
    rec.failureLeg.done = true;
  } else {
    console.log("FAILURE LEG SKIPPED (phase 2: blocked-on-faucet — no contribution ever happened; nothing to refund).");
    rec.failureLeg.done = false;
  }

  // ── Sweep buyer leftovers + delete ephemeral keys ──────────────────────
  const sweepTargets: Array<[string, any]> = [["ps6-success-buyer1.key", buyer1], ["ps6-success-buyer2.key", buyer2]];
  if (rec.failureLeg?.funded === true) {
    try { sweepTargets.push(["ps6-failure-buyer.key", loadBuyer("ps6-failure-buyer.key", rec.buyers.failureBuyer)]); } catch { /* key already gone */ }
  }
  for (const [file, w] of sweepTargets) {
    try {
      const bal = await ethers.provider.getBalance(w.address);
      if (bal > ethers.parseEther("0.000002")) {
        const tx = await w.sendTransaction({ to: deployer.address, value: bal - ethers.parseEther("0.000001") });
        await tx.wait();
        console.log(`swept ${file}: ${ethers.formatEther(bal - ethers.parseEther("0.000001"))} ETH -> deployer (tx ${tx.hash})`);
        txs["sweep-" + file] = tx.hash;
      } else console.log(`${file}: balance ${ethers.formatEther(bal)} — dust, no sweep`);
      fs.unlinkSync(path.join(dir, "state", file));
      console.log(`${file}: deleted`);
    } catch (e: any) {
      console.log(`${file}: sweep/delete skipped (${String(e?.message ?? e).slice(0, 120)})`);
    }
  }

  rec.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("\nPS6 REHEARSAL DONE. Final state written to", statePath);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
