/**
 * PB F10 slippage-guard fork harness (fork only, no Sepolia, no mainnet).
 *
 * Run:
 *   BASE_FORK_RPC_URL=https://base-rpc.publicnode.com HARDHAT_FORK=1 \
 *     npx hardhat run scripts/validate-slippage-guard-fork.ts
 *
 * Setup mirrors the kill-drill: deploy factory + locker, setGraduator,
 * setGraduationRecipient(worker), drive a fresh token to ready.
 *
 * - Unit: mintAmountMin / SLIPPAGE_TOLERANCE_BPS pure checks.
 * - Case B — inside 1% proceeds: full runGraduation on a fresh token,
 *   default slice. Step done, locker owns main, creator owns slice,
 *   mintUsed >= 99% of desired, worker leftovers at dust.
 * - Case C — beyond 1% stops cleanly: fresh token, manual graduate to the
 *   worker, pool pre-created at a +2% moved price, runGraduation with
 *   settlementOverride. Expect a throw containing "Slippage guard", state
 *   step "mint", mintTx null, positionTokenId null, funds conserved.
 * - Case D — quote path unchanged (inside Case B): pool slot0 sqrtPrice
 *   equals the settled-price sqrtPriceX96 recomputation; desired amounts
 *   equal the deterministic settled splits from state.
 *
 * Exit contract: prints SLIPPAGE_GUARD_FORK_PASSED on success, exit 1 on
 * any assertion failure. Transport flakes (429/timeout/socket) are retried
 * on a fresh token (<=3, kill-drill pattern); ASSERT failures fail
 * immediately, never retried.
 */
import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import {
  runGraduation,
  mintAmountMin,
  SLIPPAGE_TOLERANCE_BPS,
  loadState,
  BASE_V3_FACTORY,
  BASE_V3_POSITION_MANAGER,
  BASE_WETH,
} from "./graduation-worker-lib";

const FEE_TIER = 10_000;
const STATE_DIR = "/tmp/pb-slippage-guard";
const MAX_UINT160 = (1n << 160n) - 1n;

const FACTORY_ABI = [
  "function createToken(string,string,string,string,string,string,string) returns (address)",
  "function getBuyQuote(address,uint256) view returns (uint256,uint256)",
  "function buy(address,uint256) payable",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "function setGraduator(address) external",
  "function setGraduationRecipient(address) external",
  "function graduate(address) external",
  "function graduate(address,address) external",
  "event TokenCreated(address indexed tokenAddress,address indexed creator,string name,string symbol,uint256 timestamp)",
  "event Graduated(address indexed tokenAddress,address indexed recipient,uint256 ethAmount,uint256 tokenAmount)",
] as const;

const V3_FACTORY_ABI = [
  "function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)",
] as const;

const PM_ABI = [
  "function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)",
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
  "function ownerOf(uint256) view returns (address)",
] as const;

const POOL_ABI = [
  "function slot0() view returns (uint160 sqrtPriceX96,int24 tick,uint16 observationIndex,uint16 observationCardinality,uint16 observationCardinalityNext,uint8 feeProtocol,bool unlocked)",
] as const;

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("Cannot square-root a negative value");
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  let y = (x + value / x) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

function sqrtPriceX96(tokenAddress: string, wethAddress: string, ethAmount: bigint, tokenAmount: bigint): bigint {
  const tokenIsToken0 = tokenAddress.toLowerCase() < wethAddress.toLowerCase();
  const numerator = tokenIsToken0 ? ethAmount : tokenAmount;
  const denominator = tokenIsToken0 ? tokenAmount : ethAmount;
  const price = integerSqrt((numerator << 192n) / denominator);
  assert(price > 0n && price <= MAX_UINT160, "price outside uint160 range");
  return price;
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
  const tx = await ctx.factory.createToken(`Slippage ${label}`, "SLP", "F10 slippage-guard token", "", "", "", "");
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
  console.log(`[${label}] token=${tokenAddress} ready (ethReserve=${info.ethReserve} tokenReserve=${info.tokenReserve})`);
  return tokenAddress;
}

function stateFileFor(label: string): string {
  const f = path.join(STATE_DIR, `${label}.json`);
  if (fs.existsSync(f)) fs.unlinkSync(f);
  return f;
}

