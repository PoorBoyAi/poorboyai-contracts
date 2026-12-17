/**
 * W0P graduation driver — ONE-OFF for the W0P Chainstack daily-claim job.
 * Calls graduation-worker-lib runGraduation DIRECTLY for W0P on the W0
 * Sepolia factory 0xDcBde31F2D9284640657851B4C3E3A805360334f. The CLI
 * wrapper (graduation-worker.ts) and the production runner both refuse
 * this factory by design; this driver is the task-authorized direct path.
 * Testnet (Base Sepolia) only. Signer must derive to the deployer
 * 0xAD7A299803a78c02360D04ca15F184d47CC390F1 (factory owner, graduator,
 * graduationRecipient and W0P creator — all verified on-chain pre-run),
 * otherwise the driver aborts before any transaction.
 */
import { ethers, network } from "hardhat";
import { runGraduation } from "./graduation-worker-lib";

const DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";

async function main(): Promise<void> {
  if (network.name !== "base-sepolia") {
    throw new Error(`Refusing: network is "${network.name}", expected "base-sepolia"`);
  }
  const chainId = (await ethers.provider.getNetwork()).chainId;
  if (chainId !== 84532n) throw new Error(`Refusing: chainId ${chainId}, expected 84532`);
  const signers = await ethers.getSigners();
  if (signers.length < 1) throw new Error("No signer configured");
  const deployer = signers[0];
  const addr = await deployer.getAddress();
  if (addr.toLowerCase() !== DEPLOYER.toLowerCase()) {
    throw new Error(`Refusing: signer ${addr} is not the W0P deployer ${DEPLOYER}`);
  }
  console.log(`[w0p-driver] signer verified: ${addr}`);
  console.log(`[w0p-driver] signer balance: ${ethers.formatEther(await ethers.provider.getBalance(addr))} ETH`);

  const finalState = await runGraduation({
    provider: ethers.provider,
    graduatorSigner: deployer,
    workerSigner: deployer,
    factoryAddress: "0xDcBde31F2D9284640657851B4C3E3A805360334f",
    lockerAddress: "0x93671ACcDe20934725d007e9179D13b6652d93CD",
    tokenAddress: "0x87aA2fC56AE766199338A1a0d1666A991E2774Ef",
    statePath: "state/w0p-graduation-0x87aa2fc56ae766199338a1a0d1666a991e2774ef.json",
    mode: "graduator",
    feeTier: 10000,
    lockDays: 365,
    creatorSliceBps: 1000,
    v3FactoryAddress: "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24",
    positionManagerAddress: "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2",
    wethAddress: "0x4200000000000000000000000000000000000006",
  });

  console.log("\nW0P_GRADUATION_DONE");
  console.log(`step=${finalState.step}`);
  console.log(`status=${finalState.status}`);
  console.log(`ethAmount=${finalState.ethAmount}`);
  console.log(`tokenAmount=${finalState.tokenAmount}`);
  console.log(`settlementTx=${finalState.settlementTx}`);
  console.log(`settlementBlock=${finalState.settlementBlock}`);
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
