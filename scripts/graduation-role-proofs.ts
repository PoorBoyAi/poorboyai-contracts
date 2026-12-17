/**
 * PB graduation role-proofs harness (W4, fork only).
 *
 * Run: HARDHAT_FORK=1 npx hardhat run scripts/graduation-role-proofs.ts
 * (uses the in-process fork; no child processes, no persistent node needed)
 *
 * Proves, each with a real revert or a real on-chain receipt:
 *  1. Graduator calling graduate(token, other) REVERTS (owner-only path).
 *  2. graduate(token) from the graduator pays ONLY the configured recipient
 *     (Graduated event recipient + recipient balance deltas).
 *  3. Buys AND sells REVERT while graduationReady and before settlement.
 *  4. Locker unlock() before unlockTime REVERTS (after a real lock via the
 *     worker library, in-process).
 *  5. A second graduate() call REVERTS (already graduated).
 *  6. (Bonus) Graduator calling setGraduator / setGraduationRecipient REVERTS.
 */
import { ethers } from "hardhat";
import { runGraduation } from "./graduation-worker-lib";

const FEE_TIER = 10_000;

const FACTORY_ABI = [
  "function createToken(string,string,string,string,string,string,string) returns (address)",
  "function getBuyQuote(address,uint256) view returns (uint256,uint256)",
  "function buy(address,uint256) payable",
  "function sell(address,uint256,uint256) external",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "function setGraduator(address) external",
  "function setGraduationRecipient(address) external",
  "function graduate(address) external",
  "function graduate(address,address) external",
  "function graduationRecipient() view returns (address)",
  "event TokenCreated(address indexed tokenAddress,address indexed creator,string name,string symbol,uint256 timestamp)",
  "event Graduated(address indexed tokenAddress,address indexed recipient,uint256 ethAmount,uint256 tokenAmount)",
] as const;

const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
] as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function expectRevert(promise: Promise<unknown>, label: string): Promise<string> {
  try {
    await promise;
  } catch (e) {
    const msg = (e as Error).message;
    console.log(`[proof] ${label}: reverted as expected (${msg.split("\n")[0].slice(0, 160)})`);
    return msg;
  }
  throw new Error(`ASSERT FAILED: ${label} did NOT revert`);
}