async function caseB(ctx: Ctx, label: string): Promise<void> {
  const tokenAddress = await driveToReady(ctx, label);
  const stateFile = stateFileFor(label);
  const finalState = await runGraduation({
    provider: ethers.provider,
    graduatorSigner: ctx.graduator,
    workerSigner: ctx.worker,
    factoryAddress: ctx.factoryAddress,
    lockerAddress: ctx.lockerAddress,
    tokenAddress,
    statePath: stateFile,
    mode: "graduator",
  });
  assert(finalState.step === "done", `${label}: final step is ${finalState.step}, not done`);
  assert(finalState.positionTokenId !== null, `${label}: no main position tokenId`);
  assert(finalState.creatorPositionTokenId !== null, `${label}: no creator position tokenId`);

  const pm = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ethers.provider);
  const mainOwner = await pm.ownerOf(BigInt(finalState.positionTokenId));
  assert(mainOwner.toLowerCase() === ctx.lockerAddress.toLowerCase(), `${label}: main position owner ${mainOwner} is not the locker`);
  const creatorOwner = await pm.ownerOf(BigInt(finalState.creatorPositionTokenId));
  assert(
    creatorOwner.toLowerCase() === ctx.ownerAddr.toLowerCase(),
    `${label}: creator position owner ${creatorOwner} is not the creator ${ctx.ownerAddr}`,
  );

  // mintUsed >= 99% of desired, both mints, both amounts.
  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const settledEth = BigInt(finalState.ethAmount);
  const settledToken = BigInt(finalState.tokenAmount);
  const mainEth = BigInt(finalState.mainEthAmount);
  const mainToken = BigInt(finalState.mainTokenAmount);
  const creatorEth = BigInt(finalState.creatorEthAmount);
  const creatorToken = BigInt(finalState.creatorTokenAmount);
  const mainAmount0 = tokenIsToken0 ? mainToken : mainEth;
  const mainAmount1 = tokenIsToken0 ? mainEth : mainToken;
  const creatorAmount0 = tokenIsToken0 ? creatorToken : creatorEth;
  const creatorAmount1 = tokenIsToken0 ? creatorEth : creatorToken;
  assert(finalState.mintUsed !== null, `${label}: no main mintUsed`);
  assert(
    BigInt(finalState.mintUsed.amount0) >= mintAmountMin(mainAmount0),
    `${label}: main mintUsed amount0 ${finalState.mintUsed.amount0} < 99% of desired ${mainAmount0}`,
  );
  assert(
    BigInt(finalState.mintUsed.amount1) >= mintAmountMin(mainAmount1),
    `${label}: main mintUsed amount1 ${finalState.mintUsed.amount1} < 99% of desired ${mainAmount1}`,
  );
  assert(finalState.creatorMintUsed !== null, `${label}: no creator mintUsed`);
  assert(
    BigInt(finalState.creatorMintUsed.amount0) >= mintAmountMin(creatorAmount0),
    `${label}: creator mintUsed amount0 ${finalState.creatorMintUsed.amount0} < 99% of desired ${creatorAmount0}`,
  );
  assert(
    BigInt(finalState.creatorMintUsed.amount1) >= mintAmountMin(creatorAmount1),
    `${label}: creator mintUsed amount1 ${finalState.creatorMintUsed.amount1} < 99% of desired ${creatorAmount1}`,
  );

  // Worker leftovers at dust (< 0.1% of settled, kill-drill bound).
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider);
  const weth = new ethers.Contract(BASE_WETH, ERC20_ABI, ethers.provider);
  const leftoverToken = await token.balanceOf(ctx.workerAddr);
  const leftoverWeth = await weth.balanceOf(ctx.workerAddr);
  assert(leftoverToken * 1000n < settledToken, `${label}: worker token leftover ${leftoverToken} exceeds dust bound vs settled ${settledToken}`);
  assert(leftoverWeth * 1000n < settledEth, `${label}: worker WETH leftover ${leftoverWeth} exceeds dust bound vs settled ${settledEth}`);
  console.log(`[${label}] main=${finalState.positionTokenId} (locker) creator=${finalState.creatorPositionTokenId} (creator) mintUsed=${JSON.stringify(finalState.mintUsed)} creatorMintUsed=${JSON.stringify(finalState.creatorMintUsed)} leftoverToken=${leftoverToken} leftoverWeth=${leftoverWeth}`);

  // ── Case D — quote path unchanged (inside Case B) ──
  const v3Factory = new ethers.Contract(BASE_V3_FACTORY, V3_FACTORY_ABI, ethers.provider);
  const poolAddress = await v3Factory.getPool(
    tokenIsToken0 ? tokenAddress : BASE_WETH,
    tokenIsToken0 ? BASE_WETH : tokenAddress,
    FEE_TIER,
  );
  assert(poolAddress.toLowerCase() === (finalState.poolAddress as string).toLowerCase(), `${label}: on-chain pool ${poolAddress} != state pool ${finalState.poolAddress}`);
  const pool = new ethers.Contract(poolAddress, POOL_ABI, ethers.provider);
  const slot0 = await pool.slot0();
  const expectedSqrt = sqrtPriceX96(tokenAddress, BASE_WETH, settledEth, settledToken);
  assert(
    BigInt(slot0.sqrtPriceX96) === expectedSqrt,
    `${label}: pool slot0 sqrtPrice ${slot0.sqrtPriceX96} != settled-price recomputation ${expectedSqrt}`,
  );
  // Desired amounts equal the deterministic settled splits from state.
  const sliceBps = BigInt(finalState.creatorSliceBps);
  assert(creatorEth === (settledEth * sliceBps) / 10_000n, `${label}: creatorEth ${creatorEth} != floor(settledEth * ${sliceBps} / 10000)`);
  assert(creatorToken === (settledToken * sliceBps) / 10_000n, `${label}: creatorToken ${creatorToken} != floor(settledToken * ${sliceBps} / 10000)`);
  assert(mainEth + creatorEth === settledEth, `${label}: mainEth + creatorEth != settledEth`);
  assert(mainToken + creatorToken === settledToken, `${label}: mainToken + creatorToken != settledToken`);
  console.log(`[${label}] CASE D OK: slot0 sqrtPrice == settled-price recomputation; splits deterministic (slice ${sliceBps} bps)`);
}

