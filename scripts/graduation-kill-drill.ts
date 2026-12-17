/**
 * PB graduation kill-drill harness (W4, fork only).
 *
 * Run against a PERSISTENT fork node (chain state must survive the worker
 * process being killed, which an in-process Hardhat fork cannot do):
 *   1. npx hardhat node --fork https://mainnet.base.org   (background)
 *   2. npx hardhat run scripts/graduation-kill-drill.ts --network localhost
 *
 * Each scenario drives a FRESH token to graduation-ready, runs the worker CLI
 * as a real child process, kills it at the scenario's kill point (exit 42),
 * then re-runs the CLI fresh and asserts the resume completed with:
 *   - the same pool address (no duplicate pool)
 *   - the same position tokenId (no duplicate position)
 *   - the locker owning the position NFT, unlock >= now + 180 days
 *   - worker token/WETH leftovers at dust (< 0.1% of settled amounts)
 *   - a second full re-run changing nothing (idempotent)
 *
 * Scenarios: clean, kill-after-settle, kill-after-pool, kill-after-mint,
 * kill-during-settle-confirmation, kill-during-mint-confirmation,
 * kill-after-lock, owner-fallback settle.
 */
import { ethers, network } from "hardhat";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { BASE_V3_FACTORY, BASE_V3_POSITION_MANAGER, BASE_WETH } from "./graduation-worker-lib";

const FEE_TIER = 10_000;
const STATE_DIR = "/tmp/pb-graduation-drill";

const FACTORY_ABI = [
  "function createToken(string,string,string,string,string,string,string) returns (address)",
  "function getBuyQuote(address,uint256) view returns (uint256,uint256)",
  "function buy(address,uint256) payable",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "function setGraduator(address) external",
  "function setGraduationRecipient(address) external",
  "event TokenCreated(address indexed tokenAddress,address indexed creator,string name,string symbol,uint256 timestamp)",
] as const;

const V3_FACTORY_ABI = [
  "function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)",
] as const;

const PM_ABI = [
  "function ownerOf(uint256) view returns (address)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
] as const;

const LOCKER_ABI = [
  "function locks(uint256) view returns (address positionManager,address depositor,uint256 unlockTime)",
] as const;

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

interface Ctx {
  factory: ethers.Contract;
  locker: ethers.Contract;
  factoryAddress: string;
  lockerAddress: string;
  owner: ethers.Signer;
  graduator: ethers.Signer;
  worker: ethers.Signer;
  ownerAddr: string;
  graduatorAddr: string;
  workerAddr: string;
  threshold: bigint;
}

async function driveToReady(ctx: Ctx, label: string): Promise<string> {
  const tx = await ctx.factory.createToken(`Drill ${label}`, "DRL", "Kill-drill token", "", "", "", "");
  const receipt = await tx.wait();
  assert(receipt.status === 1, `${label}: createToken reverted`);
  const created = receipt.logs.flatMap((l: ethers.Log) => {
    try {
      const p = ctx.factory.interface.parseLog(l);
      return p && p.name === "TokenCreated" ? [p] : [];
    } catch {
      return [];
    }
  });
  assert(created.length === 1, `${label}: TokenCreated not found`);
  const tokenAddress = ethers.getAddress(created[0].args.tokenAddress as string);
  const buyValue = (ctx.threshold * 10_000n) / 9_850n + 1n;
  const [tokensOut] = await ctx.factory.getBuyQuote(tokenAddress, buyValue);
  const buyTx = await ctx.factory.buy(tokenAddress, tokensOut, { value: buyValue });
  const buyReceipt = await buyTx.wait();
  assert(buyReceipt.status === 1, `${label}: readiness buy reverted`);
  const info = await ctx.factory.tokens(tokenAddress);
  assert(info.graduationReady && !info.graduated, `${label}: token not graduation-ready after buy`);
  console.log(`[${label}] token=${tokenAddress} ready (ethReserve=${info.ethReserve})`);
  return tokenAddress;
}

/**
 * Hardhat-node + ethers-v6 keep-alive quirk: while a child worker CLI runs
 * (~15s+), the harness's pooled socket to the node goes stale; the node
 * closes it, and the harness's FIRST provider call after the child exits
 * rejects with UND_ERR_SOCKET ("other side closed"). The pool discards the
 * dead socket on that failure, so a throwaway call (failure tolerated)
 * followed by a real call always succeeds. Without this flush, every
 * post-child verification fails deterministically — observed twice.
 */
