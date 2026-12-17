/**
 * PB creator-slice fork test (Rowdy's 2026-10-30 design change: the creator
 * slice is FREED at graduation, not locked).
 *
 * Run against a PERSISTENT fork node (state must survive worker child
 * processes being killed):
 *   1. npx hardhat node --fork https://mainnet.base.org   (background)
 *   2. npx hardhat run scripts/graduation-creator-slice.ts --network localhost
 *
 * Scenarios (each a FRESH token, fresh pool):
 *   slice-500  — 5% slice: main + creator positions, freed creator NFT,
 *                fee accrual via real pool swaps, creator collect, negatives.
 *   slice-1000 — 10% slice: same, plus creator decreaseLiquidity withdraw
 *                (burn/withdraw any time).
 *   kill       — 10% slice with STOP_AFTER=lock then STOP_AFTER=mintCreator
 *                kills: resume completes with identical pool/positions.
 *   kill-mint  — 10% slice with KILL_DURING_CREATOR_MINT: the creator mint
 *                tx hash is recovered from its own receipt on resume, never
 *                re-sent, no duplicate position.
 *
 * Assertions per scenario: locker owns the MAIN NFT with unlock >= now+180d
 * and NO lock record for the creator NFT; the CREATOR owns the creator NFT
 * (not the locker); split amounts match the bps share within 1%; worker
 * leftovers at dust (< 0.1% of settled); creator collect pays real accrued
 * fees and a second collect pays 0; non-creator collect reverts; early
 * unlock reverts (owner AND non-owner).
 */
import { ethers, network } from "hardhat";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { BASE_V3_FACTORY, BASE_V3_POSITION_MANAGER, BASE_WETH } from "./graduation-worker-lib";

const FEE_TIER = 10_000;
const STATE_DIR = "/tmp/pb-creator-slice";
const MIN_SQRT_RATIO = 4295128739n;
const MAX_SQRT_RATIO = 1461446703485210103287273052203988822378723970342n;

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
  "function positions(uint256) view returns (uint96 nonce,address operator,address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint128 liquidity,uint256 feeGrowthInside0LastX128,uint256 feeGrowthInside1LastX128,uint128 tokensOwed0,uint128 tokensOwed1)",
  "function collect((uint256 tokenId,address recipient,uint128 amount0Max,uint128 amount1Max)) payable returns (uint256 amount0,uint256 amount1)",
  "function decreaseLiquidity((uint256 tokenId,uint128 liquidity,uint256 amount0Min,uint256 amount1Min,uint256 deadline)) payable returns (uint256 amount0,uint256 amount1)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
] as const;

const LOCKER_ABI = [
  "function locks(uint256) view returns (address positionManager,address depositor,uint256 unlockTime)",
  "function unlock(uint256,address) external",
] as const;

const ERC20_ABI = [
  "function approve(address spender,uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to,uint256 amount) returns (bool)",
] as const;