async function caseC(ctx: Ctx, label: string): Promise<void> {
  const tokenAddress = await driveToReady(ctx, label);
  const preSettle = await ctx.factory.tokens(tokenAddress);
  const preEth = BigInt(preSettle.ethReserve);
  const preToken = BigInt(preSettle.tokenReserve);
  assert(preEth > 0n && preToken > 0n, `${label}: pre-settle reserves missing`);

  // Manual graduate to the worker: graduator single-arg graduate(token)
  // pays the configured graduationRecipient (worker). Factory access
  // control (src/PBTokenFactory.sol:632): graduate(token) callable by the
  // owner OR the configured graduator.
  const factoryAsGraduator = ctx.factory.connect(ctx.graduator);
  const settleTx = await (factoryAsGraduator as ethers.Contract)["graduate(address)"](tokenAddress);
  const settleReceipt = await settleTx.wait();
  assert(settleReceipt.status === 1, `${label}: manual graduate reverted`);
  const graduated = settleReceipt.logs.flatMap((l: ethers.Log) => {
    try {
      const p = ctx.factory.interface.parseLog(l);
      return p && p.name === "Graduated" ? [p] : [];
    } catch {
      return [];
    }
  });
  assert(graduated.length === 1, `${label}: Graduated event not found`);
  const settledEth = BigInt(graduated[0].args.ethAmount as bigint);
  const settledToken = BigInt(graduated[0].args.tokenAmount as bigint);
  assert(settledEth === preEth && settledToken === preToken, `${label}: settled amounts differ from pre-settle reserves`);
  console.log(`[${label}] manually graduated to worker: eth=${settledEth} token=${settledToken} tx=${settleReceipt.hash}`);

  // Pre-create the pool at a +2% moved price: sqrtPrice from
  // ethAmount*102/100 (price = eth/token ratio, so +2% in price).
  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const token0 = tokenIsToken0 ? tokenAddress : BASE_WETH;
  const token1 = tokenIsToken0 ? BASE_WETH : tokenAddress;
  const movedSqrt = sqrtPriceX96(tokenAddress, BASE_WETH, (settledEth * 102n) / 100n, settledToken);
  const settledSqrt = sqrtPriceX96(tokenAddress, BASE_WETH, settledEth, settledToken);
  assert(movedSqrt !== settledSqrt, `${label}: moved price equals settled price (no move applied)`);
  const pmAsOwner = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ctx.owner);
  const poolTx = await (pmAsOwner as ethers.Contract).createAndInitializePoolIfNecessary(token0, token1, FEE_TIER, movedSqrt);
  const poolReceipt = await poolTx.wait();
  assert(poolReceipt.status === 1, `${label}: moved-price pool creation reverted`);
  console.log(`[${label}] pool pre-created at +2% moved price (sqrt ${settledSqrt} -> ${movedSqrt})`);

  // Run the worker with the settlement facts. Expect a Slippage guard throw.
  const stateFile = stateFileFor(label);
  let threw: unknown = null;
  try {
    await runGraduation({
      provider: ethers.provider,
      graduatorSigner: ctx.graduator,
      workerSigner: ctx.worker,
      factoryAddress: ctx.factoryAddress,
      lockerAddress: ctx.lockerAddress,
      tokenAddress,
      statePath: stateFile,
      mode: "graduator",
      settlementOverride: {
        ethAmount: settledEth,
        tokenAmount: settledToken,
        txHash: settleReceipt.hash,
        block: settleReceipt.blockNumber,
      },
    });
  } catch (e) {
    threw = e;
  }
  assert(threw !== null, `${label}: runGraduation did NOT throw on the +2% moved pool — guard did not trip`);
  const msg = (threw as Error).message ?? "";
  assert(msg.includes("Slippage guard"), `${label}: throw was not the slippage guard: ${msg.slice(0, 300)}`);
  console.log(`[${label}] guard tripped as expected: ${msg.slice(0, 220)}`);

  // Clean-stop assertions: no tx sent, no position, funds conserved.
  const st = loadState(stateFile);
  assert(st !== null, `${label}: no state file after guard trip`);
  assert(st.step === "mint", `${label}: state step is ${st.step}, not mint`);
  assert(st.mintTx === null, `${label}: mintTx was recorded (${st.mintTx}) — a mint tx was sent`);
  assert(st.positionTokenId === null, `${label}: positionTokenId was recorded (${st.positionTokenId}) — a position exists`);
  assert(st.creatorMintTx === null, `${label}: creatorMintTx was recorded (${st.creatorMintTx})`);
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider);
  const weth = new ethers.Contract(BASE_WETH, ERC20_ABI, ethers.provider);
  const workerTokenBal = await token.balanceOf(ctx.workerAddr);
  assert(workerTokenBal === settledToken, `${label}: worker token balance ${workerTokenBal} != settled ${settledToken}`);
  const workerEthBal = await ethers.provider.getBalance(ctx.workerAddr);
  const workerWethBal = await weth.balanceOf(ctx.workerAddr);
  assert(
    workerEthBal + workerWethBal >= settledEth,
    `${label}: worker ETH+WETH ${workerEthBal + workerWethBal} < settled ${settledEth} — funds not conserved`,
  );
  console.log(`[${label}] CLEAN STOP OK: step=mint mintTx=null positionTokenId=null workerToken=${workerTokenBal} workerETH+WETH=${workerEthBal + workerWethBal} (>= settled ${settledEth})`);
}

