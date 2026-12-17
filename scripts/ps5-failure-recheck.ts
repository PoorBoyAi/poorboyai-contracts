import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// INSIDE AUDIT step 5 — failure-path re-check on the SAME Route 1 wiring
// as Phase 23 (variant factory 0x871F... + presale factory 0x18AC...).
// Testnet only, chain 84532. One small presale below soft cap -> finalize
// fails -> refunds drain the clone to zero. Time-locked by contract:
// start >= creation+1h, duration >=1h, so this script sleeps in-process
// (~2h05m total). Writes deployments/base-sepolia-presale-failure-recheck.json.
// Ephemeral buyer key at state/ps5-buyer.key (0600) is deleted at the end.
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

const VARIANT = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PROD = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const PSFACTORY = "0x18ACaEac91f54EFe398759f5f30165c4FD3F349a";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const tokenFactory = await ethers.getContractAt("PBTokenFactory", VARIANT);
  const presaleFactory = await ethers.getContractAt("PBPresaleFactory", PSFACTORY);
  const prod = await ethers.getContractAt("PBTokenFactory", PROD);

  // Guards: same wiring as Phase 23, production untouched.
  if ((await tokenFactory.presaleFactory()) !== PSFACTORY) throw new Error("variant pointer mismatch");
  if ((await prod.presaleFactory()) !== ethers.ZeroAddress) throw new Error("PRODUCTION POINTER NONZERO — abort");
  console.log("variant presaleFactory:", await tokenFactory.presaleFactory(), "locked:", await tokenFactory.presaleFactoryLocked());
  console.log("production presaleFactory:", await prod.presaleFactory(), "(zero, untouched)");
  console.log("deployer:", deployer.address, "balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)));

  const SUPPLY = 1_000_000_000n * 10n ** 18n;
  const VIRTUAL = ethers.parseEther("1.073");
  const allocation = 200_000_000n * 10n ** 18n;
  const startPrice = (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
  const priceWeiPerToken = startPrice * 2n;
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
  const latest = await ethers.provider.getBlock("latest");
  const startTime = BigInt(latest!.timestamp) + 3750n;
  const endTime = startTime + 3600n;
  const params: any = {
    token: ethers.ZeroAddress,
    creator: deployer.address,
    allocation,
    priceWeiPerToken,
    softCapWei: ethers.parseEther("0.05"),
    minContributionWei: ethers.parseEther("0.001"),
    maxContributionWei: hardCapWei,
    whitelistRoot: ethers.ZeroHash,
    startTime,
    endTime,
  };
  const configHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
      [params.creator, params.allocation, params.priceWeiPerToken, params.softCapWei, params.minContributionWei, params.maxContributionWei, params.whitelistRoot, params.startTime, params.endTime, 300n],
    ),
  );
  const launchFee = await tokenFactory.launchFeeWei();
  console.log("launchFeeWei:", launchFee.toString(), "start:", startTime.toString(), "end:", endTime.toString(), "hardCap:", ethers.formatEther(hardCapWei));

  const createTx = await tokenFactory.createTokenWithPresale("PS5 Failure Recheck", "PS5F", "Inside-audit step 5 failure-path re-check token", "", "", "", "", allocation, configHash, { value: launchFee });
  const createReceipt = await createTx.wait();
  const created = createReceipt!.logs.map((log) => { try { return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data }); } catch { return null; } }).find((e) => e?.name === "TokenCreated");
  const tokenAddress = created!.args.tokenAddress as string;
  console.log("Failure token:", tokenAddress, createReceipt!.hash);

  params.token = tokenAddress;
  const deployTx = await presaleFactory.deployPresale(params, 300n);
  const deployReceipt = await deployTx.wait();
  const cloneAddress = await presaleFactory.presaleOf(tokenAddress);
  console.log("Failure clone:", cloneAddress, deployReceipt!.hash);

  const infoBefore = await tokenFactory.tokens(tokenAddress);
  console.log("presaleResolved before finalize:", infoBefore.presaleResolved, "tokenReserve:", infoBefore.tokenReserve.toString());

  // Curve-closed proof: a real on-chain buy tx must revert (status 0).
  const buyData = tokenFactory.interface.encodeFunctionData("buy", [tokenAddress, 0n]);
  const revertTx = await deployer.sendTransaction({ to: VARIANT, data: buyData, value: ethers.parseEther("0.0001"), gasLimit: 300000n });
  const revertReceipt = await revertTx.wait();
  console.log("curve-buy-during-presale tx:", revertTx.hash, "status:", revertReceipt!.status);
  if (revertReceipt!.status !== 0) throw new Error("Curve buy during presale did NOT revert — aborting");

  // Ephemeral non-creator buyer: funded 0.002 ETH, contributes 0.0015 ETH
  // in the window (< 0.05 soft cap => honest failure leg).
  const buyer = ethers.Wallet.createRandom();
  const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.002") });
  await fundTx.wait();
  console.log("Buyer wallet:", buyer.address, "fund tx:", fundTx.hash);
  const keyPath = path.join(__dirname, "..", "state", "ps5-buyer.key");
  fs.writeFileSync(keyPath, buyer.privateKey, { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch {}

  const record: any = {
    chainId: 84532, step: 5, route: 1,
    variantFactory: VARIANT, presaleFactory: PSFACTORY, productionFactory: PROD,
    deployer: deployer.address,
    productionFactoryPresalePointer: ethers.ZeroAddress,
    token: tokenAddress, clone: cloneAddress,
    allocation: allocation.toString(), priceWeiPerToken: priceWeiPerToken.toString(),
    startPrice: startPrice.toString(), hardCapWei: hardCapWei.toString(),
    softCapWei: params.softCapWei.toString(),
    startTime: startTime.toString(), endTime: endTime.toString(),
    startTimeISO: new Date(Number(startTime) * 1000).toISOString(),
    endTimeISO: new Date(Number(endTime) * 1000).toISOString(),
    buyer: buyer.address, plannedContributionWei: ethers.parseEther("0.0015").toString(),
    txs: { createTokenWithPresale: createReceipt!.hash, deployPresale: deployReceipt!.hash, curveBuyRevert: revertTx.hash, fundBuyer: fundTx.hash },
    phase: "phase1-done",
  };
  const statePath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-failure-recheck.json");
  fs.writeFileSync(statePath, JSON.stringify(record, null, 2));
  console.log("PS5 PHASE1 DONE — sleeping until window");

  // Phase 2: contribute, wait, finalize, refund, prove curve-open.
  const clone = await ethers.getContractAt("PBPresale", cloneAddress);
  const buyerWallet = new ethers.Wallet(buyer.privateKey, ethers.provider);
  const buyerClone = clone.connect(buyerWallet) as any;

  await waitUntil(Number(startTime) + 20, "contribute");
  const contrib = ethers.parseEther("0.0015");
  const cTx = await buyerClone.contribute([], { value: contrib });
  const cReceipt = await cTx.wait();
  console.log("contribute tx:", cTx.hash, "status:", cReceipt!.status);
  console.log("totalRaised:", (await clone.totalRaised()).toString(), "totalCountable:", (await clone.totalCountable()).toString(), "entitlement:", (await clone.entitlements(buyer.address)).toString(), "contributorCount:", (await clone.contributorCount()).toString());

  await waitUntil(Number(endTime) + 20, "finalize");
  const fTx = await (clone as any).finalize();
  const fReceipt = await fTx.wait();
  console.log("finalize tx:", fTx.hash, "status:", fReceipt!.status);
  console.log("finalized:", await clone.finalized(), "success:", await clone.success(), "finalizedAt:", (await clone.finalizedAt()).toString());
  const infoAfter = await tokenFactory.tokens(tokenAddress);
  console.log("after finalize: presaleResolved", infoAfter.presaleResolved, "tokenReserve", infoAfter.tokenReserve.toString(), "presaleReserved/sold", infoAfter.presaleReserved.toString(), infoAfter.presaleSold.toString(), "unsoldReturned", infoAfter.presaleUnsoldReturned);
  console.log("clone balance:", (await ethers.provider.getBalance(cloneAddress)).toString(), "creator owed:", (await clone.creatorRaiseOwed()).toString(), "platform owed:", (await clone.platformFeesOwed()).toString(), "released:", await clone.released());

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
  const cloneBalAfter = await ethers.provider.getBalance(cloneAddress);
  console.log("clone balance after refund:", cloneBalAfter.toString(), "refunded flag:", await clone.refunded(buyer.address));
  if (cloneBalAfter !== 0n) throw new Error("CLONE NOT DRAINED — balance nonzero after refund");

  const buyTx = await tokenFactory.buy(tokenAddress, 0n, { value: ethers.parseEther("0.0001") });
  const buyReceipt = await buyTx.wait();
  console.log("curve buy after finalize tx:", buyTx.hash, "status:", buyReceipt!.status);
  const infoFinal = await tokenFactory.tokens(tokenAddress);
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

  record.txs.contribute = cTx.hash;
  record.txs.finalize = fTx.hash;
  record.txs.refund = rTx.hash;
  record.txs.curveBuyAfterFinalize = buyTx.hash;
  record.txs.sweepBuyerLeftover = sweepTx;
  record.finalState = {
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
  record.phase = "done";
  fs.writeFileSync(statePath, JSON.stringify(record, null, 2));
  console.log("PS5 FAILURE RECHECK DONE");
  console.log(JSON.stringify(record, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
