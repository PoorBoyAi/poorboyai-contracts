/**
 * PB LaunchPad graduation execution worker — library (W4 + creator slice).
 *
 * Runs the OFF-CHAIN half of graduation for a graduation-ready token:
 *   1. settle   — graduate(token) as graduator (pays ONLY the configured
 *                 graduationRecipient), or owner graduate(token, recipient)
 *                 as an explicit manual fallback;
 *   2. pool     — create the Uniswap V3 pool (token/WETH, fee tier);
 *   3. mint     — mint the MAIN full-range position from the settled
 *                 reserves minus the creator slice;
 *   4. lock     — transfer the main position NFT into PBLiquidityLocker
 *                 (>=180d), exactly as before;
 *   5. mintCreator — mint the CREATOR-SLICE full-range position from the
 *                 slice share of the settled reserves, DIRECTLY to the
 *                 token's factory-recorded creator, UNLOCKED (Rowdy's
 *                 2026-10-30 design change: the creator slice is freed at
 *                 graduation, not locked — the creator can collect its
 *                 swap fees, hold, sell, or withdraw it any time).
 *
 * Slice: creatorSliceBps of the settled reserves (integer basis points,
 * default 1000 = 10%, hard cap 1000). 0 disables the creator mint and
 * restores the original single-position behavior. The slice comes out of
 * the settled reserves at mint time; the 4.2 ETH graduation threshold and
 * the curve fees (1% platform / 0.5% creator) are untouched, and the
 * main position, its 180-day lock, and its lock path are unchanged.
 *
 * RESUME SAFETY (the whole point of this module):
 * - State is persisted to a JSON file ATOMICALLY (tmp file + rename) BEFORE
 *   every step and AFTER every transaction receipt.
 * - Before every step the worker re-checks ON-CHAIN state and skips work that
 *   is already done: graduated? pool exists? position owned? locker holds it?
 * - A transaction hash is recorded BEFORE waiting for its receipt. On resume,
 *   a recorded-but-unconfirmed tx is NEVER re-sent (that would duplicate a
 *   pool/position); the worker polls for its receipt and fails closed if it
 *   never lands, so an operator resolves it by hand instead of doubling it.
 * - A mint that confirmed while the worker was dead is recovered from the
 *   recorded mint tx's own receipt (IncreaseLiquidity event), never from a
 *   range scan and never by re-minting: a range scan over the forked
 *   PositionManager makes the fork node fetch remotely and 429/timeout
 *   under RPC throttling, while a single receipt fetch is local.
 *
 * "Worker key ends at zero" means: after lock, the worker holds none of the
 * settled token reserve and none of the settled WETH (up to dust from V3
 * rounding, reported in the final evidence). Its gas ETH is its own and is
 * untouched by this accounting.
 *
 * SAFETY GUARDS (do not remove without a separate review):
 * - The CLI wrapper refuses any network other than `hardhat` or `localhost`,
 *   so this code cannot settle a real Sepolia/mainnet graduation by accident.
 *   Sepolia rehearsal is a separate, explicitly-enabled step (2026-10-30):
 *   the wrapper allows `base-sepolia` ONLY when FACTORY_ADDRESS equals the
 *   rehearsal variant factory, and V3 addresses are overridable via
 *   RunGraduationOptions (defaults unchanged = Base mainnet addresses).
 *   Revert: delete the wrapper's base-sepolia branch and the three option
 *   fields; default behaviour is then byte-identical to before.
 * - Slippage guard LIVE at 1% (Rowdy 2026-11-07): both mints set amountMin
 *   to 99% of desired via mintAmountMin and pre-flight-simulate with
 *   mint.staticCall before sending; a simulation revert stops the run
 *   before any mint tx is sent (the WETH deposit and approvals already
 *   ran; no position is created and settlement funds are conserved). The
 *   fork acceptance script's 0-min mint is the acceptance path, not the
 *   worker path.
 * - No private key is ever read, printed, or stored by this module. Signers
 *   are supplied by the caller (Hardhat test accounts on forks).
 */

import { ethers } from "ethers";
import * as fs from "fs";
import * as path from "path";

// Base mainnet Uniswap V3 addresses (identical on the Base mainnet fork).
export const BASE_V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
export const BASE_V3_POSITION_MANAGER = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
export const BASE_WETH = "0x4200000000000000000000000000000000000006";
export const DEFAULT_FEE_TIER = 10_000;
/** Slippage tolerance on graduation mints, basis points (Rowdy 2026-11-07: 1%). */
export const SLIPPAGE_TOLERANCE_BPS = 100;
/** Floor of `desired` after the slippage tolerance: 99% of desired, floored; 0 stays 0. */
export function mintAmountMin(desired: bigint): bigint {
  return (desired * (10_000n - BigInt(SLIPPAGE_TOLERANCE_BPS))) / 10_000n;
}
export const DEFAULT_LOCK_DAYS = 365; // >= locker MIN_LOCK_DURATION (180 days)
const MAX_UINT160 = (1n << 160n) - 1n;

export const FACTORY_ABI = [
  "function graduate(address) external",
  "function graduate(address,address) external",
  "function graduator() view returns (address)",
  "function graduationRecipient() view returns (address)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "event Graduated(address indexed tokenAddress,address indexed recipient,uint256 ethAmount,uint256 tokenAmount)",
] as const;

const V3_FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
] as const;

const POSITION_MANAGER_ABI = [
  "function createAndInitializePoolIfNecessary(address token0,address token1,uint24 fee,uint160 sqrtPriceX96) payable returns (address pool)",
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
  "function approve(address to,uint256 tokenId) returns (bool)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event IncreaseLiquidity(uint256 indexed tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
  "event Transfer(address indexed from,address indexed to,uint256 indexed tokenId)",
] as const;

const ERC20_ABI = [
  "function approve(address spender,uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
] as const;

const WETH_ABI = [
  ...ERC20_ABI,
  "function deposit() payable",
] as const;

