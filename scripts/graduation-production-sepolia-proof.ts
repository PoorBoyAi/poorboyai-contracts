/**
 * Sepolia proof driver for the NEW production graduation runner.
 *
 * This script is a test harness, not the runner. It:
 *   1. creates one fresh coin on the existing Sepolia variant factory;
 *   2. buys enough on the curve for graduationReady;
 *   3. writes a per-coin registry entry (365 days) for that fresh coin;
 *   4. invokes graduation-production-runner.ts as a child process with
 *      GRADUATION_EXECUTE=1;
 *   5. independently verifies factory/pool/position/locker/report state;
 *   6. invokes the runner a second time and proves the completed state is
 *      skipped with no signer-nonce change.
 *
 * It refuses every network except base-sepolia and every factory except the
 * known rehearsal variant. It does not touch the older graduation worker.
 */
import { ethers, network } from "hardhat";
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const LOCKER = "0x93671ACcDe20934725d007e9179D13b6652d93CD";
const POSITION_MANAGER = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2";
const DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const LOCK_DAYS = 365;

const FACTORY_ABI = [
  "event TokenCreated(address indexed tokenAddress,address indexed creator,string name,string symbol,uint256 timestamp)",
  "function totalTokens() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
  "function createToken(string name,string symbol,string description,string imageURI,string websiteUrl,string twitterUrl,string telegramUrl) payable returns (address token)",
  "function launchFeeWei() view returns (uint256)",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "function getBuyQuote(address tokenAddress,uint256 ethIn) view returns (uint256 tokensOut,uint256 fee)",
  "function buy(address tokenAddress,uint256 minTokensOut) payable returns (uint256 tokensOut)",
] as const;

const LOCKER_ABI = [
  "function locks(uint256) view returns (address positionManager,address depositor,uint256 unlockTime)",
] as const;

const PM_ABI = ["function ownerOf(uint256 tokenId) view returns (address)"] as const;

function saveJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`PROOF ASSERT FAILED: ${message}`);
}

function runRunner(token: string, registryPath: string, statePath: string, reportPath: string): string {
  const result = spawnSync(
    "npx",
    ["hardhat", "run", "scripts/graduation-production-runner.ts", "--network", "base-sepolia"],
    {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TOKEN_ADDRESS: token,
        GRADUATION_PROFILE: "base-sepolia-rehearsal",
        GRADUATION_EXECUTE: "1",
        GRADUATION_MODE: process.env.GRADUATION_MODE || "graduator",
        GRADUATION_COIN_CONFIG: registryPath,
        GRADUATION_STATE_FILE: statePath,
        GRADUATION_REPORT_FILE: reportPath,
      },
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
    },
  );
  const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.status !== 0) {
    throw new Error(`Production runner child process failed (${result.status}):\n${combined}`);
  }
  return combined;
}

