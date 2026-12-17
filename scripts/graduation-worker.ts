/**
 * PB LaunchPad graduation worker — CLI wrapper (fork-test only).
 *
 * Usage (against a persistent fork node, or in-process fork):
 *   FACTORY_ADDRESS=0x... LOCKER_ADDRESS=0x... TOKEN_ADDRESS=0x... \
 *   STATE_FILE=/tmp/grad-state.json MODE=graduator \
 *   npx hardhat run scripts/graduation-worker.ts --network localhost
 *
 * Signer roles come from Hardhat's configured accounts (fork test accounts
 * only — no private key is read, printed, or stored here):
 *   OWNER_INDEX     (default 0) — only used with MODE=owner-fallback
 *   GRADUATOR_INDEX (default 1) — calls graduate(token)
 *   WORKER_INDEX    (default 2) — receives settlement, pools, mints, locks
 *   SLICE_BPS       (default 1000) — creator slice in bps, hard cap 1000;
 *                   0 disables the creator mint (single main position)
 *   CREATOR_ADDRESS (optional) — override for the creator-slice recipient;
 *                   default is the token's factory-recorded creator
 *
 * NETWORK GUARD: refuses any network other than `hardhat` or `localhost`,
 * so this can never settle a real Sepolia/mainnet graduation by accident.
 * SEPOLIA REHEARSAL EXCEPTION (2026-10-30, flag-gated, reversible):
 * network `base-sepolia` is allowed ONLY when FACTORY_ADDRESS equals the
 * rehearsal variant factory SEPOLIA_VARIANT_FACTORY below. The production
 * Sepolia factory and every mainnet network are still refused. Revert =
 * delete the base-sepolia branch below (restore the original two-network
 * guard) and delete the V3 env passthrough; lib defaults then restore
 * mainnet V3 addresses exactly.
 * V3 OVERRIDES (default = existing mainnet addresses in the lib):
 *   V3_FACTORY_ADDRESS, V3_POSITION_MANAGER_ADDRESS, WETH_ADDRESS.
 *   The Sepolia rehearsal passes the live Base Sepolia V3 addresses.
 *   On base-sepolia, Hardhat configures ONE account, so all signer
 *   indices must be 0 (OWNER_INDEX=GRADUATOR_INDEX=WORKER_INDEX=0).
 *
 * Exit codes: 0 = graduation complete (state step=done)
 *             42 = simulated crash (STOP_AFTER / KILL_DURING_* test hooks)
 *             1  = error (see message; state file is left for resume)
 */
import { ethers, network } from "hardhat";
import { runGraduation, type WorkerStep } from "./graduation-worker-lib";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`Missing required env var ${name}`);
  return v;
}

async function main(): Promise<void> {
  // Hardhat reports the fork as chain 8453 but the NETWORK NAME is what
  // distinguishes a local fork from a real chain endpoint.
  const name = network.name;
  // Rehearsal variant factory deployed 2026-10-30 on Base Sepolia (only
  // address ever allowed on base-sepolia; production factory refused).
  const SEPOLIA_VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
  const PRODUCTION_SEPOLIA_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
  const factoryAddressEarly = process.env.FACTORY_ADDRESS ?? "";
  if (name === "base-sepolia") {
    if (factoryAddressEarly.toLowerCase() !== SEPOLIA_VARIANT_FACTORY.toLowerCase()) {
      throw new Error(`Refusing to run graduation worker on base-sepolia with FACTORY_ADDRESS "${factoryAddressEarly}": only the rehearsal variant ${SEPOLIA_VARIANT_FACTORY} is allowed (production factory ${PRODUCTION_SEPOLIA_FACTORY} refused)`);
    }
  } else if (name !== "hardhat" && name !== "localhost") {
    throw new Error(`Refusing to run graduation worker on network "${name}": fork/localhost only (see header guard)`);
  }

  const signers = await ethers.getSigners();
  const ownerIndex = Number(process.env.OWNER_INDEX ?? "0");
  const graduatorIndex = Number(process.env.GRADUATOR_INDEX ?? "1");
  const workerIndex = Number(process.env.WORKER_INDEX ?? "2");
  const mode = (process.env.MODE ?? "graduator") as "graduator" | "owner-fallback";
  if (mode !== "graduator" && mode !== "owner-fallback") throw new Error(`Unknown MODE "${mode}"`);

  const stopAfter = (process.env.STOP_AFTER ?? "") as WorkerStep | "";
  const finalState = await runGraduation({
    provider: ethers.provider,
    graduatorSigner: signers[graduatorIndex],
    workerSigner: signers[workerIndex],
    ownerSigner: mode === "owner-fallback" ? signers[ownerIndex] : undefined,
    factoryAddress: env("FACTORY_ADDRESS"),
    lockerAddress: env("LOCKER_ADDRESS"),
    tokenAddress: env("TOKEN_ADDRESS"),
    statePath: env("STATE_FILE"),
    mode,
    feeTier: Number(process.env.FEE_TIER ?? "10000"),
    lockDays: Number(process.env.LOCK_DAYS ?? "365"),
    creatorSliceBps: Number(process.env.SLICE_BPS ?? "1000"),
    creatorAddress: process.env.CREATOR_ADDRESS !== undefined && process.env.CREATOR_ADDRESS !== "" ? process.env.CREATOR_ADDRESS : undefined,
    v3FactoryAddress: process.env.V3_FACTORY_ADDRESS !== undefined && process.env.V3_FACTORY_ADDRESS !== "" ? process.env.V3_FACTORY_ADDRESS : undefined,
    positionManagerAddress: process.env.V3_POSITION_MANAGER_ADDRESS !== undefined && process.env.V3_POSITION_MANAGER_ADDRESS !== "" ? process.env.V3_POSITION_MANAGER_ADDRESS : undefined,
    wethAddress: process.env.WETH_ADDRESS !== undefined && process.env.WETH_ADDRESS !== "" ? process.env.WETH_ADDRESS : undefined,
    stopAfter: stopAfter === "" ? null : stopAfter,
    killDuringSettle: process.env.KILL_DURING_SETTLE === "1",
    killDuringMint: process.env.KILL_DURING_MINT === "1",
    killDuringCreatorMint: process.env.KILL_DURING_CREATOR_MINT === "1",
  });

  console.log("\nGRADUATION_WORKER_DONE");
  console.log(`token=${finalState.token}`);
  console.log(`step=${finalState.step}`);
  console.log(`settlementTx=${finalState.settlementTx}`);
  console.log(`poolAddress=${finalState.poolAddress}`);
  console.log(`poolTx=${finalState.poolTx}`);
  console.log(`positionTokenId=${finalState.positionTokenId}`);
  console.log(`mintTx=${finalState.mintTx}`);
  console.log(`lockTx=${finalState.lockTx}`);
  console.log(`unlockTime=${finalState.unlockTime}`);
  console.log(`creatorSliceBps=${finalState.creatorSliceBps}`);
  console.log(`creatorAddress=${finalState.creatorAddress}`);
  console.log(`creatorPositionTokenId=${finalState.creatorPositionTokenId}`);
  console.log(`creatorMintTx=${finalState.creatorMintTx}`);
  console.log(`leftoverToken=${finalState.leftover?.token}`);
  console.log(`leftoverWeth=${finalState.leftover?.weth}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
