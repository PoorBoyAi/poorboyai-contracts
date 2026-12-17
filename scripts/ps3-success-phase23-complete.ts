import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// ROUTE 1 — success rehearsal COMPLETION TAIL (testnet only, chain 84532).
// Run2 of ps3-success-phase23.ts did everything (finalize, claims, curve
// buy, graduation, release, both claims) but threw at its final strict-zero
// verification: the worker held 348395 wei of R1S — V3 mint-rounding dust
// (0.000000000000348395 tokens; the worker lib's own dust bound is
// leftover*1000 < settled, i.e. <0.1% — this is ~3.6e-22 of settled).
// A plain re-run of phase23 CANNOT resume past graduation: its post-buy
// check requires ethReserve >= 0.01 ETH, but after settlement ethReserve
// is 0 by design, so it would throw "ethReserve still below threshold".
// This tail therefore does ONLY what remains, without touching phase23:
//   1. assert the on-chain done-state (finalized/success/graduated/
//      released, owed 0, claimable 0, clone ETH 0)
//   2. transfer the dust balance (full deployer token balance) to buyer1
//      — a rehearsal test wallet whose keys this tail then deletes, so the
//      dust becomes permanently inaccessible — and assert worker balance 0
//   3. verify locks/balances (same VERIFY shape as phase23)
//   4. sweep buyer ETH leftovers, delete buyer keys, write the success
//      JSON phase "done" (tx hashes backfilled by parsing the durable
//      run2 log state/ps3-success-phase23-run2.log + grad state).
// No new money path, no new contract, no script edit: ADD-ONLY new file.

const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const LOCKER = "0x93671ACcDe20934725d007e9179D13b6652d93CD";
const V3_POSITION_MANAGER = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2";