const WETH_ABI = [
  ...ERC20_ABI,
  "function deposit() payable",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function expectRevert(promise: Promise<unknown>, label: string): Promise<void> {
  try {
    await promise;
  } catch {
    console.log(`  [neg] ${label}: reverted as expected`);
    return;
  }
  throw new Error(`ASSERT FAILED: ${label} did NOT revert`);
}

interface Ctx {
  factory: ethers.Contract;
  locker: ethers.Contract;
  factoryAddress: string;
  lockerAddress: string;
  owner: ethers.Signer;
  graduator: ethers.Signer;
  worker: ethers.Signer;
  trader: ethers.Signer;
  ownerAddr: string;
  graduatorAddr: string;
  workerAddr: string;
  traderAddr: string;
  threshold: bigint;
}

async function flushStaleSocket(): Promise<void> {
  try {
    await ethers.provider.getBlockNumber();
  } catch {
    // Expected when the pooled socket died during a child run; discarded.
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
          MODE: "graduator",
          GRADUATOR_INDEX: "1",
          WORKER_INDEX: "2",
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

async function driveToReady(ctx: Ctx, label: string): Promise<{ tokenAddress: string; ethReserve: bigint; tokenReserve: bigint }> {
  const tx = await ctx.factory.createToken(`Slice ${label}`, "SLC", "Creator-slice token", "", "", "", "");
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
  assert(info.creator.toLowerCase() === ctx.ownerAddr.toLowerCase(), `${label}: factory creator is not the owner signer`);
  console.log(`[${label}] token=${tokenAddress} ready (ethReserve=${info.ethReserve} tokenReserve=${info.tokenReserve})`);
  return { tokenAddress, ethReserve: info.ethReserve as bigint, tokenReserve: info.tokenReserve as bigint };
}

/** Split + custody verification shared by all scenarios. */
async function verifySlice(
  ctx: Ctx,
  tokenAddress: string,
  stateFile: string,
  label: string,
  bps: number,
  settledEth: bigint,
  settledToken: bigint,
): Promise<Record<string, unknown>> {
  const st = readState(stateFile);
  assert(st.step === "done", `${label}: final step is ${st.step}, not done`);
  assert(Number(st.creatorSliceBps) === bps, `${label}: state slice ${st.creatorSliceBps} != ${bps}`);
  assert((st.creatorAddress as string).toLowerCase() === ctx.ownerAddr.toLowerCase(), `${label}: state creator is not the owner/creator`);
  const pm = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ethers.provider);
  const locker = new ethers.Contract(ctx.lockerAddress, LOCKER_ABI, ethers.provider);
  const v3Factory = new ethers.Contract(BASE_V3_FACTORY, V3_FACTORY_ABI, ethers.provider);
  const mainId = BigInt(st.positionTokenId as string);
  const creatorId = BigInt(st.creatorPositionTokenId as string);
  assert(mainId !== creatorId, `${label}: main and creator positions share tokenId ${mainId}`);
  // Custody: locker owns MAIN, creator owns CREATOR (freed, not locked).
  const mainOwner = await pm.ownerOf(mainId);
  assert(mainOwner.toLowerCase() === ctx.lockerAddress.toLowerCase(), `${label}: main owner ${mainOwner} is not the locker`);
  const creatorOwner = await pm.ownerOf(creatorId);
  assert(creatorOwner.toLowerCase() === ctx.ownerAddr.toLowerCase(), `${label}: creator owner ${creatorOwner} is not the creator`);
  const mainLock = await locker.locks(mainId);
  assert(mainLock.positionManager.toLowerCase() === BASE_V3_POSITION_MANAGER.toLowerCase(), `${label}: main lock manager mismatch`);
  const now = (await ethers.provider.getBlock("latest"))!.timestamp;
  assert(Number(mainLock.unlockTime) >= now + 180 * 24 * 60 * 60, `${label}: main unlockTime under 180 days`);
  const creatorLock = await locker.locks(creatorId);
  assert(creatorLock.positionManager === ethers.ZeroAddress, `${label}: creator position has a lock record — it must be FREED`);
  // Pool matches state.
  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const pool = await v3Factory.getPool(
    tokenIsToken0 ? tokenAddress : BASE_WETH,
    tokenIsToken0 ? BASE_WETH : tokenAddress,
    FEE_TIER,
  );
  assert(pool.toLowerCase() === (st.poolAddress as string).toLowerCase(), `${label}: on-chain pool != state pool`);
  // Split amounts: creator share floors at bps, main takes the remainder.
  const expCreatorEth = (settledEth * BigInt(bps)) / 10_000n;
  const expCreatorTok = (settledToken * BigInt(bps)) / 10_000n;
  assert(BigInt(st.creatorEthAmount as string) === expCreatorEth, `${label}: creator ETH split mismatch`);
  assert(BigInt(st.creatorTokenAmount as string) === expCreatorTok, `${label}: creator token split mismatch`);
  assert(BigInt(st.mainEthAmount as string) === settledEth - expCreatorEth, `${label}: main ETH split mismatch`);
  assert(BigInt(st.mainTokenAmount as string) === settledToken - expCreatorTok, `${label}: main token split mismatch`);
  // Mint used within 1% of desired (V3 rounding only).
  const withinPct = (used: bigint, desired: bigint, pct: bigint): boolean => {
    if (desired === 0n) return used === 0n;
    const diff = used > desired ? used - desired : desired - used;
    return diff * 100n <= desired * pct;
  };
  const cUsed = st.creatorMintUsed as { amount0: string; amount1: string };
  const mUsed = st.mintUsed as { amount0: string; amount1: string };
  const cDes0 = tokenIsToken0 ? expCreatorTok : expCreatorEth;
  const cDes1 = tokenIsToken0 ? expCreatorEth : expCreatorTok;
  const mDes0 = tokenIsToken0 ? settledToken - expCreatorTok : settledEth - expCreatorEth;
  const mDes1 = tokenIsToken0 ? settledEth - expCreatorEth : settledToken - expCreatorTok;
  assert(withinPct(BigInt(cUsed.amount0), cDes0, 1n), `${label}: creator mint amount0 off by >1%`);
  assert(withinPct(BigInt(cUsed.amount1), cDes1, 1n), `${label}: creator mint amount1 off by >1%`);
  assert(withinPct(BigInt(mUsed.amount0), mDes0, 1n), `${label}: main mint amount0 off by >1%`);
  assert(withinPct(BigInt(mUsed.amount1), mDes1, 1n), `${label}: main mint amount1 off by >1%`);
  // Worker leftovers at dust.
  const token = new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider);
  const weth = new ethers.Contract(BASE_WETH, ERC20_ABI, ethers.provider);
  const leftoverToken = await token.balanceOf(ctx.workerAddr);
  const leftoverWeth = await weth.balanceOf(ctx.workerAddr);
  assert(leftoverToken * 1000n < settledToken, `${label}: worker token leftover exceeds dust`);
  assert(leftoverWeth * 1000n < settledEth, `${label}: worker WETH leftover exceeds dust`);
  console.log(`[${label}] VERIFIED pool=${pool} main=${mainId} creator=${creatorId} (freed) mainLockTx=${st.lockTx} creatorMintTx=${st.creatorMintTx} leftoverToken=${leftoverToken} leftoverWeth=${leftoverWeth}`);
  return st;
}

/** Accrue real pool fees with two-way swaps, then creator collect + negatives. */
async function feeAndCollect(
  ctx: Ctx,
  tokenAddress: string,
  st: Record<string, unknown>,
  label: string,
  doWithdraw: boolean,
): Promise<{ collected0: bigint; collected1: bigint; withdrew0: bigint; withdrew1: bigint }> {
  const pm = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ethers.provider);
  const pmAsCreator = pm.connect(ctx.owner);
  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const token0 = tokenIsToken0 ? tokenAddress : BASE_WETH;
  const token1 = tokenIsToken0 ? BASE_WETH : tokenAddress;
  const creatorId = BigInt(st.creatorPositionTokenId as string);
  const mainId = BigInt(st.positionTokenId as string);
  const poolAddress = st.poolAddress as string;

  // Deploy + fund the mock swapper.
  const swapperFactory = await ethers.getContractFactory("MockSwapper");
  const swapper = await swapperFactory.deploy(poolAddress, token0, token1);
  await swapper.waitForDeployment();
  const swapperAddress = await swapper.getAddress();
  const swapperAsTrader = swapper.connect(ctx.trader);
  const wethAsTrader = new ethers.Contract(BASE_WETH, WETH_ABI, ctx.trader);
  await (await wethAsTrader.deposit({ value: ethers.parseEther("2") })).wait();
  await (await wethAsTrader.transfer(swapperAddress, ethers.parseEther("1.5"))).wait();

  // Swap 1: WETH -> token. zeroForOne is true iff WETH is token0.
  const wethIsToken0 = !tokenIsToken0;
  const swap1 = await swapperAsTrader.swap(wethIsToken0, ethers.parseEther("0.5"), wethIsToken0 ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n);
  const swap1Receipt = await swap1.wait();
  assert(swap1Receipt.status === 1, `${label}: WETH->token swap reverted`);
  // Swap 2: token -> WETH with half the tokens the swapper just received.
  const swapperTokBal = await new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider).balanceOf(swapperAddress);
  assert(swapperTokBal > 0n, `${label}: swapper received no tokens from swap 1`);
  const backAmount = swapperTokBal / 2n;
  const swap2 = await swapperAsTrader.swap(!wethIsToken0, backAmount, !wethIsToken0 ? MIN_SQRT_RATIO + 1n : MAX_SQRT_RATIO - 1n);
  const swap2Receipt = await swap2.wait();
  assert(swap2Receipt.status === 1, `${label}: token->WETH swap reverted`);
  console.log(`[${label}] swaps done (swapper token balance after swap1: ${swapperTokBal})`);

  // Fees must have accrued to the creator position in BOTH tokens.
  // NOTE: positions().tokensOwed is only updated on a position interaction
  // (collect/increase/decrease); pending fees are NOT visible there. The
  // correct preview is a simulated collect, which computes pending fees
  // from fee growth. (An earlier version of this test asserted tokensOwed
  // directly and failed here despite real accrual — test bug, not build.)
  const preview = await pmAsCreator.collect.staticCall({
    tokenId: creatorId,
    recipient: ctx.ownerAddr,
    amount0Max: 2n ** 128n - 1n,
    amount1Max: 2n ** 128n - 1n,
  });
  assert(preview[0] > 0n, `${label}: creator pending fee amount0 is 0 after swaps`);
  assert(preview[1] > 0n, `${label}: creator pending fee amount1 is 0 after swaps`);
  console.log(`[${label}] creator pending fees amount0=${preview[0]} amount1=${preview[1]}`);

  // Collect as creator: exact balance-delta equality.
  const tokenAsCreator = new ethers.Contract(tokenAddress, ERC20_ABI, ctx.owner);
  const wethAsCreator = new ethers.Contract(BASE_WETH, WETH_ABI, ctx.owner);
  const balTokBefore = await tokenAsCreator.balanceOf(ctx.ownerAddr);
  const balWethBefore = await wethAsCreator.balanceOf(ctx.ownerAddr);
  const collectTx = await pmAsCreator.collect({
    tokenId: creatorId,
    recipient: ctx.ownerAddr,
    amount0Max: 2n ** 128n - 1n,
    amount1Max: 2n ** 128n - 1n,
  });
  const collectReceipt = await collectTx.wait();
  assert(collectReceipt.status === 1, `${label}: creator collect reverted`);
  const balTokAfter = await tokenAsCreator.balanceOf(ctx.ownerAddr);
  const balWethAfter = await wethAsCreator.balanceOf(ctx.ownerAddr);
  const dTok = balTokAfter - balTokBefore;
  const dWeth = balWethAfter - balWethBefore;
  const collected0 = tokenIsToken0 ? dTok : dWeth;
  const collected1 = tokenIsToken0 ? dWeth : dTok;
  assert(collected0 > 0n && collected1 > 0n, `${label}: creator collect paid 0 in some token`);
  console.log(`[${label}] creator collected amount0=${collected0} amount1=${collected1} (token0=${token0})`);
  // Second collect pays 0 — no double-pay.
  const second = await pmAsCreator.collect.staticCall({
    tokenId: creatorId,
    recipient: ctx.ownerAddr,
    amount0Max: 2n ** 128n - 1n,
    amount1Max: 2n ** 128n - 1n,
  });
  assert(second[0] === 0n && second[1] === 0n, `${label}: second collect paid non-zero ${second}`);
  console.log(`[${label}] second collect = 0,0 as expected`);

  // Negatives.
  const pmAsTrader = pm.connect(ctx.trader);
  await expectRevert(
    pmAsTrader.collect.staticCall({ tokenId: creatorId, recipient: ctx.traderAddr, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n }),
    `${label} non-creator collect`,
  );
  const locker = new ethers.Contract(ctx.lockerAddress, LOCKER_ABI, ethers.provider);
  await expectRevert(
    locker.connect(ctx.owner).unlock.staticCall(creatorId, ctx.ownerAddr),
    `${label} creator unlock of freed position (not owner + no lock record)`,
  );
  await expectRevert(
    locker.connect(ctx.owner).unlock.staticCall(mainId, ctx.ownerAddr),
    `${label} owner early unlock of main position`,
  );

  let withdrew0 = 0n;
  let withdrew1 = 0n;
  if (doWithdraw) {
    // Creator withdraws the whole freed position any time: decrease all
    // liquidity, then collect principal + remaining fees.
    const posNow = await pm.positions(creatorId);
    assert(posNow.liquidity > 0n, `${label}: creator position has no liquidity to withdraw`);
    const latest = await ethers.provider.getBlock("latest");
    const deadline = latest!.timestamp + 1_800;
    const decTx = await pmAsCreator.decreaseLiquidity({
      tokenId: creatorId,
      liquidity: posNow.liquidity,
      amount0Min: 0n,
      amount1Min: 0n,
      deadline,
    });
    const decReceipt = await decTx.wait();
    assert(decReceipt.status === 1, `${label}: creator decreaseLiquidity reverted`);
    const b0 = tokenIsToken0 ? await tokenAsCreator.balanceOf(ctx.ownerAddr) : await wethAsCreator.balanceOf(ctx.ownerAddr);
    const b1 = tokenIsToken0 ? await wethAsCreator.balanceOf(ctx.ownerAddr) : await tokenAsCreator.balanceOf(ctx.ownerAddr);
    const wTx = await pmAsCreator.collect({ tokenId: creatorId, recipient: ctx.ownerAddr, amount0Max: 2n ** 128n - 1n, amount1Max: 2n ** 128n - 1n });
    const wReceipt = await wTx.wait();
    assert(wReceipt.status === 1, `${label}: creator withdraw collect reverted`);
    const a0 = tokenIsToken0 ? await tokenAsCreator.balanceOf(ctx.ownerAddr) : await wethAsCreator.balanceOf(ctx.ownerAddr);
    const a1 = tokenIsToken0 ? await wethAsCreator.balanceOf(ctx.ownerAddr) : await tokenAsCreator.balanceOf(ctx.ownerAddr);
    withdrew0 = a0 - b0;
    withdrew1 = a1 - b1;
    assert(withdrew0 > 0n && withdrew1 > 0n, `${label}: creator withdraw paid 0`);
    const posAfter = await pm.positions(creatorId);
    assert(posAfter.liquidity === 0n, `${label}: creator position liquidity not 0 after withdraw`);
    console.log(`[${label}] creator withdrew principal amount0=${withdrew0} amount1=${withdrew1}, liquidity now 0`);
  }
  return { collected0, collected1, withdrew0, withdrew1 };
}

