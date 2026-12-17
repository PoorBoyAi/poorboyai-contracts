import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PS6 — LaunchPad F8/F9/F16 fixes rehearsal, PHASE 1 (testnet only, chain 84532).
 *
 * Deploys a FRESH factory pair with the FIXED code (new PBTokenFactoryVariant
 * + new PBPresale implementation + new PBPresaleFactory), reassigns the F16
 * roles to three separate keys, proves the F9 committed-fee path live on the
 * failure token, and creates + deploys the success and failure presale tokens.
 *
 * F16 roles (keys in contracts/.env, Digi-held, background-only):
 *   owner     0x7cCc8AAF59e6fF22d6657A8563EC8FffB17Ba0c7  (LP_OWNER_PRIVATE_KEY)
 *   graduator 0xFE0312da11379e8e310a46303013a7E493845e64  (LP_GRADUATOR_PRIVATE_KEY)
 *   recipient 0x5f4c52E1502166674C421b3220C80F4fCd0979D7  (LP_RECIPIENT_PRIVATE_KEY)
 * Master 0xEFa0...4139 is NEVER owner and NEVER used/touched. Deployer
 * 0xAD7A...90F1 deploys, wires, funds, then hands ownership to the owner key.
 *
 * F9 live proof (on the FAILURE token, so no extra probe token is needed):
 * create commits fee 300 -> owner sets factory fee 900 -> deployPresale(..., 900n)
 * MUST revert "PBPresaleFactory: config hash mismatch" (proven via staticCall)
 * -> deployPresale(..., 300n) succeeds, clone feeBps == 300 -> owner restores 300.
 *
 * BUDGET: deployer must hold >= 0.0505 ETH. Success buyers 2 x 0.0251 = 0.0502
 * (soft cap 0.05, contract minimum). The FAILURE buyer (0.001) is NOT funded
 * here: deployer balance cannot cover both raises + gas (0.051 minimum vs
 * ~0.0507 on hand). Phase 2 funds the failure buyer IF the balance allows —
 * a faucet drip to the deployer (~0.005 Sepolia ETH, Alchemy 0.1 ETH/24h, no
 * account, captcha in browser) closes the gap; without it phase 2 runs the
 * success leg only and reports the failure leg blocked-on-faucet. The refund
 * leg itself is unchanged code already proven live in the inside audit step 5.
 *
 * Windows: startTime = latest + 3750s, endTime = start + 3600s (contract
 * minimums: MIN_START_DELAY 1h, MIN_DURATION 1h). Phase 2 runs after the
 * window opens; phase 3 after it ends. State: deployments/base-sepolia-fixes-rehearsal.json
 * + state/ps6-*.key (0600, never reported).
 */
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const PRODUCTION_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const PHASE23_VARIANT = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const ZERO = "0x0000000000000000000000000000000000000000";
const OWNER_ADDR = "0x7cCc8AAF59e6fF22d6657A8563EC8FffB17Ba0c7";
const GRADUATOR_ADDR = "0xFE0312da11379e8e310a46303013a7E493845e64";
const RECIPIENT_ADDR = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";

