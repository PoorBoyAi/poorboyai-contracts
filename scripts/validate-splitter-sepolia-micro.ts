import { ethers } from "hardhat";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Micro Sepolia claim proof, reusing the run-2 factory (no new
// deploy) after the deployer balance ran low. Buy is tiny
// (0.00005 ETH), recipient funding is gas-only (0.000005 each),
// verification is on-chain state (OP-Stack L1 fees make wallet
// deltas inexact — proven by the first Sepolia run's 552-wei gap).
// NOTE: run-1/run-2 test tokens' unclaimed recipient shares are
// stranded test dust: recipient keys were generated in-process and
// never printed or stored, by design. Harmless on testnet.
const FACTORY = "0x4FC148B399531b7f5A17E2B3773A98c0f2a2aAC8";

async function main() {
  const [deployer] = await ethers.getSigners();
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("deployer balance:", ethers.formatEther(balance));
  assert(balance >= ethers.parseEther("0.00008"), "too low for micro proof, aborting");

  const factory = await ethers.getContractAt("PBTokenFactory", FACTORY);
  const walletA = ethers.Wallet.createRandom().connect(ethers.provider);
  const walletB = ethers.Wallet.createRandom().connect(ethers.provider);
  console.log("recipient A:", walletA.address);
  console.log("recipient B:", walletB.address);

  const createTx = await factory.connect(deployer).createTokenWithSplit(
    "Sepolia Micro Split", "SMIC", "micro proof token", "", "", "", "",
    [deployer.address, walletA.address, walletB.address],
    [5000, 3000, 2000],
  );
  const createReceipt = await createTx.wait();
  const created = createReceipt!.logs
    .map((log: any) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((e: any) => e?.name === "TokenCreated");
  assert(created, "no TokenCreated event");
  const tokenAddress = created.args.tokenAddress as string;
  console.log("split token:", tokenAddress);

  const buyValue = ethers.parseEther("0.00005");
  const [tokensOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  await factory.connect(deployer).buy(tokenAddress, tokensOut, { value: buyValue });
  const pool = await factory.creatorFeesOwed(tokenAddress);
  console.log("pool after buy:", pool.toString());
  assert(pool > 0n, "pool empty after buy");

  await (await deployer.sendTransaction({ to: walletA.address, value: ethers.parseEther("0.000005") })).wait();
  await (await deployer.sendTransaction({ to: walletB.address, value: ethers.parseEther("0.000005") })).wait();

  const expected = [
    (pool * 5000n) / 10_000n,
    (pool * 3000n) / 10_000n,
    (pool * 2000n) / 10_000n,
  ];
  const claimers: any[] = [deployer, walletA, walletB];
  for (let i = 0; i < 3; i++) {
    const claimedBefore = await factory.tokenSplitClaimed(tokenAddress, claimers[i].address);
    const poolBefore = await factory.creatorFeesOwed(tokenAddress);
    await (await factory.connect(claimers[i]).claimCreatorFeeShare(tokenAddress)).wait();
    const claimedAfter = await factory.tokenSplitClaimed(tokenAddress, claimers[i].address);
    const poolAfter = await factory.creatorFeesOwed(tokenAddress);
    console.log(`share ${i}: expected cumulative ${expected[i]}, claimed ${claimedAfter}`);
    assert(claimedAfter === expected[i], `share ${i} mismatch`);
    assert(poolBefore - poolAfter === expected[i] - claimedBefore, `share ${i} pool delta mismatch`);
  }
  console.log("dust left pooled:", (await factory.creatorFeesOwed(tokenAddress)).toString());
  console.log("SEPOLIA SPLITTER MICRO PROOF: PASS");
}

main().catch((err) => {
  console.error("SEPOLIA SPLITTER MICRO PROOF: FAIL", err);
  process.exit(1);
});