async function main(): Promise<void> {
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  assert(chainId === 8453, `Role proofs require a Base mainnet fork (8453), got ${chainId}`);
  assert(process.env.HARDHAT_FORK === "1", "Run with HARDHAT_FORK=1");

  const [owner, graduator, worker, stranger] = await ethers.getSigners();
  const [ownerAddr, graduatorAddr, workerAddr, strangerAddr] = await Promise.all([
    owner.getAddress(), graduator.getAddress(), worker.getAddress(), stranger.getAddress(),
  ]);
  const factory = await (await ethers.getContractFactory("PBTokenFactory")).deploy();
  await factory.waitForDeployment();
  const locker = await (await ethers.getContractFactory("PBLiquidityLocker")).deploy();
  await locker.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  const lockerAddress = await locker.getAddress();
  console.log(`Fork role proofs: factory=${factoryAddress} locker=${lockerAddress}`);
  console.log(`Roles: owner=${ownerAddr} graduator=${graduatorAddr} worker(recipient)=${workerAddr} stranger=${strangerAddr}`);

  await (await factory.setGraduator(graduatorAddr)).wait();
  await (await factory.setGraduationRecipient(workerAddr)).wait();

  // Drive one token to graduation-ready.
  const createTx = await factory.createToken("Role Proof", "RP", "Role-proof token", "", "", "", "");
  const createReceipt = await createTx.wait();
  const created = createReceipt!.logs.flatMap((l) => {
    try {
      const p = factory.interface.parseLog(l);
      return p && p.name === "TokenCreated" ? [p] : [];
    } catch {
      return [];
    }
  });
  const tokenAddress = ethers.getAddress(created[0].args.tokenAddress as string);
  const threshold = await factory.GRADUATION_THRESHOLD();
  const buyValue = (threshold * 10_000n) / 9_850n + 1n;
  const [tokensOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  await (await factory.buy(tokenAddress, tokensOut, { value: buyValue })).wait();
  const info = await factory.tokens(tokenAddress);
  assert(info.graduationReady && !info.graduated, "Token not graduation-ready");
  console.log(`[proof] token=${tokenAddress} ready (ethReserve=${info.ethReserve}, tokenReserve=${info.tokenReserve})`);

  const factoryAsGraduator = factory.connect(graduator);
  const factoryAsOwner = factory.connect(owner);
  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, ethers.provider);
  const tokenAsOwner = token.connect(owner);

  // Proof 1: graduator 2-arg graduate reverts (owner-only).
  await expectRevert(
    factoryAsGraduator["graduate(address,address)"](tokenAddress, strangerAddr),
    "proof1 graduator graduate(token, other)",
  );

  // Proof 6 (bonus): graduator cannot change roles.
  await expectRevert(factoryAsGraduator.setGraduator(strangerAddr), "proof6 graduator setGraduator");
  await expectRevert(factoryAsGraduator.setGraduationRecipient(strangerAddr), "proof6 graduator setGraduationRecipient");

  // Proof 3: buy and sell revert while graduationReady.
  await expectRevert(
    factory.buy(tokenAddress, 1n, { value: 1_000_000n }),
    "proof3 buy while graduationReady",
  );
  const ownerTokenBal = await token.balanceOf(ownerAddr);
  assert(ownerTokenBal > 0n, "Owner holds no tokens for the sell-revert proof");
  await expectRevert(
    factory.sell(tokenAddress, ownerTokenBal / 2n, 0n),
    "proof3 sell while graduationReady",
  );

  // Proof 2: graduator 1-arg settle pays ONLY the configured recipient.
  const workerEthBefore = await ethers.provider.getBalance(workerAddr);
  const workerTokBefore = await token.balanceOf(workerAddr);
  const settleTx = await factoryAsGraduator["graduate(address)"](tokenAddress);
  const settleReceipt = await settleTx.wait();
  assert(settleReceipt!.status === 1, "Graduator settle reverted");
  const graduated = settleReceipt!.logs.flatMap((l) => {
    try {
      const p = factory.interface.parseLog(l);
      return p && p.name === "Graduated" ? [p] : [];
    } catch {
      return [];
    }
  });
  assert(graduated.length === 1, "Graduated event missing");
  assert(
    (graduated[0].args.recipient as string).toLowerCase() === workerAddr.toLowerCase(),
    `Graduated recipient ${(graduated[0].args.recipient as string)} != worker ${workerAddr}`,
  );
  const workerEthAfter = await ethers.provider.getBalance(workerAddr);
  const workerTokAfter = await token.balanceOf(workerAddr);
  assert(workerEthAfter - workerEthBefore === info.ethReserve, "Worker ETH delta != settled ethReserve");
  assert(workerTokAfter - workerTokBefore === info.tokenReserve, "Worker token delta != settled tokenReserve");
  console.log(`[proof] proof2 PASSED: settled ${info.ethReserve} wei + ${info.tokenReserve} tokens to worker only (tx ${settleTx.hash})`);

  // Proof 5: second graduate reverts.
  await expectRevert(factoryAsGraduator["graduate(address)"](tokenAddress), "proof5 second graduate");
  await expectRevert(factoryAsOwner["graduate(address,address)"](tokenAddress, workerAddr), "proof5 second graduate (owner path)");

  // Proof 4: early locker unlock reverts — complete a real graduation first
  // via the worker library (in-process), then attempt unlock before time.
  // The worker gets the settlement facts directly (no event scan needed):
  // this token was settled above in proof 2, in this same run.
  const statePath = "/tmp/pb-graduation-drill/role-proof-state.json";
  try {
    const fs = await import("fs");
    if (fs.existsSync(statePath)) fs.unlinkSync(statePath);
  } catch {
    // Non-fatal: a stale state file for the same token would just resume.
  }
  const finalState = await runGraduation({
    provider: ethers.provider,
    graduatorSigner: graduator,
    workerSigner: worker,
    factoryAddress,
    lockerAddress,
    tokenAddress,
    statePath,
    mode: "graduator",
    settlementOverride: {
      ethAmount: info.ethReserve,
      tokenAmount: info.tokenReserve,
      txHash: settleTx.hash,
      block: settleReceipt!.blockNumber,
    },
  });
  assert(finalState.step === "done", "Worker did not complete for proof 4");
  const tokenId = BigInt(finalState.positionTokenId as string);
  const lockerAsOwner = locker.connect(owner);
  await expectRevert(
    lockerAsOwner.unlock(tokenId, workerAddr),
    "proof4 early locker unlock",
  );

  console.log("\nGRADUATION_ROLE_PROOFS_PASSED");
  console.log(`token=${tokenAddress}`);
  console.log(`settlementTx=${settleTx.hash}`);
  console.log(`poolAddress=${finalState.poolAddress}`);
  console.log(`positionTokenId=${tokenId}`);
  console.log(`lockTx=${finalState.lockTx}`);
  console.log(`unlockTime=${finalState.unlockTime}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