async function flushStaleSocket(): Promise<void> {
  try {
    await ethers.provider.getBlockNumber();
  } catch {
    // Expected when the pooled socket died during the child run; discarded.
  }
  await ethers.provider.getBlockNumber();
}

async function runWorkerCli(
  ctx: Ctx,
  tokenAddress: string,
  stateFile: string,
  extraEnv: Record<string, string>,
): Promise<number> {
  const hardhatBin = path.join(process.cwd(), "node_modules", ".bin", "hardhat");
  let code: number;
  try {
    execFileSync(
      hardhatBin,
      ["run", "scripts/graduation-worker.ts", "--network", "localhost"],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          FACTORY_ADDRESS: ctx.factoryAddress,
          LOCKER_ADDRESS: ctx.lockerAddress,
          TOKEN_ADDRESS: tokenAddress,
          STATE_FILE: stateFile,
          ...extraEnv,
        },
        stdio: "inherit",
        timeout: 300_000,
      },
    );
    code = 0;
  } catch (e) {
    const err = e as { status?: number };
    if (typeof err.status === "number") code = err.status;
    else throw e;
  }
  await flushStaleSocket();
  return code;
}

function readState(stateFile: string): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(stateFile, "utf8")) as Record<string, unknown>;
}

async function verifyComplete(ctx: Ctx, tokenAddress: string, stateFile: string, label: string): Promise<Record<string, unknown>> {
  const st = readState(stateFile);
  assert(st.step === "done", `${label}: final step is ${st.step}, not done`);
  const tokenId = BigInt(st.positionTokenId as string);
  const pm = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ethers.provider);
  const locker = new ethers.Contract(ctx.lockerAddress, LOCKER_ABI, ethers.provider);
  const v3Factory = new ethers.Contract(BASE_V3_FACTORY, V3_FACTORY_ABI, ethers.provider);
  const owner = await pm.ownerOf(tokenId);
  assert(owner.toLowerCase() === ctx.lockerAddress.toLowerCase(), `${label}: position owner ${owner} is not the locker`);
  const lock = await locker.locks(tokenId);
  assert(lock.positionManager.toLowerCase() === BASE_V3_POSITION_MANAGER.toLowerCase(), `${label}: locker record manager mismatch`);
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  assert(Number(lock.unlockTime) >= now + 180 * 24 * 60 * 60, `${label}: unlockTime ${lock.unlockTime} is under 180 days out`);
  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const pool = await v3Factory.getPool(
    tokenIsToken0 ? tokenAddress : BASE_WETH,
    tokenIsToken0 ? BASE_WETH : tokenAddress,
    FEE_TIER,
  );
  assert(pool.toLowerCase() === (st.poolAddress as string).toLowerCase(), `${label}: on-chain pool ${pool} != state pool ${st.poolAddress}`);
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider);
  const weth = new ethers.Contract(BASE_WETH, ERC20_ABI, ethers.provider);
  const leftoverToken = await token.balanceOf(ctx.workerAddr);
  const leftoverWeth = await weth.balanceOf(ctx.workerAddr);
  const settledToken = BigInt(st.tokenAmount as string);
  const settledEth = BigInt(st.ethAmount as string);
  // Dust bound: < 0.1% of settled amounts (V3 rounding only).
  assert(leftoverToken * 1000n < settledToken, `${label}: worker token leftover ${leftoverToken} exceeds dust bound vs settled ${settledToken}`);
  assert(leftoverWeth * 1000n < settledEth, `${label}: worker WETH leftover ${leftoverWeth} exceeds dust bound vs settled ${settledEth}`);
  console.log(`[${label}] VERIFIED pool=${pool} tokenId=${tokenId} lockTx=${st.lockTx} unlockTime=${lock.unlockTime} leftoverToken=${leftoverToken} leftoverWeth=${leftoverWeth}`);
  return st;
}