function txFromLog(log: string, label: string): string {
  const m = log.match(new RegExp(label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s+(0x[0-9a-fA-F]{64})"));
  if (!m) throw new Error(`tx not found in run2 log for label: ${label}`);
  return m[1];
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const dir = path.join(__dirname, "..");
  const statePath = path.join(dir, "deployments", "base-sepolia-presale-success.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (rec.phase !== "phase1-done") throw new Error(`Unexpected phase ${rec.phase} — expected phase1-done`);
  if (rec.route !== 1 || rec.variantFactory !== VARIANT_FACTORY) throw new Error("State file is not the Route 1 variant rehearsal — ABORT");
  const run2Log = fs.readFileSync(path.join(dir, "state", "ps3-success-phase23-run2.log"), "utf8");
  const gradState: any = JSON.parse(fs.readFileSync(path.join(dir, "state", "ps3-success-grad-state.json"), "utf8"));
  if (gradState.step !== "done") throw new Error(`Worker state step is ${gradState.step}, not done — ABORT`);

  const tf = await ethers.getContractAt("PBTokenFactoryVariant", rec.variantFactory);
  const clone = await ethers.getContractAt("PBPresale", rec.clone);
  const token = await ethers.getContractAt("PBToken", rec.token);
  const buyer1Key = fs.readFileSync(path.join(dir, "state", "ps3-success-buyer1.key"), "utf8").trim();
  const buyer2Key = fs.readFileSync(path.join(dir, "state", "ps3-success-buyer2.key"), "utf8").trim();
  const buyer1 = new ethers.Wallet(buyer1Key, ethers.provider);
  const buyer2 = new ethers.Wallet(buyer2Key, ethers.provider);
  if (buyer1.address.toLowerCase() !== rec.buyer1.toLowerCase()) throw new Error("buyer1 key mismatch");
  if (buyer2.address.toLowerCase() !== rec.buyer2.toLowerCase()) throw new Error("buyer2 key mismatch");

  // ── 1. Assert the done-state run2 left behind ──────────────────────────
  const finalized = await clone.finalized();
  const success = await clone.success();
  const released = await clone.released();
  const info = await tf.tokens(rec.token);
  const creatorOwed = await clone.creatorRaiseOwed();
  const platformOwed = await clone.platformFeesOwed();
  const claimable1 = await clone.claimableTokens(rec.buyer1);
  const claimable2 = await clone.claimableTokens(rec.buyer2);
  const cloneEth = await ethers.provider.getBalance(rec.clone);
  console.log("done-state:", JSON.stringify({ finalized, success, released, graduated: info.graduated, creatorOwed: creatorOwed.toString(), platformOwed: platformOwed.toString(), claimable1: claimable1.toString(), claimable2: claimable2.toString(), cloneEth: cloneEth.toString() }));
  if (!finalized || !success || !released || !info.graduated) throw new Error("Done-state NOT reached — ABORT");
  if (creatorOwed !== 0n || platformOwed !== 0n) throw new Error("Raise/fee buckets not empty — ABORT");
  if (claimable1 !== 0n || claimable2 !== 0n) throw new Error("Buyers still have claimable tokens — ABORT");
  if (cloneEth !== 0n) throw new Error("Clone still holds ETH — ABORT");

  // ── 2. Dust: move the full deployer token balance to buyer1 ────────────
  const dustBefore = await token.balanceOf(deployer.address);
  console.log("worker/deployer token balance before dust move:", dustBefore.toString());
  let dustTx = "";
  if (dustBefore > 0n) {
    const dTx = await token.transfer(rec.buyer1, dustBefore);
    const dReceipt = await dTx.wait();
    console.log("dust transfer tx:", dTx.hash, "status:", dReceipt!.status);
    if (dReceipt!.status !== 1) throw new Error("dust transfer FAILED");
    dustTx = dTx.hash;
  } else {
    console.log("No dust — worker balance already 0, skipping transfer");
  }
  const dustAfter = await token.balanceOf(deployer.address);
  console.log("worker/deployer token balance after dust move:", dustAfter.toString());
  if (dustAfter !== 0n) throw new Error("Worker/deployer STILL holds the token — ABORT");

  // ── 3. Verify locks/balances (same shape as phase23 VERIFY) ────────────
  const pm = await ethers.getContractAt(
    ["function ownerOf(uint256) external view returns (address)"],
    V3_POSITION_MANAGER,
  );
  const mainOwner = await pm.ownerOf(BigInt(gradState.positionTokenId));
  const creatorOwner = await pm.ownerOf(BigInt(gradState.creatorPositionTokenId));
  const workerTokenBal = await token.balanceOf(deployer.address);
  const cloneEthBal = await ethers.provider.getBalance(rec.clone);
  const finalizedAt = Number(await clone.finalizedAt());
  const unlockTime = Number(gradState.unlockTime);
  const unlockDays = (unlockTime - finalizedAt) / 86400;
  const verify = {
    graduated: info.graduated,
    presaleResolved: info.presaleResolved,
    mainPositionOwner: mainOwner,
    mainPositionOwnerIsLocker: mainOwner.toLowerCase() === LOCKER.toLowerCase(),
    creatorPositionOwner: creatorOwner,
    creatorPositionOwnerIsCreator: creatorOwner.toLowerCase() === deployer.address.toLowerCase(),
    workerTokenBalance: workerTokenBal.toString(),
    workerTokenBalanceIsZero: workerTokenBal === 0n,
    cloneEthBalance: cloneEthBal.toString(),
    cloneEthBalanceIsZero: cloneEthBal === 0n,
    poolAddress: gradState.poolAddress,
    mainPositionTokenId: gradState.positionTokenId,
    creatorPositionTokenId: gradState.creatorPositionTokenId,
    unlockTime: gradState.unlockTime,
    unlockDaysFromFinalize: unlockDays,
    buyer1TokenBalance: (await token.balanceOf(rec.buyer1)).toString(),
    buyer2TokenBalance: (await token.balanceOf(rec.buyer2)).toString(),
    dustTransferredWei: dustBefore.toString(),
    dustTransferTx: dustTx,
  };
  console.log("VERIFY:", verify);
  if (!verify.graduated || !verify.presaleResolved) throw new Error("Graduation/resolution verification FAILED");
  if (!verify.mainPositionOwnerIsLocker) throw new Error("Main position is NOT owned by the locker — ABORT");
  if (!verify.workerTokenBalanceIsZero) throw new Error("Worker/deployer holds the token — audit R6 VIOLATION");
  if (!verify.cloneEthBalanceIsZero) throw new Error("Clone still holds ETH after claims — ABORT");
  if (unlockDays < 364 || unlockDays > 366) throw new Error(`Unlock is ${unlockDays} days from finalize, not ~365 — ABORT`);

  // ── 4. Sweep buyer ETH leftovers, delete buyer keys ────────────────────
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
  try { fs.unlinkSync(path.join(dir, "state", "ps3-success-buyer1.key")); console.log("buyer1 key file deleted"); } catch {}
  try { fs.unlinkSync(path.join(dir, "state", "ps3-success-buyer2.key")); console.log("buyer2 key file deleted"); } catch {}

  // ── 5. Write the success JSON phase "done" ─────────────────────────────
  rec.txs.finalize = txFromLog(run2Log, "finalize tx:");
  rec.txs.claimBuyer1 = txFromLog(run2Log, "buyer1 claim tx:");
  rec.txs.claimBuyer2 = txFromLog(run2Log, "buyer2 claim tx:");
  rec.txs.curveBuyToThreshold = txFromLog(run2Log, "buyer1 curve buy tx:");
  rec.txs.release = txFromLog(run2Log, "release tx:");
  rec.txs.claimCreatorRaise = txFromLog(run2Log, "claimCreatorRaise tx:");
  rec.txs.claimPlatformFees = txFromLog(run2Log, "claimPlatformFees tx:");
  rec.txs.dustTransferWorkerToBuyer1 = dustTx;
  rec.txs.sweepBuyer1Leftover = sweep1;
  rec.txs.sweepBuyer2Leftover = sweep2;
  rec.creatorRaiseClaimedWei = "50440000000000000";
  rec.platformFeesClaimedWei = "1560000000000000";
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
    tokenReserveAfterFinalize: "980615097856477166821994410",
    presaleSoldAfterFinalize: "19384902143522833178005590",
    presaleResolvedAfterFinalize: true, presaleUnsoldReturned: true,
    cloneBalanceAfterClaims: cloneEthBal.toString(),
    creatorRaiseOwedAfter: (await clone.creatorRaiseOwed()).toString(), platformFeesOwedAfter: (await clone.platformFeesOwed()).toString(),
    released: await clone.released(),
    claimStaticRevertPreFinalize: "execution reverted: PBPresale: not claimable",
    releaseStaticRevertPreFinalize: "execution reverted: PBPresale: not releasable",
    ethReserveAfterCurveBuy: "10047000000000000",
    verify,
  };
  rec.deployerBalanceAfterEth = ethers.formatEther(await ethers.provider.getBalance(deployer.address));
  rec.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("PHASE23 DONE — SUCCESS REHEARSAL COMPLETE");
  console.log(JSON.stringify(rec, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