async function runCaseWithRetry(ctx: Ctx, label: string, fn: (ctx: Ctx, label: string) => Promise<void>): Promise<void> {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await fn(ctx, label);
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
  assert(process.env.HARDHAT_FORK === "1", "Run this harness with BASE_FORK_RPC_URL=https://base-rpc.publicnode.com HARDHAT_FORK=1 npx hardhat run scripts/validate-slippage-guard-fork.ts");
  const net = await ethers.provider.getNetwork();
  assert(Number(net.chainId) === 8453, `Expected Base mainnet fork (8453), got ${net.chainId}`);
  assert(network.name === "hardhat", `Expected in-process hardhat fork network, got ${network.name}`);

  // ── Unit: pure helper ──
  assert(SLIPPAGE_TOLERANCE_BPS === 100, `SLIPPAGE_TOLERANCE_BPS is ${SLIPPAGE_TOLERANCE_BPS}, not 100`);
  assert(mintAmountMin(10000n) === 9900n, `mintAmountMin(10000n) = ${mintAmountMin(10000n)}, not 9900n`);
  assert(mintAmountMin(0n) === 0n, `mintAmountMin(0n) = ${mintAmountMin(0n)}, not 0n`);
  assert(mintAmountMin(1n) === 0n, `mintAmountMin(1n) = ${mintAmountMin(1n)}, not 0n (floor)`);
  assert(mintAmountMin(101n) === 99n, `mintAmountMin(101n) = ${mintAmountMin(101n)}, not 99n`);
  console.log("UNIT OK: SLIPPAGE_TOLERANCE_BPS=100 mintAmountMin(10000)=9900 (0)=0 (1)=0 (101)=99");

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
  console.log(`Fork: factory=${factoryAddress} locker=${lockerAddress}`);
  console.log(`Roles: owner/creator=${ownerAddr} graduator=${graduatorAddr} worker(recipient)=${workerAddr}`);
  await (await factory.setGraduator(graduatorAddr)).wait();
  await (await factory.setGraduationRecipient(workerAddr)).wait();
  const threshold = await factory.GRADUATION_THRESHOLD();
  const ctx: Ctx = {
    factory, locker, factoryAddress, lockerAddress,
    owner, graduator, worker, ownerAddr, graduatorAddr, workerAddr, threshold,
  };

  await runCaseWithRetry(ctx, "case-b", caseB);
  console.log("CASE B OK: inside 1% proceeds (step done, locker owns main, creator owns slice, mintUsed >= 99%, leftovers dust; Case D quote check passed)");
  await runCaseWithRetry(ctx, "case-c", caseC);
  console.log("CASE C OK: beyond 1% stops cleanly (Slippage guard throw, step mint, mintTx null, positionTokenId null, funds conserved)");

  console.log("\nSLIPPAGE_GUARD_FORK_PASSED");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
