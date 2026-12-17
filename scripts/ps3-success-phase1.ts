import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// ROUTE 1 — success rehearsal PHASE 1 (testnet only, chain 84532):
// create a fresh presale token on the VARIANT factory (now wired to the NEW
// variant-bound presale factory 0x18AC…), deploy its clone, prove the curve
// is CLOSED during the presale (on-chain revert tx), fund TWO ephemeral
// non-creator buyer wallets for the later window (raise 0.052 >= 0.05 soft cap).
// Writes deployments/base-sepolia-presale-success.json (state, no keys)
// and state/ps3-success-buyer1.key / ps3-success-buyer2.key (0600, never reported).
// Adapted from ps3-lifecycle-phase1.ts (Oct 30, PS0 failure path) — this is the
// SUCCESS path on the variant; the Oct 30 scripts are NOT reused.
//
// RESUME: if the new factory already has a registered presale (totalPresales > 0),
// the token+clone are recovered from chain and creation is skipped — the first
// run's create/deployPresale already succeeded before an ethers v6 wait() throw
// on the (deliberately reverting) curve-closed proof tx. The revert proof tx
// 0x9b805809e34c9f98446de9bc199c339bd7ca33135e86b5cfb669ef8de4433f11 (status 0,
// block 55976290) IS the proof; it is recorded, not re-sent.
// NOTE: ethers v6 tx.wait() THROWS on a status-0 receipt, so the revert proof
// uses provider.waitForTransaction, which returns the receipt without throwing.
const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PRODUCTION_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const NEW_PRESALE_FACTORY = "0x18ACaEac91f54EFe398759f5f30165c4FD3F349a";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const ZERO = "0x0000000000000000000000000000000000000000";
const KNOWN_CURVE_BUY_REVERT_TX = "0x9b805809e34c9f98446de9bc199c339bd7ca33135e86b5cfb669ef8de4433f11";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer`);
  }
  const tokenFactory = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT_FACTORY);
  const presaleFactory = await ethers.getContractAt("PBPresaleFactory", NEW_PRESALE_FACTORY);
  if ((await tokenFactory.presaleFactory()) !== NEW_PRESALE_FACTORY) {
    throw new Error("Variant factory pointer is not the NEW presale factory — run the re-point step first");
  }
  if ((await presaleFactory.tokenFactory()) !== VARIANT_FACTORY) {
    throw new Error("New presale factory is not bound to the variant — ABORT");
  }

  // Read-only proof that this run touches neither production nor the PS0 factory.
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION_FACTORY);
  const prodPointer = await prod.presaleFactory();
  console.log("production factory presaleFactory pointer:", prodPointer);
  if (prodPointer.toLowerCase() !== ZERO.toLowerCase()) throw new Error("Production pointer NOT zero — ABORT");

  // Budget check: funding (0.0638) + gas must fit the deployer balance.
  const balanceBefore = await ethers.provider.getBalance(deployer.address);
  const FUND_TOTAL = ethers.parseEther("0.0638");
  if (balanceBefore < FUND_TOTAL + ethers.parseEther("0.002")) {
    throw new Error(`Deployer balance ${ethers.formatEther(balanceBefore)} too low for funding 0.0638 + gas — STOP, report, no top-up without Rowdy's word.`);
  }
  console.log("Deployer balance:", ethers.formatEther(balanceBefore), "ETH — funding budget 0.0638 fits");

  const SUPPLY = 1_000_000_000n * 10n ** 18n;
  const VIRTUAL = ethers.parseEther("1.073");
  const allocation = 200_000_000n * 10n ** 18n; // 20% — within 1–30% cap
  const startPrice = (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
  const priceWeiPerToken = startPrice * 2n; // 2x curve start, inside 0.25x–6x band
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;

  let tokenAddress: string;
  let cloneAddress: string;
  let startTime: bigint;
  let endTime: bigint;
  let softCapWei: bigint;
  let curveBuyRevertTx: string;
  let createTxHash = "";
  let deployTxHash = "";
  let resumed = false;

  const existing = await presaleFactory.totalPresales();
  if (existing > 0n) {
    // RESUME: recover the already-registered presale from chain.
    if (existing !== 1n) throw new Error(`Unexpected totalPresales ${existing} — refusing to guess which presale is the rehearsal`);
    resumed = true;
    cloneAddress = await presaleFactory.allPresales(0);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    tokenAddress = await clone.token();
    startTime = await clone.startTime();
    endTime = await clone.endTime();
    softCapWei = await clone.softCapWei();
    const cloneHardCap = await clone.hardCapWei();
    const cloneFee = await clone.feeBps();
    const cloneHash = await clone.configHash();
    const info = await tokenFactory.tokens(tokenAddress);
    const committedHash = await tokenFactory.presaleConfigHashOf(tokenAddress);
    console.log("RESUME: existing clone", cloneAddress, "token", tokenAddress);
    console.log("RESUME: start", startTime.toString(), "end", endTime.toString(), "softCap", ethers.formatEther(softCapWei), "hardCap", ethers.formatEther(cloneHardCap), "feeBps", cloneFee.toString());
    if (info.presaleClone !== cloneAddress) throw new Error("Recovered token's presaleClone does not match the factory clone — ABORT");
    if (cloneHash !== committedHash) throw new Error("Recovered clone configHash does not match the variant's committed hash — ABORT");
    if (cloneFee !== 300n) throw new Error(`Recovered clone feeBps ${cloneFee} != 300 — ABORT`);
    if (cloneHardCap !== hardCapWei) throw new Error("Recovered clone hardCap does not match the design terms — ABORT");
    if (softCapWei !== ethers.parseEther("0.05")) throw new Error("Recovered clone softCap is not 0.05 — ABORT");
    if (await clone.finalized()) throw new Error("Recovered presale already finalized — wrong presale, ABORT");
    if ((await clone.totalRaised()) !== 0n) throw new Error("Recovered presale already has contributions — ABORT");
    // The curve-closed proof already mined (status 0 == reverted == proof). Record it, do not re-send.
    const proofReceipt = await ethers.provider.getTransactionReceipt(KNOWN_CURVE_BUY_REVERT_TX);
    if (!proofReceipt || proofReceipt.status !== 0) throw new Error("Known curve-buy revert tx is not a status-0 receipt — ABORT");
    curveBuyRevertTx = KNOWN_CURVE_BUY_REVERT_TX;
    console.log("RESUME: curve-closed proof already on-chain:", curveBuyRevertTx, "block", proofReceipt.blockNumber, "status", proofReceipt.status);
  } else {
    const latest = await ethers.provider.getBlock("latest");
    startTime = BigInt(latest!.timestamp) + 3750n; // >1h after creation, margin for mining
    endTime = startTime + 3600n; // minimum 1h duration
    softCapWei = ethers.parseEther("0.05"); // contract minimum soft cap
    const params = {
      token: ethers.ZeroAddress,
      creator: deployer.address,
      allocation,
      priceWeiPerToken,
      softCapWei,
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

    const createTx = await tokenFactory.createTokenWithPresale("Route1 Success", "R1S", "Route 1 Sepolia success-path rehearsal token", "", "", "", "", allocation, configHash, { value: launchFee });
    const createReceipt = await createTx.wait();
    createTxHash = createReceipt!.hash;
    const created = createReceipt!.logs.map((log) => { try { return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data }); } catch { return null; } }).find((e) => e?.name === "TokenCreated");
    tokenAddress = created!.args.tokenAddress as string;
    console.log("Success token:", tokenAddress, createTxHash);

    params.token = tokenAddress;
    const deployTx = await presaleFactory.deployPresale(params, 300n);
    const deployReceipt = await deployTx.wait();
    deployTxHash = deployReceipt!.hash;
    cloneAddress = await presaleFactory.presaleOf(tokenAddress);
    console.log("Success clone:", cloneAddress, deployTxHash, "gas:", deployReceipt!.gasUsed.toString());

    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    const info = await tokenFactory.tokens(tokenAddress);
    const checks: Record<string, unknown> = {
      factoryCloneMatches: info.presaleClone === cloneAddress,
      presaleFactoryLocked: await tokenFactory.presaleFactoryLocked(),
      presaleReserved: info.presaleReserved.toString(),
      tokenReserve: info.tokenReserve.toString(),
      cloneFeeBps: (await clone.feeBps()).toString(),
      cloneConfigHashMatches: (await clone.configHash()) === configHash,
      cloneHardCapWei: (await clone.hardCapWei()).toString(),
      cloneSoftCapWei: (await clone.softCapWei()).toString(),
    };
    console.log("Final presale state:", checks);
    if (
      !checks.factoryCloneMatches ||
      !checks.presaleFactoryLocked ||
      !checks.cloneConfigHashMatches ||
      checks.cloneFeeBps !== "300" ||
      checks.cloneHardCapWei !== hardCapWei.toString()
    ) {
      throw new Error("Presale registration state mismatch — see finalState");
    }

    // Curve-closed proof: a real on-chain buy tx must revert (status 0).
    // waitForTransaction returns the receipt WITHOUT throwing on status 0.
    const buyData = tokenFactory.interface.encodeFunctionData("buy", [tokenAddress, 0n]);
    const revertTx = await deployer.sendTransaction({ to: VARIANT_FACTORY, data: buyData, value: ethers.parseEther("0.0001"), gasLimit: 300000n });
    const revertReceipt = await ethers.provider.waitForTransaction(revertTx.hash);
    console.log("curve-buy-during-presale tx:", revertTx.hash, "status:", revertReceipt!.status);
    if (revertReceipt!.status !== 0) throw new Error("Curve buy during presale did NOT revert — aborting");
    curveBuyRevertTx = revertTx.hash;
  }

  // Two ephemeral non-creator buyers (testnet only).
  // buyer1 0.0372 ETH: contribute 0.026 + curve-buy 0.0102 + gas.
  // buyer2 0.0266 ETH: contribute 0.026 + gas.
  // Total raise 0.052 >= 0.05 soft cap. Creator (deployer) contributes NOTHING —
  // creator contributions do not count toward the soft cap (totalCountable).
  const buyer1 = ethers.Wallet.createRandom();
  const buyer2 = ethers.Wallet.createRandom();
  const fundTx1 = await deployer.sendTransaction({ to: buyer1.address, value: ethers.parseEther("0.0372") });
  await fundTx1.wait();
  console.log("Buyer1 wallet:", buyer1.address, "fund tx:", fundTx1.hash);
  const fundTx2 = await deployer.sendTransaction({ to: buyer2.address, value: ethers.parseEther("0.0266") });
  await fundTx2.wait();
  console.log("Buyer2 wallet:", buyer2.address, "fund tx:", fundTx2.hash);
  for (const [name, buyer] of [["buyer1", buyer1], ["buyer2", buyer2]] as const) {
    const keyPath = path.join(__dirname, "..", "state", `ps3-success-${name}.key`);
    fs.writeFileSync(keyPath, buyer.privateKey, { mode: 0o600 });
    try { fs.chmodSync(keyPath, 0o600); } catch {}
  }

  const clone = await ethers.getContractAt("PBPresale", cloneAddress);
  const info = await tokenFactory.tokens(tokenAddress);
  const record = {
    chainId: 84532, route: 1, resumed,
    variantFactory: VARIANT_FACTORY, presaleFactory: NEW_PRESALE_FACTORY,
    presaleImplementation: "0xc27472429295Da59011D7DE5C6bEB57FB120d53d",
    productionFactory: PRODUCTION_FACTORY,
    deployer: deployer.address,
    productionFactoryPresalePointer: prodPointer,
    token: tokenAddress, clone: cloneAddress, allocation: allocation.toString(),
    priceWeiPerToken: priceWeiPerToken.toString(), startPrice: startPrice.toString(),
    hardCapWei: hardCapWei.toString(), softCapWei: softCapWei.toString(),
    startTime: startTime.toString(), endTime: endTime.toString(),
    startTimeISO: new Date(Number(startTime) * 1000).toISOString(),
    endTimeISO: new Date(Number(endTime) * 1000).toISOString(),
    buyer1: buyer1.address, buyer1FundWei: ethers.parseEther("0.0372").toString(),
    buyer1PlannedContributionWei: ethers.parseEther("0.026").toString(),
    buyer1PlannedCurveBuyWei: ethers.parseEther("0.0102").toString(),
    buyer2: buyer2.address, buyer2FundWei: ethers.parseEther("0.0266").toString(),
    buyer2PlannedContributionWei: ethers.parseEther("0.026").toString(),
    txs: { createTokenWithPresale: createTxHash, deployPresale: deployTxHash, curveBuyRevert: curveBuyRevertTx, fundBuyer1: fundTx1.hash, fundBuyer2: fundTx2.hash },
    finalState: {
      factoryCloneMatches: info.presaleClone === cloneAddress,
      presaleFactoryLocked: await tokenFactory.presaleFactoryLocked(),
      presaleReserved: info.presaleReserved.toString(),
      tokenReserve: info.tokenReserve.toString(),
      cloneFeeBps: (await clone.feeBps()).toString(),
      cloneConfigHashMatches: (await clone.configHash()) === (await tokenFactory.presaleConfigHashOf(tokenAddress)),
      cloneHardCapWei: (await clone.hardCapWei()).toString(),
      cloneSoftCapWei: (await clone.softCapWei()).toString(),
    },
    deployerBalanceAfterEth: ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
    phase: "phase1-done",
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-presale-success.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
