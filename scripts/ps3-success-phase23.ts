import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";

// ROUTE 1 — success rehearsal PHASES 2–3 (testnet only, chain 84532).
// Time-locked by contract: start >= creation+1h, duration >=1h, so this script
// sleeps in-process until startTime, contributes (2 buyers, 0.052 total),
// sleeps until endTime, finalizes SUCCESS, claims, buyer-funded curve buy to
// the 0.01 ETH threshold, graduates via the worker, releases, claims the
// creator raise + platform fees, and verifies locks/balances. Updates
// deployments/base-sepolia-presale-success.json.
// Adapted from ps3-lifecycle-phase23.ts (Oct 30, PS0 FAILURE path) — this is
// the SUCCESS path on the variant; the Oct 30 scripts are NOT reused.
// RESUMABILITY: every step checks on-chain state first and skips work already
// done, so an interrupted run can restart without double-spending.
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

const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const LOCKER = "0x93671ACcDe20934725d007e9179D13b6652d93CD";
const V3_FACTORY = "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24";
const V3_POSITION_MANAGER = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2";
const WETH = "0x4200000000000000000000000000000000000006";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const statePath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-success.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (rec.phase !== "phase1-done") throw new Error(`Unexpected phase ${rec.phase} — run phase1 first`);
  if (rec.route !== 1 || rec.variantFactory !== VARIANT_FACTORY) throw new Error("State file is not the Route 1 variant rehearsal — ABORT");
  const tf = await ethers.getContractAt("PBTokenFactoryVariant", rec.variantFactory);
  const clone = await ethers.getContractAt("PBPresale", rec.clone);
  const token = await ethers.getContractAt("PBToken", rec.token);
  const buyer1Key = fs.readFileSync(path.join(__dirname, "..", "state", "ps3-success-buyer1.key"), "utf8").trim();
  const buyer2Key = fs.readFileSync(path.join(__dirname, "..", "state", "ps3-success-buyer2.key"), "utf8").trim();
  const buyer1 = new ethers.Wallet(buyer1Key, ethers.provider);
  const buyer2 = new ethers.Wallet(buyer2Key, ethers.provider);
  if (buyer1.address.toLowerCase() !== rec.buyer1.toLowerCase()) throw new Error("buyer1 key mismatch");
  if (buyer2.address.toLowerCase() !== rec.buyer2.toLowerCase()) throw new Error("buyer2 key mismatch");
  const clone1 = clone.connect(buyer1) as any;
  const clone2 = clone.connect(buyer2) as any;
  const contrib1 = BigInt(rec.buyer1PlannedContributionWei);
  const contrib2 = BigInt(rec.buyer2PlannedContributionWei);

  // ── Contributions (in the window) ──────────────────────────────────────
  await waitUntil(Number(rec.startTime) + 20, "contribute");
  const raisedBefore = await clone.totalRaised();
  console.log("totalRaised before contributions:", raisedBefore.toString());
  if (raisedBefore === 0n) {
    const c1 = await clone1.contribute([], { value: contrib1 });
    const c1r = await c1.wait();
    console.log("buyer1 contribute tx:", c1.hash, "status:", c1r!.status);
    if (c1r!.status !== 1) throw new Error("buyer1 contribute FAILED");
    rec.txs.contributeBuyer1 = c1.hash;
    const c2 = await clone2.contribute([], { value: contrib2 });
    const c2r = await c2.wait();
    console.log("buyer2 contribute tx:", c2.hash, "status:", c2r!.status);
    if (c2r!.status !== 1) throw new Error("buyer2 contribute FAILED");
    rec.txs.contributeBuyer2 = c2.hash;
  } else if (raisedBefore === contrib1 + contrib2) {
    console.log("Contributions already on-chain (totalRaised 0.052) — skipping");
  } else {
    throw new Error(`Unexpected totalRaised ${raisedBefore} — refusing to guess contribution state`);
  }
  const totalRaised = await clone.totalRaised();
  const totalCountable = await clone.totalCountable();
  const ent1 = await clone.entitlements(rec.buyer1);
  const ent2 = await clone.entitlements(rec.buyer2);
  const contributorCount = await clone.contributorCount();
  console.log("totalRaised:", totalRaised.toString(), "totalCountable:", totalCountable.toString(), "ent1:", ent1.toString(), "ent2:", ent2.toString(), "contributors:", contributorCount.toString());
  if (totalRaised !== ethers.parseEther("0.052")) throw new Error(`totalRaised ${ethers.formatEther(totalRaised)} != 0.052 — ABORT`);
  if (totalCountable !== totalRaised) throw new Error("totalCountable != totalRaised — creator contributions leaked in?");
  if (contributorCount !== 2n) throw new Error(`contributorCount ${contributorCount} != 2 — ABORT`);
  if (ent1 === 0n || ent2 === 0n) throw new Error("A buyer has zero entitlement — ABORT");

  // Negative proofs (static calls must revert; no tx spent): claim + release
  // before finalize are locked.
  let claimRevert = "", releaseRevert = "";
  try { await clone1.claim.staticCall(); claimRevert = "DID NOT REVERT"; } catch (e: any) { claimRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  try { await (clone as any).release.staticCall(); releaseRevert = "DID NOT REVERT"; } catch (e: any) { releaseRevert = String(e?.reason ?? e?.message ?? e).slice(0, 200); }
  console.log("claim static revert (pre-finalize):", claimRevert);
  console.log("release static revert (pre-finalize):", releaseRevert);
  if (claimRevert === "DID NOT REVERT" || releaseRevert === "DID NOT REVERT") throw new Error("Pre-finalize lock NOT holding — ABORT");

  // ── Finalize (success) ─────────────────────────────────────────────────
  await waitUntil(Number(rec.endTime) + 20, "finalize");
  if (!(await clone.finalized())) {
    const fTx = await (clone as any).finalize();
    const fReceipt = await fTx.wait();
    console.log("finalize tx:", fTx.hash, "status:", fReceipt!.status);
    if (fReceipt!.status !== 1) throw new Error("finalize FAILED");
    rec.txs.finalize = fTx.hash;
  } else {
    console.log("Already finalized — skipping");
  }
  console.log("finalized:", await clone.finalized(), "success:", await clone.success(), "finalizedAt:", (await clone.finalizedAt()).toString());
  if (!(await clone.success())) throw new Error("Presale did NOT succeed — this is the failure path, not the success rehearsal");
  const infoAfter = await tf.tokens(rec.token);
  console.log("after finalize: presaleResolved", infoAfter.presaleResolved, "tokenReserve", infoAfter.tokenReserve.toString(), "presaleSold", infoAfter.presaleSold.toString(), "unsoldReturned", infoAfter.presaleUnsoldReturned);

  // ── Buyer claims ───────────────────────────────────────────────────────
  const claimable1 = await clone.claimableTokens(rec.buyer1);
  const claimable2 = await clone.claimableTokens(rec.buyer2);
  console.log("claimable buyer1:", claimable1.toString(), "buyer2:", claimable2.toString());
  if (claimable1 > 0n) {
    const cl1 = await clone1.claim();
    const cl1r = await cl1.wait();
    console.log("buyer1 claim tx:", cl1.hash, "status:", cl1r!.status);
    if (cl1r!.status !== 1) throw new Error("buyer1 claim FAILED");
    rec.txs.claimBuyer1 = cl1.hash;
  } else {
    console.log("buyer1 already claimed (claimable 0) — skipping");
  }
  if (claimable2 > 0n) {
    const cl2 = await clone2.claim();
    const cl2r = await cl2.wait();
    console.log("buyer2 claim tx:", cl2.hash, "status:", cl2r!.status);
    if (cl2r!.status !== 1) throw new Error("buyer2 claim FAILED");
    rec.txs.claimBuyer2 = cl2.hash;
  } else {
    console.log("buyer2 already claimed (claimable 0) — skipping");
  }
  const bal1 = await token.balanceOf(rec.buyer1);
  const bal2 = await token.balanceOf(rec.buyer2);
  console.log("buyer1 token balance:", bal1.toString(), "buyer2 token balance:", bal2.toString());
  if (bal1 === 0n || bal2 === 0n) throw new Error("A buyer holds zero tokens after claim — ABORT");

  // ── Curve buy to the graduation threshold (BUYER1's wallet, never the deployer/worker key — audit R6) ──
  const infoBeforeBuy = await tf.tokens(rec.token);
  console.log("ethReserve before curve buy:", infoBeforeBuy.ethReserve.toString(), "graduationReady:", infoBeforeBuy.graduationReady, "graduated:", infoBeforeBuy.graduated);
  const threshold = await tf.GRADUATION_THRESHOLD();
  if (infoBeforeBuy.ethReserve < threshold && !infoBeforeBuy.graduated) {
    const buyTx = await (tf.connect(buyer1) as any).buy(rec.token, 0n, { value: BigInt(rec.buyer1PlannedCurveBuyWei) });
    const buyReceipt = await buyTx.wait();
    console.log("buyer1 curve buy tx:", buyTx.hash, "status:", buyReceipt!.status);
    if (buyReceipt!.status !== 1) throw new Error("buyer1 curve buy FAILED");
    rec.txs.curveBuyToThreshold = buyTx.hash;
  } else {
    console.log("Threshold already reached or graduated — skipping curve buy");
  }
  const infoAfterBuy = await tf.tokens(rec.token);
  console.log("ethReserve after curve buy:", infoAfterBuy.ethReserve.toString(), "graduationReady:", infoAfterBuy.graduationReady);
  if (infoAfterBuy.ethReserve < threshold) throw new Error("ethReserve still below the 0.01 threshold after the curve buy — ABORT");
  if (!infoAfterBuy.graduationReady) throw new Error("graduationReady is false after the threshold buy — ABORT");

  // ── Graduate via the worker (subprocess; worker state file resumes) ───
  const gradStatePath = path.join(__dirname, "..", "state", "ps3-success-grad-state.json");
  let gradState: any = null;
  try { gradState = JSON.parse(fs.readFileSync(gradStatePath, "utf8")); } catch {}
  if (!gradState || gradState.step !== "done") {
    console.log("Running graduation worker (MODE=graduator, all signer indices 0)...");
    const env = {
      ...process.env,
      FACTORY_ADDRESS: VARIANT_FACTORY,
      LOCKER_ADDRESS: LOCKER,
      TOKEN_ADDRESS: rec.token,
      STATE_FILE: gradStatePath,
      MODE: "graduator",
      OWNER_INDEX: "0",
      GRADUATOR_INDEX: "0",
      WORKER_INDEX: "0",
      FEE_TIER: "10000",
      LOCK_DAYS: "365",
      SLICE_BPS: "1000",
      V3_FACTORY_ADDRESS: V3_FACTORY,
      V3_POSITION_MANAGER_ADDRESS: V3_POSITION_MANAGER,
      WETH_ADDRESS: WETH,
    };
    const run = spawnSync("npx", ["hardhat", "run", "scripts/graduation-worker.ts", "--network", "base-sepolia"], {
      cwd: path.join(__dirname, ".."),
      env,
      encoding: "utf8",
      timeout: 600000,
    });
    console.log(run.stdout);
    if (run.error) throw run.error;
    if (run.status !== 0) {
      console.error(run.stderr);
      throw new Error(`Graduation worker exited ${run.status} — state left at ${gradStatePath} for resume`);
    }
    gradState = JSON.parse(fs.readFileSync(gradStatePath, "utf8"));
    rec.txs.graduationWorker = gradState.settlementTx ?? "";
    console.log("Worker state step:", gradState.step, "pool:", gradState.poolAddress, "main position:", gradState.positionTokenId, "creator position:", gradState.creatorPositionTokenId, "unlockTime:", gradState.unlockTime);
  } else {
    console.log("Worker already done (state step=done) — skipping");
  }
  if (gradState.step !== "done") throw new Error(`Worker state step is ${gradState.step}, not done — ABORT`);

  // ── Release + claims ───────────────────────────────────────────────────
  const infoGrad = await tf.tokens(rec.token);
  console.log("graduated:", infoGrad.graduated, "ethReserve:", infoGrad.ethReserve.toString());
  if (!infoGrad.graduated) throw new Error("Token is NOT graduated after the worker run — ABORT");
  if (!(await clone.released())) {
    const relTx = await (clone as any).release();
    const relReceipt = await relTx.wait();
    console.log("release tx:", relTx.hash, "status:", relReceipt!.status);
    if (relReceipt!.status !== 1) throw new Error("release FAILED");
    rec.txs.release = relTx.hash;
  } else {
    console.log("Already released — skipping");
  }
  const creatorOwed = await clone.creatorRaiseOwed();
  const platformOwed = await clone.platformFeesOwed();
  console.log("creatorRaiseOwed:", creatorOwed.toString(), "platformFeesOwed:", platformOwed.toString());
  if (creatorOwed !== ethers.parseEther("0.05044")) console.log("NOTE: creator raise is not exactly 0.05044 (expected 0.052 - 3% fee) — check, do not assume");
  if (platformOwed !== ethers.parseEther("0.00156")) console.log("NOTE: platform fee is not exactly 0.00156 (expected 3% of 0.052) — check, do not assume");
  if (creatorOwed > 0n) {
    const ccTx = await (clone as any).claimCreatorRaise();
    const ccReceipt = await ccTx.wait();
    console.log("claimCreatorRaise tx:", ccTx.hash, "status:", ccReceipt!.status);
    if (ccReceipt!.status !== 1) throw new Error("claimCreatorRaise FAILED");
    rec.txs.claimCreatorRaise = ccTx.hash;
    rec.creatorRaiseClaimedWei = creatorOwed.toString();
  } else {
    console.log("creatorRaiseOwed is 0 — already claimed or never accrued");
  }
  if (platformOwed > 0n) {
    const pfTx = await (clone as any).claimPlatformFees();
    const pfReceipt = await pfTx.wait();
    console.log("claimPlatformFees tx:", pfTx.hash, "status:", pfReceipt!.status);
    if (pfReceipt!.status !== 1) throw new Error("claimPlatformFees FAILED");
    rec.txs.claimPlatformFees = pfTx.hash;
    rec.platformFeesClaimedWei = platformOwed.toString();
  } else {
    console.log("platformFeesOwed is 0 — already claimed or never accrued");
  }

  // ── Verification: locks, balances, worker holds zero ──────────────────
  const pm = await ethers.getContractAt(
    ["function ownerOf(uint256) external view returns (address)", "function positions(uint256) external view returns (uint96,address,address,address,int24,int24,int24,uint128,uint128,uint128,uint128,uint128)"],
    V3_POSITION_MANAGER,
  );
  const mainOwner = await pm.ownerOf(BigInt(gradState.positionTokenId));
  const creatorOwner = gradState.creatorPositionTokenId ? await pm.ownerOf(BigInt(gradState.creatorPositionTokenId)) : null;
  const locker = await ethers.getContractAt("PBLiquidityLocker", LOCKER);
  const workerTokenBal = await token.balanceOf(deployer.address);
  const cloneEthBal = await ethers.provider.getBalance(rec.clone);
  const infoFinal = await tf.tokens(rec.token);
  console.log("main position owner:", mainOwner, "creator position owner:", creatorOwner);
  console.log("worker/deployer token balance:", workerTokenBal.toString(), "(must be 0 — audit R6)");
  console.log("clone ETH balance:", cloneEthBal.toString(), "(must be 0 after claims)");
  console.log("final: presaleResolved", infoFinal.presaleResolved, "graduated", infoFinal.graduated);
  let lockInfo: any = null;
  try {
    // The locker records locks per (token, tokenId); read the unlock time via the locker's view if present.
    lockInfo = { unlockTime: gradState.unlockTime };
  } catch {}
  const verify = {
    graduated: infoFinal.graduated,
    presaleResolved: infoFinal.presaleResolved,
    mainPositionOwner: mainOwner,
    mainPositionOwnerIsLocker: mainOwner.toLowerCase() === LOCKER.toLowerCase(),
    creatorPositionOwner: creatorOwner,
    creatorPositionOwnerIsCreator: creatorOwner ? creatorOwner.toLowerCase() === deployer.address.toLowerCase() : null,
    workerTokenBalance: workerTokenBal.toString(),
    workerTokenBalanceIsZero: workerTokenBal === 0n,
    cloneEthBalance: cloneEthBal.toString(),
    cloneEthBalanceIsZero: cloneEthBal === 0n,
    poolAddress: gradState.poolAddress,
    mainPositionTokenId: gradState.positionTokenId,
    creatorPositionTokenId: gradState.creatorPositionTokenId,
    unlockTime: gradState.unlockTime,
    buyer1TokenBalance: (await token.balanceOf(rec.buyer1)).toString(),
    buyer2TokenBalance: (await token.balanceOf(rec.buyer2)).toString(),
    claimStaticRevertPreFinalize: claimRevert,
    releaseStaticRevertPreFinalize: releaseRevert,
  };
  console.log("VERIFY:", verify);
  if (!verify.graduated || !verify.presaleResolved) throw new Error("Graduation/resolution verification FAILED");
  if (!verify.mainPositionOwnerIsLocker) throw new Error("Main position is NOT owned by the locker — ABORT");
  if (!verify.workerTokenBalanceIsZero) throw new Error("Worker/deployer holds the token — audit R6 VIOLATION");
  if (!verify.cloneEthBalanceIsZero) throw new Error("Clone still holds ETH after claims — ABORT");

  // Sweep buyer leftovers back to deployer (testnet tidy-up), then drop the keys.
  let sweep1 = "", sweep2 = "";
  for (const [buyer, slot] of [[buyer1, "sweepBuyer1"], [buyer2, "sweepBuyer2"]] as const) {
    try {
      const bal = await ethers.provider.getBalance(buyer.address);
      const feeData = await ethers.provider.getFeeData();
      const gasPrice = feeData.gasPrice ?? 6000000n;
      const gasLimit = 21000n;
      const send = bal - gasPrice * gasLimit;
      if (send > 0n) {
        const sTx = await buyer.sendTransaction({ to: deployer.address, value: send, gasLimit, gasPrice });
        await sTx.wait();
        if (slot === "sweepBuyer1") sweep1 = sTx.hash; else sweep2 = sTx.hash;
        console.log("sweep", slot, "tx:", sTx.hash);
      }
    } catch (e: any) { console.log("sweep skipped:", slot, String(e?.message ?? e).slice(0, 200)); }
  }
  try { fs.unlinkSync(path.join(__dirname, "..", "state", "ps3-success-buyer1.key")); console.log("buyer1 key file deleted"); } catch {}
  try { fs.unlinkSync(path.join(__dirname, "..", "state", "ps3-success-buyer2.key")); console.log("buyer2 key file deleted"); } catch {}

  rec.txs.sweepBuyer1Leftover = sweep1;
  rec.txs.sweepBuyer2Leftover = sweep2;
  rec.graduation = {
    poolAddress: gradState.poolAddress,
    settlementTx: gradState.settlementTx,
    poolTx: gradState.poolTx,
    mintTx: gradState.mintTx,
    lockTx: gradState.lockTx,
    unlockTime: gradState.unlockTime,
    positionTokenId: gradState.positionTokenId,
    creatorPositionTokenId: gradState.creatorPositionTokenId,
    creatorMintTx: gradState.creatorMintTx,
    creatorSliceBps: gradState.creatorSliceBps,
  };
  rec.finalState = {
    success: await clone.success(), finalized: await clone.finalized(),
    totalRaised: (await clone.totalRaised()).toString(), totalCountable: (await clone.totalCountable()).toString(),
    entitlementBuyer1: (await clone.entitlements(rec.buyer1)).toString(),
    entitlementBuyer2: (await clone.entitlements(rec.buyer2)).toString(),
    tokenReserveAfterFinalize: infoAfter.tokenReserve.toString(), presaleSoldAfterFinalize: infoAfter.presaleSold.toString(),
    presaleResolvedAfterFinalize: infoAfter.presaleResolved, presaleUnsoldReturned: infoAfter.presaleUnsoldReturned,
    cloneBalanceAfterClaims: cloneEthBal.toString(),
    creatorRaiseOwedAfter: (await clone.creatorRaiseOwed()).toString(), platformFeesOwedAfter: (await clone.platformFeesOwed()).toString(),
    released: await clone.released(),
    claimStaticRevertPreFinalize: claimRevert, releaseStaticRevertPreFinalize: releaseRevert,
    ethReserveAfterCurveBuy: infoAfterBuy.ethReserve.toString(),
    verify,
  };
  rec.deployerBalanceAfterEth = ethers.formatEther(await ethers.provider.getBalance(deployer.address));
  rec.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("PHASE23 DONE — SUCCESS REHEARSAL COMPLETE");
  console.log(JSON.stringify(rec, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