async function scenario(
  ctx: Ctx,
  label: string,
  killEnv: Record<string, string>,
  mode: string,
): Promise<void> {
  const tokenAddress = await driveToReady(ctx, label);
  const stateFile = path.join(STATE_DIR, `${label}.json`);
  if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
  const killCode = await runWorkerCli(ctx, tokenAddress, stateFile, { MODE: mode, ...killEnv });
  if (Object.keys(killEnv).length > 0) {
    assert(killCode === 42, `${label}: expected simulated-crash exit 42, got ${killCode}`);
    const mid = readState(stateFile);
    console.log(`[${label}] killed at step=${mid.step} settlementTx=${mid.settlementTx} pool=${mid.poolAddress} tokenId=${mid.positionTokenId}`);
    const resumeCode = await runWorkerCli(ctx, tokenAddress, stateFile, { MODE: mode });
    assert(resumeCode === 0, `${label}: resume exit ${resumeCode}, expected 0`);
    const final = await verifyComplete(ctx, tokenAddress, stateFile, label);
    // Stability: kill-point artifacts must be identical after resume.
    if (mid.poolAddress) assert(final.poolAddress === mid.poolAddress, `${label}: pool changed across resume`);
    if (mid.positionTokenId) assert(final.positionTokenId === mid.positionTokenId, `${label}: position changed across resume`);
    if (mid.settlementTx) assert(final.settlementTx === mid.settlementTx, `${label}: settlement tx changed across resume`);
  } else {
    assert(killCode === 0, `${label}: clean run exit ${killCode}, expected 0`);
    await verifyComplete(ctx, tokenAddress, stateFile, label);
  }
  // Idempotent re-run: a second full run must change nothing.
  const before = readState(stateFile);
  const rerunCode = await runWorkerCli(ctx, tokenAddress, stateFile, { MODE: mode });
  assert(rerunCode === 0, `${label}: idempotent re-run exit ${rerunCode}`);
  const after = readState(stateFile);
  assert(after.poolAddress === before.poolAddress, `${label}: re-run changed pool`);
  assert(after.positionTokenId === before.positionTokenId, `${label}: re-run changed position`);
  assert(after.lockTx === before.lockTx, `${label}: re-run changed lock`);
  console.log(`[${label}] idempotent re-run confirmed (no changes)`);
}

async function runScenarioWithRetry(
  ctx: Ctx,
  label: string,
  killEnv: Record<string, string>,
  mode: string,
): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await scenario(ctx, label, killEnv, mode);
      return;
    } catch (e) {
      const msg = (e as Error).message ?? "";
      // Real logic failures fail immediately — retrying them proves nothing.
      if (msg.startsWith("ASSERT FAILED")) throw e;
      // Transport flakiness (stale sockets, fork-RPC 429/timeouts) is
      // retried on a FRESH token; a third failure propagates as real.
      if (attempt < 3) {
        console.log(`[${label}] attempt ${attempt} failed (${msg.slice(0, 160)}); retrying on a fresh token`);
        continue;
      }
      throw e;
    }
  }
}
async function main(): Promise<void> {
  assert(network.name === "localhost", `Kill drill requires --network localhost (persistent fork node), got ${network.name}`);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const [owner, graduator, worker] = await ethers.getSigners();
  const [ownerAddr, graduatorAddr, workerAddr] = await Promise.all([
    owner.getAddress(),
    graduator.getAddress(),
    worker.getAddress(),
  ]);
  const factoryFactory = await ethers.getContractFactory("PBTokenFactory");
  const lockerFactory = await ethers.getContractFactory("PBLiquidityLocker");
  const factory = await factoryFactory.deploy();
  await factory.waitForDeployment();
  const locker = await lockerFactory.deploy();
  await locker.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  const lockerAddress = await locker.getAddress();
  console.log(`Fork node drill: factory=${factoryAddress} locker=${lockerAddress}`);
  console.log(`Roles: owner=${ownerAddr} graduator=${graduatorAddr} worker(recipient)=${workerAddr}`);
  await (await factory.setGraduator(graduatorAddr)).wait();
  await (await factory.setGraduationRecipient(workerAddr)).wait();
  const threshold = await factory.GRADUATION_THRESHOLD();
  const ctx: Ctx = {
    factory, locker, factoryAddress, lockerAddress,
    owner, graduator, worker, ownerAddr, graduatorAddr, workerAddr, threshold,
  };

  await runScenarioWithRetry(ctx, "clean", {}, "graduator");
  await runScenarioWithRetry(ctx, "kill-after-settle", { STOP_AFTER: "settle" }, "graduator");
  await runScenarioWithRetry(ctx, "kill-after-pool", { STOP_AFTER: "pool" }, "graduator");
  await runScenarioWithRetry(ctx, "kill-after-mint", { STOP_AFTER: "mint" }, "graduator");
  await runScenarioWithRetry(ctx, "kill-during-settle", { KILL_DURING_SETTLE: "1" }, "graduator");
  await runScenarioWithRetry(ctx, "kill-during-mint", { KILL_DURING_MINT: "1" }, "graduator");
  await runScenarioWithRetry(ctx, "kill-after-lock", { STOP_AFTER: "lock" }, "graduator");
  await runScenarioWithRetry(ctx, "owner-fallback", {}, "owner-fallback");

  console.log("\nGRADUATION_KILL_DRILL_PASSED");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