function configHashFor(p: any, feeBps: bigint): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
      [p.creator, p.allocation, p.priceWeiPerToken, p.softCapWei, p.minContributionWei, p.maxContributionWei, p.whitelistRoot, p.startTime, p.endTime, feeBps],
    ),
  );
}

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer`);
  }
  const ownerKey = process.env.LP_OWNER_PRIVATE_KEY;
  const graduatorKey = process.env.LP_GRADUATOR_PRIVATE_KEY;
  const recipientKey = process.env.LP_RECIPIENT_PRIVATE_KEY;
  if (!ownerKey || !graduatorKey || !recipientKey) throw new Error("LP_*_PRIVATE_KEY missing from .env — ABORT");
  const owner = new ethers.Wallet(ownerKey, ethers.provider);
  const graduator = new ethers.Wallet(graduatorKey, ethers.provider);
  const recipient = new ethers.Wallet(recipientKey, ethers.provider);
  if (owner.address.toLowerCase() !== OWNER_ADDR.toLowerCase()) throw new Error("Owner key does not match 0x7cCc...Ba0c7 — ABORT");
  if (graduator.address.toLowerCase() !== GRADUATOR_ADDR.toLowerCase()) throw new Error("Graduator key mismatch — ABORT");
  if (recipient.address.toLowerCase() !== RECIPIENT_ADDR.toLowerCase()) throw new Error("Recipient key mismatch — ABORT");

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address, "balance:", ethers.formatEther(balance), "ETH");
  if (balance < ethers.parseEther("0.0505")) {
    throw new Error(`Deployer balance ${ethers.formatEther(balance)} < 0.0505 — STOP, report, faucet drip needed. No top-up without Rowdy's word.`);
  }

  // Read-only proof this run touches neither production nor the Phase 23 pair.
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION_FACTORY);
  const prodPointer = await prod.presaleFactory();
  console.log("production presaleFactory pointer:", prodPointer);
  if (prodPointer.toLowerCase() !== ZERO.toLowerCase()) throw new Error("Production pointer NOT zero — ABORT");
  const p23 = await ethers.getContractAt("PBTokenFactoryVariant", PHASE23_VARIANT);
  console.log("Phase 23 variant presaleFactory (untouched):", await p23.presaleFactory());

  const record: Record<string, unknown> = {
    chainId: 84532, route: "ps6-fixes", phase: "phase1-done",
    deployer: deployer.address,
    roles: { owner: OWNER_ADDR, graduator: GRADUATOR_ADDR, recipient: RECIPIENT_ADDR },
    txs: {} as Record<string, string>,
  };
  const txs = record.txs as Record<string, string>;

  // ── Deploy the fresh pair (fixed code) ────────────────────────────────
  const variantFactory = await ethers.deployContract("PBTokenFactoryVariant");
  await variantFactory.waitForDeployment();
  txs.variantFactoryDeploy = variantFactory.deploymentTransaction()!.hash;
  record.variantFactory = await variantFactory.getAddress();
  console.log("Variant factory:", record.variantFactory, txs.variantFactoryDeploy);

  const impl = await ethers.deployContract("PBPresale");
  await impl.waitForDeployment();
  txs.presaleImplementationDeploy = impl.deploymentTransaction()!.hash;
  record.presaleImplementation = await impl.getAddress();
  console.log("PBPresale implementation:", record.presaleImplementation, txs.presaleImplementationDeploy);
  if ((await impl.initialized()) !== true) throw new Error("PBPresale implementation is not born initialized");

  const presaleFactory = await ethers.deployContract("PBPresaleFactory", [record.presaleImplementation, record.variantFactory]);
  await presaleFactory.waitForDeployment();
  txs.presaleFactoryDeploy = presaleFactory.deploymentTransaction()!.hash;
  record.presaleFactory = await presaleFactory.getAddress();
  console.log("PBPresaleFactory:", record.presaleFactory, txs.presaleFactoryDeploy);

  for (const [name, addr] of [["variantFactory", record.variantFactory], ["presaleImplementation", record.presaleImplementation], ["presaleFactory", record.presaleFactory]] as const) {
    const code = await ethers.provider.getCode(addr as string);
    if (code === "0x") throw new Error(`${name} has no code on-chain`);
    console.log(`${name} code bytes:`, (code.length - 2) / 2);
  }
  // Fixed-code proof: the deployed implementation bytecode must equal a fresh local compile.
  const artifact = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", "PBPresale.sol", "PBPresale.json"), "utf8"));
  const localBytecode = artifact.deployedBytecode as string;
  const onChainCode = await ethers.provider.getCode(record.presaleImplementation as string);
  record.implementationBytecodeMatchesLocalCompile = onChainCode.toLowerCase() === localBytecode.toLowerCase();
  console.log("implementation bytecode == local compile:", record.implementationBytecodeMatchesLocalCompile);
  if (!record.implementationBytecodeMatchesLocalCompile) throw new Error("Deployed PBPresale bytecode does NOT match the local fixed compile — ABORT");

  // ── Wire the pointer, then F16 role reassignment ──────────────────────
  txs.setPresaleFactory = (await (await variantFactory.setPresaleFactory(record.presaleFactory as string)).wait())!.hash;
  if ((await variantFactory.presaleFactory()) !== record.presaleFactory) throw new Error("presaleFactory pointer not set");
  console.log("pointer wired:", txs.setPresaleFactory);

  txs.setGraduator = (await (await variantFactory.setGraduator(GRADUATOR_ADDR)).wait())!.hash;
  txs.setGraduationRecipient = (await (await variantFactory.setGraduationRecipient(RECIPIENT_ADDR)).wait())!.hash;
  console.log("graduator + recipient set:", txs.setGraduator, txs.setGraduationRecipient);

  // Fund the role keys (gas is ~0.006 gwei; these cover dozens of txs each).
  txs.fundOwner = (await (await deployer.sendTransaction({ to: OWNER_ADDR, value: ethers.parseEther("0.00005") })).wait())!.hash;
  txs.fundGraduator = (await (await deployer.sendTransaction({ to: GRADUATOR_ADDR, value: ethers.parseEther("0.00005") })).wait())!.hash;
  txs.fundRecipient = (await (await deployer.sendTransaction({ to: RECIPIENT_ADDR, value: ethers.parseEther("0.00002") })).wait())!.hash;
  console.log("role keys funded (owner/graduator 0.00005, recipient 0.00002)");

  txs.transferVariantOwnership = (await (await variantFactory.transferOwnership(OWNER_ADDR)).wait())!.hash;
  txs.transferPresaleFactoryOwnership = (await (await presaleFactory.transferOwnership(OWNER_ADDR)).wait())!.hash;
  const roleChecks = {
    variantOwnerIsOwnerKey: (await variantFactory.owner()) === OWNER_ADDR,
    presaleFactoryOwnerIsOwnerKey: (await presaleFactory.owner()) === OWNER_ADDR,
    graduatorIsGraduatorKey: (await variantFactory.graduator()) === GRADUATOR_ADDR,
    recipientIsRecipientKey: (await variantFactory.graduationRecipient()) === RECIPIENT_ADDR,
    ownerNotMaster: OWNER_ADDR.toLowerCase() !== "0xefa099590c45874e844dec6fc862c7141ecf4139",
    ownerNotDeployer: OWNER_ADDR.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase(),
    threeKeysDistinct: new Set([OWNER_ADDR.toLowerCase(), GRADUATOR_ADDR.toLowerCase(), RECIPIENT_ADDR.toLowerCase()]).size === 3,
  };
  record.roleChecks = roleChecks;
  console.log("F16 role checks:", roleChecks);
  if (Object.values(roleChecks).some((v) => v !== true)) throw new Error("F16 role check FAILED — see roleChecks");

  // ── Shared presale terms ──────────────────────────────────────────────
  const SUPPLY = 1_000_000_000n * 10n ** 18n;
  const VIRTUAL = ethers.parseEther("1.073");
  const allocation = 200_000_000n * 10n ** 18n; // 20%
  const startPrice = (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
  const priceWeiPerToken = startPrice * 2n;
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
  const latest = await ethers.provider.getBlock("latest");
  const startTime = BigInt(latest!.timestamp) + 3750n;
  const endTime = startTime + 3600n;
  record.window = { startTime: startTime.toString(), endTime: endTime.toString(), startISO: new Date(Number(startTime) * 1000).toISOString(), endISO: new Date(Number(endTime) * 1000).toISOString() };
  console.log("window start:", record.window.startISO, "end:", record.window.endISO);

  const mkParams = (token: string) => ({
    token,
    creator: deployer.address,
    allocation,
    priceWeiPerToken,
    softCapWei: ethers.parseEther("0.05"),
    minContributionWei: ethers.parseEther("0.001"),
    maxContributionWei: hardCapWei,
    whitelistRoot: ethers.ZeroHash,
    startTime,
    endTime,
  });

  async function createAndDeploy(name: string, symbol: string, desc: string): Promise<{ token: string; clone: string; createTx: string; deployTx: string }> {
    const params0 = mkParams(ZERO);
    const hash = configHashFor(params0, 300n);
    const createTx = await variantFactory.createTokenWithPresale(name, symbol, desc, "", "", "", "", allocation, hash);
    const createReceipt = await createTx.wait();
    const created = createReceipt!.logs
      .map((log) => { try { return variantFactory.interface.parseLog({ topics: log.topics, data: log.data }); } catch { return null; } })
      .find((e) => e?.name === "TokenCreated");
    if (!created) throw new Error(`${name}: TokenCreated event not found`);
    const token = created.args.tokenAddress as string;
    const params = mkParams(token);
    const deployTx = await presaleFactory.deployPresale(params, 300n);
    const deployReceipt = await deployTx.wait();
    const clone = await presaleFactory.presaleOf(token);
    const cloneC = await ethers.getContractAt("PBPresale", clone);
    if ((await cloneC.feeBps()) !== 300n) throw new Error(`${name}: clone feeBps != 300`);
    if ((await cloneC.configHash()) !== hash) throw new Error(`${name}: clone configHash mismatch`);
    console.log(`${name} token:`, token, "clone:", clone);
    return { token, clone, createTx: createReceipt!.hash, deployTx: deployReceipt!.hash };
  }

  // ── F9 LIVE PROOF on the FAILURE token ────────────────────────────────
  const failParams0 = mkParams(ZERO);
  const failHash = configHashFor(failParams0, 300n);
  const failCreateTx = await variantFactory.createTokenWithPresale("PS6 Failure", "PS6F", "PS6 fixes rehearsal — failure path", "", "", "", "", allocation, failHash);
  const failCreateReceipt = await failCreateTx.wait();
  const failCreated = failCreateReceipt!.logs
    .map((log) => { try { return variantFactory.interface.parseLog({ topics: log.topics, data: log.data }); } catch { return null; } })
    .find((e) => e?.name === "TokenCreated");
  if (!failCreated) throw new Error("Failure token: TokenCreated event not found");
  const failToken = failCreated.args.tokenAddress as string;
  record.failureToken = failToken;
  txs.createFailureToken = failCreateReceipt!.hash;
  console.log("Failure token:", failToken, txs.createFailureToken);

  // Owner (NOT deployer) changes the live fee to 900.
  txs.setFee900 = (await (await presaleFactory.connect(owner).setPresaleFeeBps(900n)).wait())!.hash;
  console.log("owner set fee 900:", txs.setFee900, "live fee now:", (await presaleFactory.presaleFeeBps()).toString());
  const failParams = mkParams(failToken);
  let wrongFeeReverted = false;
  let wrongFeeReason = "";
  try {
    await presaleFactory.deployPresale.staticCall(failParams, 900n);
  } catch (e: any) {
    wrongFeeReason = String(e?.reason ?? e?.message ?? e);
    wrongFeeReverted = wrongFeeReason.includes("PBPresaleFactory: config hash mismatch");
  }
  record.f9LiveProof = { wrongFeeReverted, wrongFeeReason, presaleOfAfterWrongFee: await presaleFactory.presaleOf(failToken) };
  console.log("F9 live proof (wrong fee 900 reverts):", record.f9LiveProof);
  if (!wrongFeeReverted) throw new Error("F9 LIVE PROOF FAILED — deploy with 900 did not revert with the hash-mismatch error");
  if ((await presaleFactory.presaleOf(failToken)) !== ZERO) throw new Error("F9: presaleOf not zero after reverted deploy");

  const failDeployTx = await presaleFactory.deployPresale(failParams, 300n);
  const failDeployReceipt = await failDeployTx.wait();
  txs.deployFailureClone = failDeployReceipt!.hash;
  const failClone = await presaleFactory.presaleOf(failToken);
  record.failureClone = failClone;
  const failCloneC = await ethers.getContractAt("PBPresale", failClone);
  const f9CloneChecks = {
    cloneFeeBps300: (await failCloneC.feeBps()) === 300n,
    cloneConfigHashMatches: (await failCloneC.configHash()) === failHash,
    factoryLocked: await variantFactory.presaleFactoryLocked(),
  };
  record.f9CloneChecks = f9CloneChecks;
  console.log("Failure clone:", failClone, txs.deployFailureClone, f9CloneChecks);
  if (Object.values(f9CloneChecks).some((v) => v !== true)) throw new Error("F9 clone checks FAILED");

  txs.setFee300 = (await (await presaleFactory.connect(owner).setPresaleFeeBps(300n)).wait())!.hash;
  console.log("owner restored fee 300:", txs.setFee300, "live fee now:", (await presaleFactory.presaleFeeBps()).toString());

  // ── SUCCESS token (clean, fee 300 throughout) ─────────────────────────
  const ok = await createAndDeploy("PS6 Success", "PS6S", "PS6 fixes rehearsal — success path");
  record.successToken = ok.token;
  record.successClone = ok.clone;
  txs.createSuccessToken = ok.createTx;
  txs.deploySuccessClone = ok.deployTx;

  // ── Fund SUCCESS buyers (2 x 0.0251 = 0.0502 >= 0.05 soft cap) ───────
  const stateDir = path.join(__dirname, "..", "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const buyer1 = ethers.Wallet.createRandom();
  const buyer2 = ethers.Wallet.createRandom();
  const buyerF = ethers.Wallet.createRandom();
  fs.writeFileSync(path.join(stateDir, "ps6-success-buyer1.key"), buyer1.privateKey, { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, "ps6-success-buyer2.key"), buyer2.privateKey, { mode: 0o600 });
  fs.writeFileSync(path.join(stateDir, "ps6-failure-buyer.key"), buyerF.privateKey, { mode: 0o600 });
  txs.fundBuyer1 = (await (await deployer.sendTransaction({ to: buyer1.address, value: ethers.parseEther("0.0251") })).wait())!.hash;
  txs.fundBuyer2 = (await (await deployer.sendTransaction({ to: buyer2.address, value: ethers.parseEther("0.0251") })).wait())!.hash;
  record.buyers = { successBuyer1: buyer1.address, successBuyer2: buyer2.address, failureBuyer: buyerF.address, failureBuyerFunded: false, failureBuyerFundingNote: "NOT funded in phase 1 — deployer balance cannot cover both raises; phase 2 funds 0.001 IF a faucet drip lands, else the failure leg is reported blocked-on-faucet." };
  console.log("buyers funded: S1", buyer1.address, "S2", buyer2.address, "F (unfunded, faucet gap)", buyerF.address);
  console.log("deployer balance after phase 1:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH");

  record.phase = "phase1-done";
  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, "base-sepolia-fixes-rehearsal.json"), JSON.stringify(record, null, 2));
  console.log("\nWrote deployments/base-sepolia-fixes-rehearsal.json");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
