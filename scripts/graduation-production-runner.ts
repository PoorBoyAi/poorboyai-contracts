/**
 * PB LaunchPad production graduation runner (NEW; parked DISARMED).
 *
 * This wrapper reuses the proven, resumable pipeline in
 * graduation-worker-lib.ts. The older graduation-worker.ts is unchanged and
 * remains fork/Sepolia-rehearsal-only.
 *
 * Operating modes
 *   - Default: DRY RUN. Reads live chain state and emits a JSON report. It
 *     never calls runGraduation and never broadcasts.
 *   - Sepolia rehearsal execute: GRADUATION_EXECUTE=1 on --network
 *     base-sepolia, using only the rehearsal variant factory and the known
 *     rehearsal deployer for owner/graduator/recipient.
 *   - Base mainnet execute: deliberately requires four independent switches:
 *       1. --network base
 *       2. GRADUATION_EXECUTE=1
 *       3. GRADUATION_RUNNER_ARMED=1
 *       4. the coin's registry entry has enabled=true
 *     It also requires BASE_MAINNET_RPC_URL (a dedicated RPC supplied by the
 *     operator at enablement), LP_COLD_OWNER_MNEMONIC, LP_GRADUATOR_PRIVATE_KEY,
 *     and LP_RECIPIENT_PRIVATE_KEY in the process environment.
 *
 * Mainnet signer gate: LP_COLD_OWNER_MNEMONIC is derived locally and must
 * equal the cold owner 0x82a7...06ad, and that address must equal the live
 * factory owner, BEFORE runGraduation is called. Graduator and recipient
 * wallets are likewise derived locally and must equal the live factory's
 * configured graduator and graduationRecipient. No secret is printed or
 * persisted by this script.
 *
 * A per-coin registry supplies lockDays, feeTier, creatorSliceBps, and the
 * enabled flag. The factory has no lock-duration field, so a missing registry
 * entry is a hard refusal rather than a guessed default. The live locker
 * MIN_LOCK_DURATION is read and enforced on every run.
 */
import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";
import { loadState, runGraduation } from "./graduation-worker-lib";
import {
  BASE_MAINNET_PROFILE,
  BASE_SEPOLIA_REHEARSAL_PROFILE,
  assertDerivedColdOwner,
  findCoinConfig,
  loadCoinRegistry,
  requireAddress,
  sameAddress,
  validateCoinConfig,
  type CoinGraduationConfig,
  type GraduationProfile,
} from "./graduation-production-config";

const FACTORY_ABI = [
  "function owner() view returns (address)",
  "function graduator() view returns (address)",
  "function graduationRecipient() view returns (address)",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
] as const;

const LOCKER_ABI = [
  "function MIN_LOCK_DURATION() view returns (uint256)",
  "function locks(uint256) view returns (address positionManager,address depositor,uint256 unlockTime)",
] as const;

const V3_FACTORY_ABI = [
  "function getPool(address tokenA,address tokenB,uint24 fee) view returns (address)",
] as const;

const POSITION_MANAGER_ABI = [
  "function ownerOf(uint256 tokenId) view returns (address)",
] as const;

interface RunnerReport {
  kind: "pb-graduation-production-runner";
  version: 1;
  generatedAt: string;
  profile: string;
  network: string;
  chainId: number;
  executeRequested: boolean;
  mainnetArmed: boolean;
  action: "dry_run_not_ready" | "dry_run_ready" | "already_graduated" | "already_completed" | "completed";
  token: string;
  factory: string;
  locker: string;
  coinConfig: CoinGraduationConfig;
  chain: Record<string, unknown>;
  signerGate: Record<string, string>;
  wouldDo: string[];
  stateFile: string;
  graduationState?: Record<string, unknown> | null;
  verification?: Record<string, unknown>;
}

function env(name: string): string {
  return process.env[name] ?? "";
}

function defaultRegistryPath(): string {
  return path.join(process.cwd(), "graduation-runner-coins.json");
}

function defaultStatePath(profile: GraduationProfile, token: string): string {
  return path.join(process.cwd(), "state", "graduation-production", `${profile.chainId}-${token.toLowerCase()}.json`);
}

function saveJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, filePath);
}

function resolveProfile(): GraduationProfile {
  const requested = env("GRADUATION_PROFILE");
  if (network.name === "base") {
    if (requested && requested !== BASE_MAINNET_PROFILE.name) {
      throw new Error(`Network base requires profile ${BASE_MAINNET_PROFILE.name}, not ${requested}`);
    }
    return BASE_MAINNET_PROFILE;
  }
  if (network.name === "base-sepolia") {
    if (requested && requested !== BASE_SEPOLIA_REHEARSAL_PROFILE.name) {
      throw new Error(`Network base-sepolia requires profile ${BASE_SEPOLIA_REHEARSAL_PROFILE.name}, not ${requested}`);
    }
    return BASE_SEPOLIA_REHEARSAL_PROFILE;
  }
  throw new Error(`Production graduation runner refuses Hardhat network "${network.name}"`);
}