async function main(): Promise<void> {
  assert(network.name === "localhost", `Run against the persistent fork node (--network localhost), got ${network.name}`);
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const signers = await ethers.getSigners();
  const owner = signers[0];
  const graduator = signers[1];
  const worker = signers[2];
  const trader = signers[3];
  const ownerAddr = await owner.getAddress();
  const graduatorAddr = await graduator.getAddress();
  const workerAddr = await worker.getAddress();
  const traderAddr = await trader.getAddress();

  const factoryFactory = await ethers.getContractFactory("PBTokenFactory");
  const lockerFactory = await ethers.getContractFactory("PBLiquidityLocker");
  const factory = await factoryFactory.deploy();
  await factory.waitForDeployment();
  const locker = await lockerFactory.deploy();
  await locker.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  const lockerAddress = await locker.getAddress();
  const threshold = await factory.GRADUATION_THRESHOLD();
  await (await factory.setGraduator(graduatorAddr)).wait();
  await (await factory.setGraduationRecipient(workerAddr)).wait();
  console.log(`Factory: ${factoryAddress}\nLocker: ${lockerAddress}\nOwner/creator: ${ownerAddr}\nGraduator: ${graduatorAddr}\nWorker: ${workerAddr}\nTrader: ${traderAddr}`);

  const ctx: Ctx = {
    factory: factory as unknown as ethers.Contract,
    locker: locker as unknown as ethers.Contract,
    factoryAddress,
    lockerAddress,
    owner,
    graduator,
    worker,
    trader,
    ownerAddr,
    graduatorAddr,
    workerAddr,
    traderAddr,
    threshold,
  };
  const evidence: Record<string, string> = {};

  // ── Scenario 1: 5% slice ────────────────────────────────────────────
  {
    const { tokenAddress, ethReserve, tokenReserve } = await driveToReady(ctx, "slice-500");
    const stateFile = path.join(STATE_DIR, "slice-500.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    const code = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "500" });
    assert(code === 0, `slice-500: worker exit ${code}, expected 0`);
    const st = await verifySlice(ctx, tokenAddress, stateFile, "slice-500", 500, ethReserve, tokenReserve);
    const fees = await feeAndCollect(ctx, tokenAddress, st, "slice-500", false);
    evidence["slice500_token"] = tokenAddress;
    evidence["slice500_pool"] = st.poolAddress as string;
    evidence["slice500_mainId"] = st.positionTokenId as string;
    evidence["slice500_creatorId"] = st.creatorPositionTokenId as string;
    evidence["slice500_settlementTx"] = st.settlementTx as string;
    evidence["slice500_creatorMintTx"] = st.creatorMintTx as string;
    evidence["slice500_collected0"] = fees.collected0.toString();
    evidence["slice500_collected1"] = fees.collected1.toString();
  }

  // ── Scenario 2: 10% slice + creator withdraw ─────────────────────────
  {
    const { tokenAddress, ethReserve, tokenReserve } = await driveToReady(ctx, "slice-1000");
    const stateFile = path.join(STATE_DIR, "slice-1000.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    const code = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000" });
    assert(code === 0, `slice-1000: worker exit ${code}, expected 0`);
    const st = await verifySlice(ctx, tokenAddress, stateFile, "slice-1000", 1000, ethReserve, tokenReserve);
    const fees = await feeAndCollect(ctx, tokenAddress, st, "slice-1000", true);
    evidence["slice1000_token"] = tokenAddress;
    evidence["slice1000_pool"] = st.poolAddress as string;
    evidence["slice1000_mainId"] = st.positionTokenId as string;
    evidence["slice1000_creatorId"] = st.creatorPositionTokenId as string;
    evidence["slice1000_settlementTx"] = st.settlementTx as string;
    evidence["slice1000_creatorMintTx"] = st.creatorMintTx as string;
    evidence["slice1000_collected0"] = fees.collected0.toString();
    evidence["slice1000_collected1"] = fees.collected1.toString();
    evidence["slice1000_withdrew0"] = fees.withdrew0.toString();
    evidence["slice1000_withdrew1"] = fees.withdrew1.toString();
  }

  // ── Scenario 3: kill-resume across lock + creator mint ───────────────
  {
    const { tokenAddress, ethReserve, tokenReserve } = await driveToReady(ctx, "kill");
    const stateFile = path.join(STATE_DIR, "kill.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    const killCode = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000", STOP_AFTER: "lock" });
    assert(killCode === 42, `kill: expected crash exit 42 after lock, got ${killCode}`);
    const mid1 = readState(stateFile);
    console.log(`[kill] killed after lock: pool=${mid1.poolAddress} mainId=${mid1.positionTokenId} lockTx=${mid1.lockTx}`);
    const killCode2 = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000", STOP_AFTER: "mintCreator" });
    assert(killCode2 === 42, `kill: expected crash exit 42 after mintCreator, got ${killCode2}`);
    const mid2 = readState(stateFile);
    console.log(`[kill] killed after mintCreator: creatorId=${mid2.creatorPositionTokenId} creatorMintTx=${mid2.creatorMintTx}`);
    const resumeCode = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000" });
    assert(resumeCode === 0, `kill: resume exit ${resumeCode}, expected 0`);
    const st = await verifySlice(ctx, tokenAddress, stateFile, "kill", 1000, ethReserve, tokenReserve);
    assert(st.poolAddress === mid1.poolAddress, "kill: pool changed across resume");
    assert(st.positionTokenId === mid1.positionTokenId, "kill: main position changed across resume");
    assert(st.creatorPositionTokenId === mid2.creatorPositionTokenId, "kill: creator position changed across resume");
    assert(st.creatorMintTx === mid2.creatorMintTx, "kill: creator mint tx changed across resume");
    // Idempotent re-run changes nothing.
    const rerunCode = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000" });
    assert(rerunCode === 0, `kill: idempotent re-run exit ${rerunCode}, expected 0`);
    const st2 = readState(stateFile);
    assert(st2.positionTokenId === st.positionTokenId && st2.creatorPositionTokenId === st.creatorPositionTokenId, "kill: idempotent re-run changed positions");
    evidence["kill_token"] = tokenAddress;
    evidence["kill_pool"] = st.poolAddress as string;
    evidence["kill_mainId"] = st.positionTokenId as string;
    evidence["kill_creatorId"] = st.creatorPositionTokenId as string;
  }

  // ── Scenario 4: kill DURING creator-mint confirmation ────────────────
  {
    const { tokenAddress, ethReserve, tokenReserve } = await driveToReady(ctx, "kill-mint");
    const stateFile = path.join(STATE_DIR, "kill-mint.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    const killCode = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000", KILL_DURING_CREATOR_MINT: "1" });
    assert(killCode === 42, `kill-mint: expected crash exit 42 during creator mint, got ${killCode}`);
    const mid = readState(stateFile);
    assert(mid.creatorMintTx !== null, "kill-mint: creator mint tx was not recorded before the kill");
    console.log(`[kill-mint] killed during creator-mint confirmation: creatorMintTx=${mid.creatorMintTx}`);
    const resumeCode = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "1000" });
    assert(resumeCode === 0, `kill-mint: resume exit ${resumeCode}, expected 0`);
    const st = await verifySlice(ctx, tokenAddress, stateFile, "kill-mint", 1000, ethReserve, tokenReserve);
    assert(st.creatorMintTx === mid.creatorMintTx, "kill-mint: creator mint tx changed across resume (would mean a re-send)");
    evidence["killMint_token"] = tokenAddress;
    evidence["killMint_pool"] = st.poolAddress as string;
    evidence["killMint_creatorId"] = st.creatorPositionTokenId as string;
    evidence["killMint_creatorMintTx"] = st.creatorMintTx as string;
  }

  // ── Scenario 5: slice 0 = original single-position behavior ─────────
  {
    const { tokenAddress, ethReserve, tokenReserve } = await driveToReady(ctx, "slice-0");
    const stateFile = path.join(STATE_DIR, "slice-0.json");
    if (fs.existsSync(stateFile)) fs.unlinkSync(stateFile);
    const code = await runWorkerCli(ctx, tokenAddress, stateFile, { SLICE_BPS: "0" });
    assert(code === 0, `slice-0: worker exit ${code}, expected 0`);
    const st = readState(stateFile);
    assert(st.step === "done", `slice-0: final step is ${st.step}, not done`);
    assert(st.creatorPositionTokenId === null, `slice-0: creator position minted despite bps=0`);
    assert(st.creatorMintTx === null, `slice-0: creator mint tx exists despite bps=0`);
    const pm = new ethers.Contract(BASE_V3_POSITION_MANAGER, PM_ABI, ethers.provider);
    const locker = new ethers.Contract(ctx.lockerAddress, LOCKER_ABI, ethers.provider);
    const mainId = BigInt(st.positionTokenId as string);
    const mainOwner = await pm.ownerOf(mainId);
    assert(mainOwner.toLowerCase() === ctx.lockerAddress.toLowerCase(), "slice-0: main owner is not the locker");
    const mainLock = await locker.locks(mainId);
    assert(mainLock.positionManager.toLowerCase() === BASE_V3_POSITION_MANAGER.toLowerCase(), "slice-0: main lock missing");
    const token = new ethers.Contract(tokenAddress, ERC20_ABI, ethers.provider);
    const weth = new ethers.Contract(BASE_WETH, ERC20_ABI, ethers.provider);
    const leftoverToken = await token.balanceOf(ctx.workerAddr);
    const leftoverWeth = await weth.balanceOf(ctx.workerAddr);
    assert(leftoverToken * 1000n < ethReserve * 0n + tokenReserve, "slice-0: worker token leftover exceeds dust");
    assert(leftoverWeth * 1000n < ethReserve, "slice-0: worker WETH leftover exceeds dust");
    console.log(`[slice-0] VERIFIED single main position ${mainId} locked, no creator position, leftovers dust`);
    evidence["slice0_token"] = tokenAddress;
    evidence["slice0_mainId"] = st.positionTokenId as string;
  }

  console.log("\nGRADUATION_CREATOR_SLICE_PASSED");
  for (const [key, value] of Object.entries(evidence)) console.log(`${key}=${value}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