const LOCKER_ABI = [
  "function locks(uint256 tokenId) view returns (address positionManager,address depositor,uint256 unlockTime)",
  "function lock(address positionManager,uint256 tokenId,uint256 unlockTime)",
  "function unlock(uint256 tokenId,address recipient)",
] as const;

export type WorkerStep = "observe" | "settle" | "pool" | "mint" | "lock" | "mintCreator" | "done";

export interface GraduationState {
  version: number;
  token: string;
  factory: string;
  locker: string;
  positionManager: string;
  feeTier: number;
  worker: string;
  graduator: string;
  recipient: string;
  step: WorkerStep;
  ethAmount: string; // settled ETH reserve (wei, decimal string)
  tokenAmount: string; // settled token reserve (wei, decimal string)
  settlementTx: string | null;
  settlementBlock: number | null;
  poolAddress: string | null;
  poolTx: string | null;
  positionTokenId: string | null;
  mintTx: string | null;
  mintUsed: { amount0: string; amount1: string } | null;
  lockTx: string | null;
  unlockTime: number | null;
  // Creator slice (0 = disabled, single main position as before).
  creatorSliceBps: number;
  creatorAddress: string | null;
  mainEthAmount: string;
  mainTokenAmount: string;
  creatorEthAmount: string;
  creatorTokenAmount: string;
  creatorPositionTokenId: string | null;
  creatorMintTx: string | null;
  creatorMintUsed: { amount0: string; amount1: string } | null;
  leftover: { token: string; weth: string } | null;
  status: string;
  updatedAt: string;
}

export interface RunGraduationOptions {
  /** Ethers provider (fork). */
  provider: ethers.Provider;
  /** Signer that calls graduate(token) — must be the configured graduator. */
  graduatorSigner: ethers.Signer;
  /** Signer that receives the settlement and does pool/mint/lock. */
  workerSigner: ethers.Signer;
  /** Signer for the manual fallback only; required when mode is owner-fallback. */
  ownerSigner?: ethers.Signer;
  factoryAddress: string;
  lockerAddress: string;
  tokenAddress: string;
  statePath: string;
  mode?: "graduator" | "owner-fallback";
  feeTier?: number;
  lockDays?: number;
  /**
   * Creator slice in basis points of the settled reserves (default 1000 =
   * 10%, hard cap 1000). 0 disables the creator mint. The remainder of
   * the settled reserves always goes to the main position, so rounding
   * dust lands in the main position, never in the creator slice.
   */
  creatorSliceBps?: number;
  /**
   * Override for the creator-slice recipient. Default: the token's
   * factory-recorded creator (tokens(token).creator), read in observe.
   */
  creatorAddress?: string;
  /**
   * SEPOLIA REHEARSAL OVERRIDES (flag-gated, reversible; defaults = mainnet).
   * When unset, the Base mainnet V3 addresses above are used exactly as
   * before, so default behaviour is unchanged. The Sepolia rehearsal passes
   * the live Base Sepolia V3 addresses explicitly via the CLI env vars.
   */
  v3FactoryAddress?: string;
  positionManagerAddress?: string;
  wethAddress?: string;
  /**
   * Optional settlement facts supplied by the caller (e.g. a harness that
   * settled the token itself). When the token is already graduated and state
   * was lost, these are used INSTEAD of an on-chain event scan — event scans
   * over historical ranges 429 on throttled fork RPCs, while these facts are
   * exact. The event scan below remains only as a last resort.
   */
  settlementOverride?: {
    ethAmount: bigint;
    tokenAmount: bigint;
    txHash: string;
    block: number;
  };
  /**
   * TEST HOOKS — simulate a crash. stopAfter exits the process (code 42)
   * right after the named step's state is persisted; killDuringSettle /
   * killDuringMint exit right after the tx is SENT, before its receipt is
   * awaited. Never set these outside fork tests.
   */
  stopAfter?: WorkerStep | null;
  killDuringSettle?: boolean;
  killDuringMint?: boolean;
  killDuringCreatorMint?: boolean;
}

function log(msg: string): void {
  console.log(`[graduation-worker] ${msg}`);
}

/** Atomic state write: tmp file + rename, so a kill mid-write never corrupts it. */
export function saveState(statePath: string, state: GraduationState): void {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${statePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({ ...state, updatedAt: new Date().toISOString() }, null, 2));
  fs.renameSync(tmp, statePath);
}

export function loadState(statePath: string): GraduationState | null {
  if (!fs.existsSync(statePath)) return null;
  return JSON.parse(fs.readFileSync(statePath, "utf8")) as GraduationState;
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
  if (price <= 0n || price > MAX_UINT160) throw new Error("Settlement price outside uint160 range");
  return price;
}