async function main(): Promise<void> {
  if (network.name !== "base-sepolia") throw new Error(`Proof refuses network ${network.name}`);
  const [deployer] = await ethers.getSigners();
  assert(deployer.address === DEPLOYER, `deployer ${deployer.address} != ${DEPLOYER}`);
  const startBalance = await ethers.provider.getBalance(deployer.address);

  const factory = new ethers.Contract(VARIANT_FACTORY, FACTORY_ABI, deployer);
  const fee = BigInt(await factory.launchFeeWei());
  const threshold = BigInt(await factory.GRADUATION_THRESHOLD());
  const suffix = Date.now().toString().slice(-6);
  const name = "Graduation Production Runner Proof";
  let symbol = `GPR${suffix}`;
  let token = "";
  let createTxHash = "";

  if (process.env.PROOF_REUSE_TOKEN) {
    // Recovery path for a coin whose create transaction already landed but
    // whose harness run stopped before the buy. The caller must supply the
    // exact create transaction so the proof record remains tx-verifiable.
    token = ethers.getAddress(process.env.PROOF_REUSE_TOKEN);
    createTxHash = process.env.PROOF_CREATE_TX ?? "";
    assert(createTxHash.startsWith("0x"), "PROOF_REUSE_TOKEN requires PROOF_CREATE_TX");
    const receipt = await ethers.provider.getTransactionReceipt(createTxHash);
    assert(receipt?.status === 1, "reused token create receipt is not successful");
    const tokenContract = new ethers.Contract(token, ["function symbol() view returns (string)"], ethers.provider);
    symbol = String(await tokenContract.symbol());
    const info = await factory.tokens(token);
    assert(String(info.tokenAddress) === token, "reused token is not registered in the variant factory");
    assert(String(info.creator) === deployer.address, "reused token creator is not the rehearsal deployer");
    console.log(`[proof] reusing created coin ${symbol} ${token} createTx ${createTxHash}`);
  } else {
    console.log(`[proof] creating fresh variant-factory coin ${symbol}`);
    const createTx = await factory.createToken(
      name,
      symbol,
      "Fresh Sepolia coin used only to prove the production graduation runner.",
      "ipfs://graduation-production-runner-proof",
      "",
      "",
      "",
      { value: fee },
    );
    createTxHash = createTx.hash;
    const createReceipt = await createTx.wait();
    assert(createReceipt?.status === 1, "createToken receipt failed");
    for (const log of createReceipt.logs) {
      try {
        const parsed = factory.interface.parseLog(log);
        if (parsed?.name === "TokenCreated") token = String(parsed.args.tokenAddress ?? parsed.args.token);
      } catch {
        // Ignore logs from other contracts in the receipt.
      }
    }
    if (!token) {
      const total = BigInt(await factory.totalTokens());
      token = String(await factory.allTokens(total - 1n));
    }
    assert(token !== "", "TokenCreated event did not yield a token address");
    console.log(`[proof] token ${token} createTx ${createTxHash}`);
  }

  const grossBuy = (threshold * 10000n) / 9850n + 1n;
  const quote = await factory.getBuyQuote(token, grossBuy);
  const quoted = BigInt(quote[0]);
  const minOut = (quoted * 9900n) / 10000n;
  console.log(`[proof] buying gross ${ethers.formatEther(grossBuy)} Sepolia ETH to cross threshold`);
  const buyTx = await factory.buy(token, minOut, { value: grossBuy });
  const buyReceipt = await buyTx.wait();
  assert(buyReceipt?.status === 1, "buy receipt failed");

  const readyInfo = await factory.tokens(token);
  assert(Boolean(readyInfo.graduationReady), "fresh coin did not become graduationReady");
  assert(!Boolean(readyInfo.graduated), "fresh coin unexpectedly graduated before runner");

  const stateDir = path.join(process.cwd(), "state");
  const registryPath = path.join(stateDir, `graduation-production-sepolia-coins-${token.toLowerCase()}.json`);
  const statePath = path.join(stateDir, `graduation-production-sepolia-${token.toLowerCase()}.json`);
  const reportPath = path.join(stateDir, `graduation-production-sepolia-report-${token.toLowerCase()}.json`);
  const rerunReportPath = path.join(stateDir, `graduation-production-sepolia-rerun-report-${token.toLowerCase()}.json`);

  saveJson(registryPath, {
    version: 1,
    coins: [
      {
        chainId: 84532,
        token,
        lockDays: LOCK_DAYS,
        feeTier: 10000,
        creatorSliceBps: 1000,
        enabled: true,
      },
    ],
  });

  const setupRecord = {
    kind: "pb-graduation-production-runner-sepolia-setup",
    token,
    factory: VARIANT_FACTORY,
    locker: LOCKER,
    creator: deployer.address,
    createTx: createTxHash,
    buyTx: buyTx.hash,
    grossBuyWei: grossBuy.toString(),
    thresholdWei: threshold.toString(),
    ethReserveWei: BigInt(readyInfo.ethReserve).toString(),
    registryPath,
    statePath,
    reportPath,
  };
  const setupPath = path.join(stateDir, `graduation-production-sepolia-setup-${token.toLowerCase()}.json`);
  saveJson(setupPath, setupRecord);
  console.log(`[proof] setup record ${setupPath}`);

  console.log("[proof] invoking NEW production runner (execute, Sepolia profile)");
  const firstOutput = runRunner(token, registryPath, statePath, reportPath);
  const marker = firstOutput.indexOf("GRADUATION_RUNNER_REPORT");
  assert(marker >= 0, "runner output did not contain its report marker");
  assert(fs.existsSync(reportPath), "runner did not write its report file");
  assert(fs.existsSync(statePath), "runner/library did not write its state file");

  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
  assert(report.action === "completed", `runner report action ${report.action} != completed`);
  assert(state.step === "done", `graduation state step ${state.step} != done`);
  for (const field of ["settlementTx", "poolTx", "mintTx", "lockTx", "creatorMintTx"]) {
    assert(typeof state[field] === "string" && state[field].startsWith("0x"), `state missing ${field}`);
    const receipt = await ethers.provider.getTransactionReceipt(state[field]);
    assert(receipt?.status === 1, `${field} ${state[field]} receipt is not successful`);
  }

  const finalInfo = await factory.tokens(token);
  assert(Boolean(finalInfo.graduated), "factory does not report graduated after runner");

  const pm = new ethers.Contract(POSITION_MANAGER, PM_ABI, ethers.provider);
  const locker = new ethers.Contract(LOCKER, LOCKER_ABI, ethers.provider);
  const mainOwner = await pm.ownerOf(BigInt(state.positionTokenId));
  assert(mainOwner.toLowerCase() === LOCKER.toLowerCase(), `main position owner ${mainOwner} != locker`);
  const lock = await locker.locks(BigInt(state.positionTokenId));
  assert(String(lock.positionManager).toLowerCase() === POSITION_MANAGER.toLowerCase(), "lock record position manager mismatch");
  const now = (await ethers.provider.getBlock("latest"))?.timestamp ?? 0;
  assert(Number(lock.unlockTime) >= now + LOCK_DAYS * 86400, "unlock time is earlier than configured lock duration from latest block");
  const creatorOwner = await pm.ownerOf(BigInt(state.creatorPositionTokenId));
  assert(creatorOwner.toLowerCase() === deployer.address.toLowerCase(), "creator position is not owned by the creator/deployer");

  const nonceBeforeRerun = await ethers.provider.getTransactionCount(deployer.address);
  console.log("[proof] invoking production runner again to prove completed-state idempotency");
  runRunner(token, registryPath, statePath, rerunReportPath);
  const nonceAfterRerun = await ethers.provider.getTransactionCount(deployer.address);
  assert(nonceAfterRerun === nonceBeforeRerun, `idempotency rerun changed nonce ${nonceBeforeRerun} -> ${nonceAfterRerun}`);
  const rerunReport = JSON.parse(fs.readFileSync(rerunReportPath, "utf8"));
  assert(rerunReport.action === "already_completed", `rerun action ${rerunReport.action} != already_completed`);

  const endBalance = await ethers.provider.getBalance(deployer.address);
  const proof = {
    kind: "pb-graduation-production-runner-sepolia-proof",
    provenAt: new Date().toISOString(),
    network: network.name,
    chainId: 84532,
    token,
    symbol,
    factory: VARIANT_FACTORY,
    locker: LOCKER,
    positionManager: POSITION_MANAGER,
    creator: deployer.address,
    lockDaysConfigured: LOCK_DAYS,
    createTx: createTxHash,
    buyTx: buyTx.hash,
    grossBuyWei: grossBuy.toString(),
    settlementTx: state.settlementTx,
    settlementBlock: state.settlementBlock,
    poolAddress: state.poolAddress,
    poolTx: state.poolTx,
    mainPositionTokenId: state.positionTokenId,
    mainPositionOwner: mainOwner,
    mainMintTx: state.mintTx,
    lockTx: state.lockTx,
    unlockTime: Number(lock.unlockTime),
    creatorPositionTokenId: state.creatorPositionTokenId,
    creatorPositionOwner: creatorOwner,
    creatorMintTx: state.creatorMintTx,
    reportPath,
    statePath,
    registryPath,
    rerunReportPath,
    rerunAction: rerunReport.action,
    rerunNonceBefore: nonceBeforeRerun,
    rerunNonceAfter: nonceAfterRerun,
    deployerBalanceStartWei: startBalance.toString(),
    deployerBalanceEndWei: endBalance.toString(),
  };
  const proofPath = path.join(process.cwd(), "deployments", "base-sepolia-production-runner-proof.json");
  saveJson(proofPath, proof);
  console.log("GRADUATION_PRODUCTION_SEPOLIA_PROOF");
  console.log(JSON.stringify(proof, null, 2));
  console.log(`[proof] saved ${proofPath}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