async function main(): Promise<void> {
  const profile = resolveProfile();
  const executeRequested = env("GRADUATION_EXECUTE") === "1";
  const mainnetArmed = env("GRADUATION_RUNNER_ARMED") === "1";
  const token = requireAddress(env("TOKEN_ADDRESS"), "TOKEN_ADDRESS");
  const registryPath = env("GRADUATION_COIN_CONFIG") || defaultRegistryPath();
  const coinConfig = findCoinConfig(loadCoinRegistry(registryPath), profile.chainId, token);
  const statePath = env("GRADUATION_STATE_FILE") || defaultStatePath(profile, token);
  const reportPath = env("GRADUATION_REPORT_FILE");
  const mode = (env("GRADUATION_MODE") || "graduator") as "graduator" | "owner-fallback";
  if (mode !== "graduator" && mode !== "owner-fallback") throw new Error(`Unknown GRADUATION_MODE "${mode}"`);

  // Provider selection is deliberately explicit. Sepolia uses Hardhat's
  // configured testnet endpoint. Mainnet uses an operator-supplied RPC for
  // execution; dry runs may use the public Base endpoint for reads only.
  let provider: ethers.Provider;
  let rpcDescription: string;
  if (profile.chainId === 84532) {
    provider = ethers.provider;
    rpcDescription = "hardhat base-sepolia provider";
  } else {
    const rpcUrl = env("BASE_MAINNET_RPC_URL");
    if (executeRequested && !rpcUrl) {
      throw new Error("Mainnet execution requires BASE_MAINNET_RPC_URL; refusing to settle through an implicit public RPC");
    }
    provider = new ethers.JsonRpcProvider(rpcUrl || "https://base-rpc.publicnode.com");
    rpcDescription = rpcUrl ? "BASE_MAINNET_RPC_URL" : "public Base RPC (dry-run reads only)";
  }

  const chain = await provider.getNetwork();
  if (Number(chain.chainId) !== profile.chainId) {
    throw new Error(`Provider chain ${chain.chainId} does not match profile chain ${profile.chainId}`);
  }
  const latest = await provider.getBlock("latest");
  if (!latest) throw new Error("Provider returned no latest block");

  const factory = new ethers.Contract(profile.factoryAddress, FACTORY_ABI, provider);
  const locker = new ethers.Contract(profile.lockerAddress, LOCKER_ABI, provider);
  const v3Factory = new ethers.Contract(profile.v3FactoryAddress, V3_FACTORY_ABI, provider);

  const [factoryOwner, graduator, graduationRecipient, threshold, lockerFloorSeconds, info] = await Promise.all([
    factory.owner() as Promise<string>,
    factory.graduator() as Promise<string>,
    factory.graduationRecipient() as Promise<string>,
    factory.GRADUATION_THRESHOLD() as Promise<bigint>,
    locker.MIN_LOCK_DURATION() as Promise<bigint>,
    factory.tokens(token),
  ]);

  if (!sameAddress(factoryOwner, profile.expectedOwner)) {
    throw new Error(`Factory owner ${factoryOwner} != expected profile owner ${profile.expectedOwner}`);
  }
  if (!sameAddress(graduator, profile.expectedGraduator)) {
    throw new Error(`Factory graduator ${graduator} != expected profile graduator ${profile.expectedGraduator}`);
  }
  if (!sameAddress(graduationRecipient, profile.expectedRecipient)) {
    throw new Error(`Factory graduationRecipient ${graduationRecipient} != expected profile recipient ${profile.expectedRecipient}`);
  }
  validateCoinConfig(coinConfig, Number(lockerFloorSeconds));

  if (String(info.tokenAddress) === ethers.ZeroAddress) throw new Error(`Token ${token} is not registered in the profile factory`);

  const tokenIsToken0 = token.toLowerCase() < profile.wethAddress.toLowerCase();
  const token0 = tokenIsToken0 ? token : profile.wethAddress;
  const token1 = tokenIsToken0 ? profile.wethAddress : token;
  const existingPool = (await v3Factory.getPool(token0, token1, coinConfig.feeTier)) as string;

  const persisted = loadState(statePath);
  if (persisted) {
    if (!sameAddress(persisted.token, token) || !sameAddress(persisted.factory, profile.factoryAddress) || !sameAddress(persisted.locker, profile.lockerAddress)) {
      throw new Error(`State file ${statePath} belongs to a different token/factory/locker; refusing to mix runs`);
    }
    // GraduationState in the reused library does not persist lockDays; the
    // authoritative completion check is the on-chain unlock time.
  }

  const signerGate: Record<string, string> = {
    coldOwner: profile.chainId === 8453 ? "not evaluated (dry run or secret absent)" : "not applicable to Sepolia rehearsal profile",
    graduator: "not evaluated",
    recipientWorker: "not evaluated",
  };

  const wouldDo = [
    `settle via ${mode === "graduator" ? "graduate(token) as the configured graduator, paying only graduationRecipient" : "owner fallback graduate(token, graduationRecipient) as the cold owner"}`,
    `create or reuse the Uniswap V3 pool at fee tier ${coinConfig.feeTier}`,
    `mint the main full-range position from ${(10000 - coinConfig.creatorSliceBps) / 100}% of settled reserves`,
    `lock the main position in PBLiquidityLocker for the coin-configured ${coinConfig.lockDays} days (live locker floor ${Number(lockerFloorSeconds) / 86400} days; library adds a 3600-second live-chain buffer)`,
  ];
  if (coinConfig.creatorSliceBps > 0) {
    wouldDo.push(`mint the ${coinConfig.creatorSliceBps / 100}% creator-slice position directly to the factory-recorded creator, unlocked`);
  }
  wouldDo.push("emit the final graduation state and this JSON report");

  let action: RunnerReport["action"];
  if (persisted?.step === "done") action = "already_completed";
  else if (Boolean(info.graduated)) action = "already_graduated";
  else if (Boolean(info.graduationReady)) action = executeRequested ? "completed" : "dry_run_ready";
  else action = "dry_run_not_ready";

  const report: RunnerReport = {
    kind: "pb-graduation-production-runner",
    version: 1,
    generatedAt: new Date().toISOString(),
    profile: profile.name,
    network: network.name,
    chainId: profile.chainId,
    executeRequested,
    mainnetArmed,
    action,
    token,
    factory: profile.factoryAddress,
    locker: profile.lockerAddress,
    coinConfig,
    chain: {
      rpc: rpcDescription,
      block: latest.number,
      blockTimestamp: latest.timestamp,
      factoryOwner,
      graduator,
      graduationRecipient,
      thresholdWei: threshold.toString(),
      creator: String(info.creator),
      ethReserveWei: BigInt(info.ethReserve).toString(),
      tokenReserveWei: BigInt(info.tokenReserve).toString(),
      graduationReady: Boolean(info.graduationReady),
      graduated: Boolean(info.graduated),
      existingPool,
      lockerFloorSeconds: lockerFloorSeconds.toString(),
      plannedUnlockTimeIfReadyNow: latest.timestamp + coinConfig.lockDays * 86400 + 3600,
    },
    signerGate,
    wouldDo,
    stateFile: statePath,
    graduationState: persisted as unknown as Record<string, unknown> | null,
  };

  const emit = (finalReport: RunnerReport): void => {
    if (reportPath) saveJsonAtomic(reportPath, finalReport);
    console.log("GRADUATION_RUNNER_REPORT");
    console.log(JSON.stringify(finalReport, null, 2));
  };

  if (!executeRequested) {
    emit(report);
    return;
  }

  // Execution gates. Reaching this point still involves reads only.
  if (action === "already_completed" || action === "already_graduated") {
    // Idempotency: a completed state file is authoritative for this runner.
    // Without one, a graduated token is skipped rather than reconstructed
    // from an unbounded historical scan or settled a second time.
    emit(report);
    return;
  }
  if (action === "dry_run_not_ready") {
    report.action = "dry_run_not_ready";
    emit(report);
    return;
  }
  if (!coinConfig.enabled) {
    throw new Error(`Coin registry entry for ${token} is enabled=false; refusing execution`);
  }

  let graduatorSigner: ethers.Signer;
  let workerSigner: ethers.Signer;
  let ownerSigner: ethers.Signer | undefined;

  if (profile.chainId === 84532) {
    const [rehearsalSigner] = await ethers.getSigners();
    const rehearsalAddress = await rehearsalSigner.getAddress();
    if (!sameAddress(rehearsalAddress, profile.expectedOwner)) {
      throw new Error(`Sepolia rehearsal signer ${rehearsalAddress} != ${profile.expectedOwner}`);
    }
    graduatorSigner = rehearsalSigner;
    workerSigner = rehearsalSigner;
    ownerSigner = mode === "owner-fallback" ? rehearsalSigner : undefined;
    signerGate.coldOwner = "not applicable to Sepolia rehearsal profile";
    signerGate.graduator = `verified ${rehearsalAddress}`;
    signerGate.recipientWorker = `verified ${rehearsalAddress}`;
  } else {
    if (!mainnetArmed) throw new Error("Mainnet execution requires GRADUATION_RUNNER_ARMED=1; runner is parked disarmed");
    const coldMnemonic = env("LP_COLD_OWNER_MNEMONIC");
    if (!coldMnemonic) throw new Error("Mainnet execution requires LP_COLD_OWNER_MNEMONIC in the process environment");
    const coldAddress = assertDerivedColdOwner(coldMnemonic);
    if (!sameAddress(coldAddress, factoryOwner)) {
      throw new Error(`Derived cold owner ${coldAddress} != live factory owner ${factoryOwner}; refusing before broadcast`);
    }
    const graduatorKey = env("LP_GRADUATOR_PRIVATE_KEY");
    const recipientKey = env("LP_RECIPIENT_PRIVATE_KEY");
    if (!graduatorKey) throw new Error("Mainnet execution requires LP_GRADUATOR_PRIVATE_KEY");
    if (!recipientKey) throw new Error("Mainnet execution requires LP_RECIPIENT_PRIVATE_KEY");

    const coldWallet = ethers.Wallet.fromPhrase(coldMnemonic, provider);
    const graduatorWallet = new ethers.Wallet(graduatorKey, provider);
    const recipientWallet = new ethers.Wallet(recipientKey, provider);
    if (!sameAddress(graduatorWallet.address, graduator)) {
      throw new Error(`LP_GRADUATOR_PRIVATE_KEY derives ${graduatorWallet.address}, not configured graduator ${graduator}; refusing before broadcast`);
    }
    if (!sameAddress(recipientWallet.address, graduationRecipient)) {
      throw new Error(`LP_RECIPIENT_PRIVATE_KEY derives ${recipientWallet.address}, not configured graduationRecipient ${graduationRecipient}; refusing before broadcast`);
    }
    graduatorSigner = graduatorWallet;
    workerSigner = recipientWallet;
    ownerSigner = mode === "owner-fallback" ? coldWallet : undefined;
    signerGate.coldOwner = `verified derived signer ${coldAddress} equals factory owner before broadcast`;
    signerGate.graduator = `verified ${graduatorWallet.address}`;
    signerGate.recipientWorker = `verified ${recipientWallet.address}`;
  }

  report.signerGate = signerGate;

  const finalState = await runGraduation({
    provider,
    graduatorSigner,
    workerSigner,
    ownerSigner,
    factoryAddress: profile.factoryAddress,
    lockerAddress: profile.lockerAddress,
    tokenAddress: token,
    statePath,
    mode,
    feeTier: coinConfig.feeTier,
    lockDays: coinConfig.lockDays,
    creatorSliceBps: coinConfig.creatorSliceBps,
    v3FactoryAddress: profile.v3FactoryAddress,
    positionManagerAddress: profile.positionManagerAddress,
    wethAddress: profile.wethAddress,
  });

  if (finalState.step !== "done") throw new Error(`Graduation pipeline ended at step ${finalState.step}, not done`);

  const pm = new ethers.Contract(profile.positionManagerAddress, POSITION_MANAGER_ABI, provider);
  const lockerReader = new ethers.Contract(profile.lockerAddress, LOCKER_ABI, provider);
  const mainTokenId = BigInt(finalState.positionTokenId as string);
  const mainOwner = (await pm.ownerOf(mainTokenId)) as string;
  const lock = await lockerReader.locks(mainTokenId);
  if (!sameAddress(mainOwner, profile.lockerAddress)) throw new Error(`Post-run verification failed: main position owner ${mainOwner} != locker`);
  if (String(lock.positionManager) === ethers.ZeroAddress) throw new Error("Post-run verification failed: locker has no main-position record");
  const afterLatest = await provider.getBlock("latest");
  const minimumUnlock = (afterLatest?.timestamp ?? latest.timestamp) + Number(lockerFloorSeconds);
  if (Number(lock.unlockTime) < minimumUnlock) throw new Error("Post-run verification failed: lock is below the live locker floor");

  let creatorOwner: string | null = null;
  if (finalState.creatorPositionTokenId) {
    creatorOwner = (await pm.ownerOf(BigInt(finalState.creatorPositionTokenId))) as string;
    if (!finalState.creatorAddress || !sameAddress(creatorOwner, finalState.creatorAddress)) {
      throw new Error("Post-run verification failed: creator position is not owned by the recorded creator");
    }
  }

  report.action = "completed";
  report.graduationState = finalState as unknown as Record<string, unknown>;
  report.verification = {
    factoryGraduated: Boolean((await factory.tokens(token)).graduated),
    poolAddress: finalState.poolAddress,
    settlementTx: finalState.settlementTx,
    poolTx: finalState.poolTx,
    mainPositionTokenId: finalState.positionTokenId,
    mainPositionOwner: mainOwner,
    mainMintTx: finalState.mintTx,
    lockTx: finalState.lockTx,
    unlockTime: Number(lock.unlockTime),
    creatorPositionTokenId: finalState.creatorPositionTokenId,
    creatorPositionOwner: creatorOwner,
    creatorMintTx: finalState.creatorMintTx,
  };
  emit(report);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