async function waitForReceipt(
  provider: ethers.Provider,
  txHash: string,
  label: string,
  timeoutMs = 120_000,
): Promise<ethers.TransactionReceipt> {
  const started = Date.now();
  for (;;) {
    const receipt = await provider.getTransactionReceipt(txHash);
    if (receipt) {
      if (receipt.status !== 1) throw new Error(`${label} tx ${txHash} reverted on-chain`);
      return receipt;
    }
    if (Date.now() - started > timeoutMs) {
      // Fail closed: NEVER re-send. An operator must resolve the pending tx.
      throw new Error(`${label} tx ${txHash} has no receipt after ${timeoutMs}ms; refusing to re-send (would risk a duplicate). Resolve the pending tx by hand, then re-run.`);
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

function resolveProvider(runner: unknown): ethers.Provider {
  const r = runner as { getBlockNumber?: unknown; provider?: unknown };
  if (typeof r?.getBlockNumber === "function") return runner as ethers.Provider;
  if (r?.provider && typeof (r.provider as { getBlockNumber?: unknown }).getBlockNumber === "function") {
    return r.provider as ethers.Provider;
  }
  throw new Error("Cannot resolve a provider from the factory contract runner");
}

/** Recover settlement amounts from the on-chain Graduated event.
 *
 * Walks BACKWARDS one block at a time from head, capped at 5000 blocks.
 * Why single blocks: on a fork, the settlement is always in locally-mined
 * blocks (the tail of the chain); a ranged query spanning remote blocks
 * makes the fork proxy the whole range to the remote RPC and 429s under
 * throttling (observed 2026-10-30 against mainnet.base.org, twice, even
 * with 2000-block chunks + retries). Single local blocks are served
 * locally. A 429 here means we walked off the local tail into remote
 * territory — fail with that explanation instead of hammering the RPC. */
async function recoverSettlementFromEvents(
  factory: ethers.Contract,
  tokenAddress: string,
): Promise<{ ethAmount: bigint; tokenAmount: bigint; txHash: string; block: number }> {
  const provider = resolveProvider((factory as unknown as { runner?: unknown }).runner);
  const latest = await provider.getBlockNumber();
  const filter = factory.filters.Graduated(tokenAddress, null);
  const MAX_WALK = 5_000;
  for (let i = 0; i < MAX_WALK; i++) {
    const block = latest - i;
    if (block < 0) break;
    let events: ethers.Log[];
    try {
      events = await factory.queryFilter(filter, block, block);
    } catch (e) {
      const msg = (e as Error).message ?? "";
      if (msg.includes("429")) {
        throw new Error(
          `Event scan hit RPC rate-limit at block ${block} (walked off the local fork tail into remote blocks). ` +
            `Supply settlementOverride instead of relying on the scan.`,
        );
      }
      throw e;
    }
    if (events.length > 0) {
      const ev = events[events.length - 1];
      const args = ev.args as unknown as { ethAmount: bigint; tokenAmount: bigint };
      return { ethAmount: args.ethAmount, tokenAmount: args.tokenAmount, txHash: ev.transactionHash, block: ev.blockNumber };
    }
  }
  throw new Error(`No Graduated event found for ${tokenAddress} in the last ${MAX_WALK} blocks; cannot recover settlement`);
}

function crashExit(step: string): never {
  log(`SIMULATED CRASH after step ${step} (exit 42)`);
  process.exit(42);
}

export async function runGraduation(opts: RunGraduationOptions): Promise<GraduationState> {
  const feeTier = opts.feeTier ?? DEFAULT_FEE_TIER;
  const lockDays = opts.lockDays ?? DEFAULT_LOCK_DAYS;
  const mode = opts.mode ?? "graduator";
  const creatorSliceBps = opts.creatorSliceBps ?? 1000;
  if (!Number.isInteger(creatorSliceBps) || creatorSliceBps < 0 || creatorSliceBps > 1000) {
    throw new Error(`creatorSliceBps must be an integer in [0, 1000]; got ${creatorSliceBps}`);
  }
  if (opts.creatorAddress !== undefined && opts.creatorAddress === ethers.ZeroAddress) {
    throw new Error("creatorAddress override must not be the zero address");
  }
  const workerAddress = await opts.workerSigner.getAddress();
  const graduatorAddress = await opts.graduatorSigner.getAddress();
  // Sepolia rehearsal overrides; default = existing mainnet addresses.
  const v3FactoryAddress = opts.v3FactoryAddress ?? BASE_V3_FACTORY;
  const positionManagerAddress = opts.positionManagerAddress ?? BASE_V3_POSITION_MANAGER;
  const wethAddress = opts.wethAddress ?? BASE_WETH;

  const factory = new ethers.Contract(opts.factoryAddress, FACTORY_ABI, opts.provider);
  const factoryAsGraduator = factory.connect(opts.graduatorSigner);
  const factoryAsOwner = opts.ownerSigner ? factory.connect(opts.ownerSigner) : null;
  const v3Factory = new ethers.Contract(v3FactoryAddress, V3_FACTORY_ABI, opts.provider);
  const pm = new ethers.Contract(positionManagerAddress, POSITION_MANAGER_ABI, opts.provider);
  const pmAsWorker = pm.connect(opts.workerSigner);
  const locker = new ethers.Contract(opts.lockerAddress, LOCKER_ABI, opts.provider);
  const lockerAsWorker = locker.connect(opts.workerSigner);
  const token = new ethers.Contract(opts.tokenAddress, ERC20_ABI, opts.provider);
  const tokenAsWorker = token.connect(opts.workerSigner);
  const weth = new ethers.Contract(wethAddress, WETH_ABI, opts.provider);
  const wethAsWorker = weth.connect(opts.workerSigner);

  let state = loadState(opts.statePath);
  if (state) {
    if (state.token.toLowerCase() !== opts.tokenAddress.toLowerCase()) {
      throw new Error(`State file is for token ${state.token}, not ${opts.tokenAddress}; refusing to mix tokens`);
    }
    // Normalize pre-slice state files (W4-era runs): creator fields did
    // not exist. Splits are deterministic from totals + bps, so filling
    // them in here is resume-safe.
    if (state.creatorSliceBps === undefined) state.creatorSliceBps = creatorSliceBps;
    if (state.creatorAddress === undefined) state.creatorAddress = opts.creatorAddress ?? null;
    if (state.mainEthAmount === undefined) state.mainEthAmount = "0";
    if (state.mainTokenAmount === undefined) state.mainTokenAmount = "0";
    if (state.creatorEthAmount === undefined) state.creatorEthAmount = "0";
    if (state.creatorTokenAmount === undefined) state.creatorTokenAmount = "0";
    if (state.creatorPositionTokenId === undefined) state.creatorPositionTokenId = null;
    if (state.creatorMintTx === undefined) state.creatorMintTx = null;
    if (state.creatorMintUsed === undefined) state.creatorMintUsed = null;
    if (state.creatorSliceBps !== creatorSliceBps) {
      throw new Error(`State file was started with creatorSliceBps=${state.creatorSliceBps}, not ${creatorSliceBps}; refusing to change the slice mid-run`);
    }
    log(`Resuming from state file: step=${state.step}`);
  } else {
    state = {
      version: 1,
      token: opts.tokenAddress,
      factory: opts.factoryAddress,
      locker: opts.lockerAddress,
      positionManager: positionManagerAddress,
      feeTier,
      worker: workerAddress,
      graduator: graduatorAddress,
      recipient: "",
      step: "observe",
      ethAmount: "0",
      tokenAmount: "0",
      settlementTx: null,
      settlementBlock: null,
      poolAddress: null,
      poolTx: null,
      positionTokenId: null,
      mintTx: null,
      mintUsed: null,
      lockTx: null,
      unlockTime: null,
      creatorSliceBps,
      creatorAddress: opts.creatorAddress ?? null,
      mainEthAmount: "0",
      mainTokenAmount: "0",
      creatorEthAmount: "0",
      creatorTokenAmount: "0",
      creatorPositionTokenId: null,
      creatorMintTx: null,
      creatorMintUsed: null,
      leftover: null,
      status: "started",
      updatedAt: new Date().toISOString(),
    };
    saveState(opts.statePath, state);
  }

  const maybeCrash = (step: WorkerStep): void => {
    if (opts.stopAfter === step) crashExit(step);
  };

  // ── Step 0: observe ──────────────────────────────────────────────────
  if (state.step === "observe") {
    const info = await factory.tokens(opts.tokenAddress);
    const configuredRecipient = await factory.graduationRecipient();
    state.recipient = configuredRecipient;
    // Creator-slice recipient: explicit override wins, else the token's
    // factory-recorded creator. Resolved here, before any mint, so the
    // creator mint can never pay the wrong address.
    if (opts.creatorAddress !== undefined) {
      state.creatorAddress = opts.creatorAddress;
    } else if (info.creator && info.creator !== ethers.ZeroAddress) {
      state.creatorAddress = info.creator;
    }
    if (state.creatorSliceBps > 0 && !state.creatorAddress) {
      throw new Error("Cannot mint a creator slice: token has no factory-recorded creator and no creatorAddress override was given");
    }
    log(`Creator slice: ${state.creatorSliceBps} bps to ${state.creatorAddress ?? "(disabled)"}`);
    if (!info.graduationReady && !info.graduated) {
      throw new Error(`Token ${opts.tokenAddress} is not graduation-ready (graduationReady=false, graduated=false); refusing to act`);
    }
    if (info.graduated) {
      // State was lost after settlement, or this is a re-run: recover amounts.
      // Prefer caller-supplied facts (exact, no RPC scan); fall back to the
      // bounded backwards event walk.
      if (opts.settlementOverride) {
        const o = opts.settlementOverride;
        state.ethAmount = o.ethAmount.toString();
        state.tokenAmount = o.tokenAmount.toString();
        state.settlementTx = o.txHash;
        state.settlementBlock = o.block;
        log(`Token already graduated; using caller-supplied settlement ${o.ethAmount} wei + ${o.tokenAmount} tokens (tx ${o.txHash})`);
      } else {
        const rec = await recoverSettlementFromEvents(factory, opts.tokenAddress);
        state.ethAmount = rec.ethAmount.toString();
        state.tokenAmount = rec.tokenAmount.toString();
        state.settlementTx = rec.txHash;
        state.settlementBlock = rec.block;
        log(`Token already graduated; recovered settlement ${rec.ethAmount} wei + ${rec.tokenAmount} tokens from Graduated event ${rec.txHash}`);
      }
    } else {
      state.ethAmount = info.ethReserve.toString();
      state.tokenAmount = info.tokenReserve.toString();
      log(`Token graduation-ready: ethReserve=${info.ethReserve}, tokenReserve=${info.tokenReserve}`);
    }
    state.step = "settle";
    state.status = "observed";
    saveState(opts.statePath, state);
    maybeCrash("observe");
  }

  // ── Step 1: settle ───────────────────────────────────────────────────
  if (state.step === "settle") {
    const info = await factory.tokens(opts.tokenAddress);
    if (info.graduated) {
      // Already settled (previous run settled, then died before persisting).
      if (!state.settlementTx) {
        if (opts.settlementOverride) {
          const o = opts.settlementOverride;
          state.ethAmount = o.ethAmount.toString();
          state.tokenAmount = o.tokenAmount.toString();
          state.settlementTx = o.txHash;
          state.settlementBlock = o.block;
        } else {
          const rec = await recoverSettlementFromEvents(factory, opts.tokenAddress);
          state.ethAmount = rec.ethAmount.toString();
          state.tokenAmount = rec.tokenAmount.toString();
          state.settlementTx = rec.txHash;
          state.settlementBlock = rec.block;
        }
      }
      log(`Settlement already on-chain (${state.settlementTx}); skipping re-settle`);
    } else {
      if (mode === "graduator") {
        const configuredRecipient = await factory.graduationRecipient();
        if (configuredRecipient.toLowerCase() !== workerAddress.toLowerCase()) {
          throw new Error(`Refusing graduator settle: configured recipient ${configuredRecipient} is not the worker ${workerAddress}; settling would strand funds under another key`);
        }
        if (!state.settlementTx) {
          const tx = await (factoryAsGraduator as ethers.Contract)["graduate(address)"](opts.tokenAddress);
          state.settlementTx = tx.hash;
          state.status = "settle-sent";
          saveState(opts.statePath, state);
          log(`Settlement tx sent: ${tx.hash}`);
          if (opts.killDuringSettle) crashExit("settle-sent");
          const receipt = await tx.wait();
          if (receipt.status !== 1) throw new Error(`Settlement tx ${tx.hash} reverted`);
          state.settlementBlock = receipt.blockNumber;
        } else {
          // Resume after a kill during confirmation wait: never re-send.
          log(`Settlement tx already sent (${state.settlementTx}); polling for its receipt, never re-sending`);
          const receipt = await waitForReceipt(opts.provider, state.settlementTx, "Settlement");
          state.settlementBlock = receipt.blockNumber;
        }
      } else {
        if (!factoryAsOwner) throw new Error("owner-fallback mode requires ownerSigner");
        if (!state.settlementTx) {
          const tx = await (factoryAsOwner as ethers.Contract)["graduate(address,address)"](
            opts.tokenAddress,
            workerAddress,
          );
          state.settlementTx = tx.hash;
          state.status = "settle-sent";
          saveState(opts.statePath, state);
          log(`Owner-fallback settlement tx sent: ${tx.hash}`);
          const receipt = await tx.wait();
          if (receipt.status !== 1) throw new Error(`Owner-fallback settlement tx ${tx.hash} reverted`);
          state.settlementBlock = receipt.blockNumber;
        } else {
          const receipt = await waitForReceipt(opts.provider, state.settlementTx, "Owner-fallback settlement");
          state.settlementBlock = receipt.blockNumber;
        }
      }
      const after = await factory.tokens(opts.tokenAddress);
      if (!after.graduated) throw new Error("Settlement tx confirmed but token still not graduated");
      // Amounts stay as observed pre-settle: _graduate transfers exactly the
      // reserves read in observe, so no event re-read is needed here (and a
      // 0→latest event scan 429s on forks — see recoverSettlementFromEvents).
    }
    state.step = "pool";
    state.status = "settled";
    saveState(opts.statePath, state);
    maybeCrash("settle");
  }

  const ethAmount = BigInt(state.ethAmount);
  const tokenAmount = BigInt(state.tokenAmount);
  if (ethAmount <= 0n || tokenAmount <= 0n) throw new Error("Settlement amounts missing or zero; cannot build a pool");

  // Slice split (deterministic from totals + bps, so resume-safe): the
  // creator share floors, and the remainder goes to the main position, so
  // rounding dust lands in the locked main position, never in the slice.
  const sliceBps = BigInt(state.creatorSliceBps);
  const creatorEthAmount = (ethAmount * sliceBps) / 10_000n;
  const creatorTokenAmount = (tokenAmount * sliceBps) / 10_000n;
  const mainEthAmount = ethAmount - creatorEthAmount;
  const mainTokenAmount = tokenAmount - creatorTokenAmount;
  state.mainEthAmount = mainEthAmount.toString();
  state.mainTokenAmount = mainTokenAmount.toString();
  state.creatorEthAmount = creatorEthAmount.toString();
  state.creatorTokenAmount = creatorTokenAmount.toString();

  const tokenIsToken0 = opts.tokenAddress.toLowerCase() < wethAddress.toLowerCase();
  const token0 = tokenIsToken0 ? opts.tokenAddress : wethAddress;
  const token1 = tokenIsToken0 ? wethAddress : opts.tokenAddress;
  const mainAmount0 = tokenIsToken0 ? mainTokenAmount : mainEthAmount;
  const mainAmount1 = tokenIsToken0 ? mainEthAmount : mainTokenAmount;
  const creatorAmount0 = tokenIsToken0 ? creatorTokenAmount : creatorEthAmount;
  const creatorAmount1 = tokenIsToken0 ? creatorEthAmount : creatorTokenAmount;

  // ── Step 2: pool ─────────────────────────────────────────────────────
  if (state.step === "pool") {
    const existing = await v3Factory.getPool(token0, token1, feeTier);
    if (existing !== ethers.ZeroAddress) {
      state.poolAddress = existing;
      log(`Pool already exists (${existing}); skipping creation — no duplicate pool`);
    } else {
      const sqrtPrice = sqrtPriceX96(opts.tokenAddress, wethAddress, ethAmount, tokenAmount);
      const tx = await (pmAsWorker as ethers.Contract).createAndInitializePoolIfNecessary(token0, token1, feeTier, sqrtPrice);
      state.poolTx = tx.hash;
      state.status = "pool-sent";
      saveState(opts.statePath, state);
      log(`Pool creation tx sent: ${tx.hash}`);
      const receipt = await tx.wait();
      if (receipt.status !== 1) throw new Error(`Pool creation tx ${tx.hash} reverted`);
      const created = await v3Factory.getPool(token0, token1, feeTier);
      if (created === ethers.ZeroAddress) throw new Error("Pool creation confirmed but getPool still returns zero");
      state.poolAddress = created;
      log(`Pool created: ${created}`);
    }
    state.step = "mint";
    state.status = "pool-ready";
    saveState(opts.statePath, state);
    maybeCrash("pool");
  }

  // ── Step 3: mint ─────────────────────────────────────────────────────
  if (state.step === "mint") {
    let tokenId: bigint | null = null;
    if (state.positionTokenId) {
      tokenId = BigInt(state.positionTokenId);
      const owner = await pm.ownerOf(tokenId);
      if (owner.toLowerCase() !== workerAddress.toLowerCase()) {
        throw new Error(`Persisted position ${tokenId} is owned by ${owner}, not the worker; refusing to proceed (custody unclear)`);
      }
      log(`Position ${tokenId} already owned by worker; skipping mint — no duplicate position`);
    } else if (state.mintTx) {
      // Killed during mint confirmation: the mint tx hash was recorded
      // BEFORE waiting, so recover the tokenId from THAT receipt's
      // IncreaseLiquidity event. No range scan: a range scan over the
      // forked PositionManager makes the fork node fetch remotely and
      // 429/timeout under throttling (observed 2026-10-30, twice), while
      // a single receipt fetch is local. A mint tx can only exist if
      // mintTx is set, so no scan is ever needed when it is null.
      log(`Mint tx already sent (${state.mintTx}); recovering its tokenId from the receipt, never re-minting`);
      const receipt = await waitForReceipt(opts.provider, state.mintTx, "Mint");
      const parsed = receipt.logs.flatMap((l) => {
        try {
          const p = pm.interface.parseLog(l);
          return p && p.name === "IncreaseLiquidity" ? [p] : [];
        } catch {
          return [];
        }
      });
      if (parsed.length === 0) throw new Error(`Mint tx ${state.mintTx} confirmed but no IncreaseLiquidity event found`);
      const args = parsed[0].args as unknown as { tokenId: bigint; amount0: bigint; amount1: bigint };
      tokenId = args.tokenId;
      state.positionTokenId = tokenId.toString();
      state.mintUsed = { amount0: args.amount0.toString(), amount1: args.amount1.toString() };
      state.status = "mint-recovered";
      saveState(opts.statePath, state);
      const owner = await pm.ownerOf(tokenId);
      if (owner.toLowerCase() !== workerAddress.toLowerCase()) {
        throw new Error(`Recovered position ${tokenId} is owned by ${owner}, not the worker; refusing to proceed`);
      }
      log(`Recovered minted position ${tokenId} from mint receipt; skipping re-mint — no duplicate position`);
    }
    if (tokenId === null) {
      // Fresh MAIN mint: no mint tx was ever sent (mintTx null proves it),
      // so no prior main position can exist for this token from this worker.
      // Main mint uses the settled reserves MINUS the creator slice.
      const wethBal = await weth.balanceOf(workerAddress);
      if (wethBal < mainEthAmount) {
        log(`Wrapping ${mainEthAmount - wethBal} wei of settlement ETH into WETH for the main mint`);
        const depTx = await (wethAsWorker as ethers.Contract).deposit({ value: mainEthAmount - wethBal });
        const depReceipt = await depTx.wait();
        if (depReceipt.status !== 1) throw new Error("WETH deposit reverted");
      }
      const tokBal = await token.balanceOf(workerAddress);
      if (tokBal < mainTokenAmount) {
        throw new Error(`Worker holds ${tokBal} tokens but the main mint needs ${mainTokenAmount}; settlement funds missing, refusing to mint`);
      }
      await (await (tokenAsWorker as ethers.Contract).approve(positionManagerAddress, mainTokenAmount)).wait();
      await (await (wethAsWorker as ethers.Contract).approve(positionManagerAddress, mainEthAmount)).wait();
      const latest = await opts.provider.getBlock("latest");
      const deadline = (latest?.timestamp ?? Math.floor(Date.now() / 1_000)) + 1_800;
      const mintParams = {
        token0,
        token1,
        fee: feeTier,
        tickLower: -887200,
        tickUpper: 887200,
        amount0Desired: mainAmount0,
        amount1Desired: mainAmount1,
        amount0Min: mintAmountMin(mainAmount0),
        amount1Min: mintAmountMin(mainAmount1),
        recipient: workerAddress,
        deadline,
      };
      // SLIPPAGE GUARD (1%, Rowdy 2026-11-07): simulate the mint before
      // sending. A revert here means the pool price moved >1% from the
      // settled price — stop cleanly: no mint tx is sent (deposit and
      // approvals already ran), state stays at step "mint" and a later
      // re-run retries cleanly.
      // pmAsWorker (signer-connected) is deliberate: the simulation must
      // run as the worker, whose approvals/balances fund the mint — the
      // provider-only pm would simulate from the zero address.
      try {
        await (pmAsWorker as ethers.Contract).mint.staticCall(mintParams);
      } catch (e) {
        const reason = (e as Error).message ?? String(e);
        throw new Error(
          `Slippage guard: main mint simulation reverted — desired amount0=${mainAmount0} amount1=${mainAmount1}, ` +
            `minimums (99%) amount0Min=${mintAmountMin(mainAmount0)} amount1Min=${mintAmountMin(mainAmount1)}; ` +
            `underlying revert: ${reason}`,
        );
      }
      const tx = await (pmAsWorker as ethers.Contract).mint(mintParams);
      state.mintTx = tx.hash;
      state.status = "mint-sent";
      saveState(opts.statePath, state);
      log(`Mint tx sent: ${tx.hash}`);
      if (opts.killDuringMint) crashExit("mint-sent");
      const receipt = await tx.wait();
      if (receipt.status !== 1) throw new Error(`Mint tx ${tx.hash} reverted`);
      const parsed = receipt.logs.flatMap((l) => {
        try {
          const p = pm.interface.parseLog(l);
          return p && p.name === "IncreaseLiquidity" ? [p] : [];
        } catch {
          return [];
        }
      });
      if (parsed.length === 0) throw new Error("Mint confirmed but no IncreaseLiquidity event found");
      const args = parsed[0].args as unknown as { tokenId: bigint; amount0: bigint; amount1: bigint };
      tokenId = args.tokenId;
      state.positionTokenId = tokenId.toString();
      state.mintUsed = { amount0: args.amount0.toString(), amount1: args.amount1.toString() };
      state.status = "minted";
      saveState(opts.statePath, state);
      log(`Main position minted: tokenId=${tokenId}, used amount0=${args.amount0}, amount1=${args.amount1}`);
    }
    state.step = "lock";
    state.status = state.status === "minted" || state.status === "mint-recovered" ? state.status : "mint-ready";
    saveState(opts.statePath, state);
    maybeCrash("mint");
  }

  // ── Step 4: lock ─────────────────────────────────────────────────────
  if (state.step === "lock") {
    const tokenId = BigInt(state.positionTokenId as string);
    const existing = await locker.locks(tokenId);
    if (existing.positionManager !== ethers.ZeroAddress) {
      if (existing.positionManager.toLowerCase() !== positionManagerAddress.toLowerCase()) {
        throw new Error(`Position ${tokenId} is locked under an unexpected manager ${existing.positionManager}`);
      }
      state.unlockTime = Number(existing.unlockTime);
      log(`Position ${tokenId} already locked (unlock ${existing.unlockTime}); skipping re-lock`);
    } else {
      const owner = await pm.ownerOf(tokenId);
      if (owner.toLowerCase() !== workerAddress.toLowerCase()) {
        throw new Error(`Position ${tokenId} owned by ${owner}, not the worker; cannot lock it`);
      }
      const latest = await opts.provider.getBlock("latest");
      // LIVE-CHAIN BUFFER (2026-10-30 Sepolia rehearsal): the locker
      // requires unlockTime >= lock-block.timestamp + MIN_LOCK_DURATION
      // (exactly 180d). Computing exactly latest + 180d reverts on a live
      // chain, because the approve tx + lock tx mine in LATER blocks whose
      // timestamps are seconds past `latest` (observed: first Sepolia
      // lock reverted with "lock below minimum duration", no tx spent).
      // On a fork the lock mines in the same instant, so the exact value
      // passed there and masked this. +3600s keeps the lock >=180d (the
      // verified criterion) with ample margin for live block drift.
      const unlockTime = (latest?.timestamp ?? Math.floor(Date.now() / 1_000)) + lockDays * 24 * 60 * 60 + 3600;
      state.unlockTime = unlockTime;
      state.status = "lock-prepared";
      saveState(opts.statePath, state);
      await (await (pmAsWorker as ethers.Contract).approve(opts.lockerAddress, tokenId)).wait();
      const tx = await (lockerAsWorker as ethers.Contract).lock(positionManagerAddress, tokenId, unlockTime);
      state.lockTx = tx.hash;
      state.status = "lock-sent";
      saveState(opts.statePath, state);
      log(`Lock tx sent: ${tx.hash} (unlockTime=${unlockTime})`);
      const receipt = await tx.wait();
      if (receipt.status !== 1) throw new Error(`Lock tx ${tx.hash} reverted`);
      const after = await locker.locks(tokenId);
      if (after.positionManager === ethers.ZeroAddress) throw new Error("Lock confirmed but locker has no record");
      log(`Position ${tokenId} locked; unlock at ${after.unlockTime}`);
    }
    // Main-position custody verification: locker owns the main NFT.
    const mainOwner = await pm.ownerOf(BigInt(state.positionTokenId as string));
    if (mainOwner.toLowerCase() !== opts.lockerAddress.toLowerCase()) {
      throw new Error(`Main lock check failed: main position owner is ${mainOwner}, not the locker`);
    }
    if (state.creatorSliceBps === 0) {
      // Slice disabled: original single-position behavior — worker holds no
      // settled token/WETH beyond dust, then done.
      const leftoverToken = await token.balanceOf(workerAddress);
      const leftoverWeth = await weth.balanceOf(workerAddress);
      state.leftover = { token: leftoverToken.toString(), weth: leftoverWeth.toString() };
      state.step = "done";
      state.status = "done";
      saveState(opts.statePath, state);
      log(`DONE (no creator slice). Leftover worker balances: token=${leftoverToken}, WETH=${leftoverWeth} (settled ${tokenAmount} / ${ethAmount})`);
    } else {
      state.step = "mintCreator";
      state.status = "main-locked";
      saveState(opts.statePath, state);
      log(`Main position locked; moving to creator-slice mint (${state.creatorSliceBps} bps to ${state.creatorAddress})`);
    }
    maybeCrash("lock");
  }

  // ── Step 5: mintCreator ──────────────────────────────────────────────
  // FREED creator slice (Rowdy 2026-10-30): minted DIRECTLY to the token's
  // factory-recorded creator, unlocked. The creator owns the NFT from this
  // tx onward and can collect its swap fees, hold, transfer, decrease
  // liquidity, or burn it any time. No locker record, no lock step, no
  // collect proxy — the locker is untouched by the slice.
  // Resume safety mirrors the main mint: a recorded position is verified
  // against the CREATOR (not the worker); a recorded-but-unconfirmed mint
  // tx is recovered from its own receipt, never re-sent.
  if (state.step === "mintCreator") {
    if (state.creatorSliceBps === 0) {
      state.step = "done";
      state.status = "done";
      saveState(opts.statePath, state);
    } else {
      let creatorAddress = state.creatorAddress;
      if (!creatorAddress) {
        const info = await factory.tokens(opts.tokenAddress);
        if (opts.creatorAddress !== undefined) creatorAddress = opts.creatorAddress;
        else if (info.creator && info.creator !== ethers.ZeroAddress) creatorAddress = info.creator;
        if (!creatorAddress) throw new Error("Cannot mint a creator slice: no creator address recorded or on-chain");
        state.creatorAddress = creatorAddress;
        saveState(opts.statePath, state);
      }
      let creatorTokenId: bigint | null = null;
      if (state.creatorPositionTokenId) {
        creatorTokenId = BigInt(state.creatorPositionTokenId);
        const owner = await pm.ownerOf(creatorTokenId);
        if (owner.toLowerCase() !== creatorAddress.toLowerCase()) {
          throw new Error(`Persisted creator position ${creatorTokenId} is owned by ${owner}, not the creator ${creatorAddress}; refusing to proceed (custody unclear)`);
        }
        log(`Creator position ${creatorTokenId} already owned by creator; skipping creator mint — no duplicate position`);
      } else if (state.creatorMintTx) {
        log(`Creator mint tx already sent (${state.creatorMintTx}); recovering its tokenId from the receipt, never re-minting`);
        const receipt = await waitForReceipt(opts.provider, state.creatorMintTx, "Creator mint");
        const parsed = receipt.logs.flatMap((l) => {
          try {
            const p = pm.interface.parseLog(l);
            return p && p.name === "IncreaseLiquidity" ? [p] : [];
          } catch {
            return [];
          }
        });
        if (parsed.length === 0) throw new Error(`Creator mint tx ${state.creatorMintTx} confirmed but no IncreaseLiquidity event found`);
        const args = parsed[0].args as unknown as { tokenId: bigint; amount0: bigint; amount1: bigint };
        creatorTokenId = args.tokenId;
        state.creatorPositionTokenId = creatorTokenId.toString();
        state.creatorMintUsed = { amount0: args.amount0.toString(), amount1: args.amount1.toString() };
        state.status = "creator-mint-recovered";
        saveState(opts.statePath, state);
        const owner = await pm.ownerOf(creatorTokenId);
        if (owner.toLowerCase() !== creatorAddress.toLowerCase()) {
          throw new Error(`Recovered creator position ${creatorTokenId} is owned by ${owner}, not the creator; refusing to proceed`);
        }
        log(`Recovered creator position ${creatorTokenId} from mint receipt; skipping re-mint — no duplicate position`);
      }
      if (creatorTokenId === null) {
        // Fresh creator mint: no creator mint tx was ever sent, so no prior
        // creator position can exist for this token from this worker.
        const wethBal = await weth.balanceOf(workerAddress);
        if (wethBal < creatorEthAmount) {
          log(`Wrapping ${creatorEthAmount - wethBal} wei of settlement ETH into WETH for the creator mint`);
          const depTx = await (wethAsWorker as ethers.Contract).deposit({ value: creatorEthAmount - wethBal });
          const depReceipt = await depTx.wait();
          if (depReceipt.status !== 1) throw new Error("WETH deposit reverted");
        }
        const tokBal = await token.balanceOf(workerAddress);
        if (tokBal < creatorTokenAmount) {
          throw new Error(`Worker holds ${tokBal} tokens but the creator mint needs ${creatorTokenAmount}; settlement funds missing, refusing to mint`);
        }
        await (await (tokenAsWorker as ethers.Contract).approve(positionManagerAddress, creatorTokenAmount)).wait();
        await (await (wethAsWorker as ethers.Contract).approve(positionManagerAddress, creatorEthAmount)).wait();
        const latest = await opts.provider.getBlock("latest");
        const deadline = (latest?.timestamp ?? Math.floor(Date.now() / 1_000)) + 1_800;
        const creatorMintParams = {
          token0,
          token1,
          fee: feeTier,
          tickLower: -887200,
          tickUpper: 887200,
          amount0Desired: creatorAmount0,
          amount1Desired: creatorAmount1,
          amount0Min: mintAmountMin(creatorAmount0),
          amount1Min: mintAmountMin(creatorAmount1),
          recipient: creatorAddress,
          deadline,
        };
        // SLIPPAGE GUARD (1%, Rowdy 2026-11-07): same pre-flight simulation
        // as the main mint — a revert stops the run before any mint tx is
        // sent; state stays at step "mintCreator" and a re-run retries cleanly.
        try {
          await (pmAsWorker as ethers.Contract).mint.staticCall(creatorMintParams);
        } catch (e) {
          const reason = (e as Error).message ?? String(e);
          throw new Error(
            `Slippage guard: creator mint simulation reverted — desired amount0=${creatorAmount0} amount1=${creatorAmount1}, ` +
              `minimums (99%) amount0Min=${mintAmountMin(creatorAmount0)} amount1Min=${mintAmountMin(creatorAmount1)}; ` +
              `underlying revert: ${reason}`,
          );
        }
        const tx = await (pmAsWorker as ethers.Contract).mint(creatorMintParams);
        state.creatorMintTx = tx.hash;
        state.status = "creator-mint-sent";
        saveState(opts.statePath, state);
        log(`Creator mint tx sent: ${tx.hash} (recipient=${creatorAddress})`);
        if (opts.killDuringCreatorMint) crashExit("creator-mint-sent");
        const receipt = await tx.wait();
        if (receipt.status !== 1) throw new Error(`Creator mint tx ${tx.hash} reverted`);
        const parsed = receipt.logs.flatMap((l) => {
          try {
            const p = pm.interface.parseLog(l);
            return p && p.name === "IncreaseLiquidity" ? [p] : [];
          } catch {
            return [];
          }
        });
        if (parsed.length === 0) throw new Error("Creator mint confirmed but no IncreaseLiquidity event found");
        const args = parsed[0].args as unknown as { tokenId: bigint; amount0: bigint; amount1: bigint };
        creatorTokenId = args.tokenId;
        state.creatorPositionTokenId = creatorTokenId.toString();
        state.creatorMintUsed = { amount0: args.amount0.toString(), amount1: args.amount1.toString() };
        state.status = "creator-minted";
        saveState(opts.statePath, state);
        log(`Creator position minted: tokenId=${creatorTokenId}, used amount0=${args.amount0}, amount1=${args.amount1}`);
      }
      maybeCrash("mintCreator");
      // Final custody verification: locker owns the MAIN NFT, creator owns
      // the CREATOR NFT, worker holds no settled token/WETH beyond dust.
      const finalMainOwner = await pm.ownerOf(BigInt(state.positionTokenId as string));
      if (finalMainOwner.toLowerCase() !== opts.lockerAddress.toLowerCase()) {
        throw new Error(`Final check failed: main position owner is ${finalMainOwner}, not the locker`);
      }
      const finalCreatorOwner = await pm.ownerOf(BigInt(state.creatorPositionTokenId as string));
      if (finalCreatorOwner.toLowerCase() !== creatorAddress.toLowerCase()) {
        throw new Error(`Final check failed: creator position owner is ${finalCreatorOwner}, not the creator ${creatorAddress}`);
      }
      const leftoverToken = await token.balanceOf(workerAddress);
      const leftoverWeth = await weth.balanceOf(workerAddress);
      state.leftover = { token: leftoverToken.toString(), weth: leftoverWeth.toString() };
      state.step = "done";
      state.status = "done";
      saveState(opts.statePath, state);
      log(`DONE. Main=${state.positionTokenId} (locked), creator=${state.creatorPositionTokenId} (freed to ${creatorAddress}). Leftover worker balances: token=${leftoverToken}, WETH=${leftoverWeth} (settled ${tokenAmount} / ${ethAmount})`);
    }
  }

  return state;
}
