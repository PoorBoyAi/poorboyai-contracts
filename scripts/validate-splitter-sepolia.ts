import { ethers } from "hardhat";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Sepolia proof for the creator fee splitter (EOD item 8, Rowdy's go
// 2026-10-30). Deploys the NEW factory to Base Sepolia (testnet
// only, no real money), runs create-split -> buy -> sell ->
// per-recipient claims with live testnet wallets. Throwaway
// recipient wallets are generated in-process; their keys are never
// printed or stored. Aborts before deploying if the testnet
// deployer is short on Sepolia ETH — never touches mainnet funds.
async function main() {
  const [deployer] = await ethers.getSigners();
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("deployer:", deployer.address, "balance:", ethers.formatEther(balance));
  assert(balance >= ethers.parseEther("0.001"), "deployer short on Sepolia ETH, aborting");

  const walletA = ethers.Wallet.createRandom().connect(ethers.provider);
  const walletB = ethers.Wallet.createRandom().connect(ethers.provider);
  console.log("recipient A:", walletA.address);
  console.log("recipient B:", walletB.address);

  const factory = await ethers.deployContract("PBTokenFactory");
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  console.log("factory:", factoryAddress);

  const recipients = [deployer.address, walletA.address, walletB.address];
  const bps = [5000, 3000, 2000];
  const createTx = await factory.connect(deployer).createTokenWithSplit(
    "Sepolia Split",
    "SSPL",
    "sepolia proof token",
    "",
    "",
    "",
    "",
    recipients,
    bps,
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

  const buyValue = ethers.parseEther("0.001");
  const [tokensOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  await factory.connect(deployer).buy(tokenAddress, tokensOut, { value: buyValue });
  const sellAmount = tokensOut / 2n;
  const [ethOut] = await factory.getSellQuote(tokenAddress, sellAmount);
  await factory.connect(deployer).sell(tokenAddress, sellAmount, ethOut);
  const pool = await factory.creatorFeesOwed(tokenAddress);
  console.log("pool after buy+sell:", pool.toString());
  assert(pool > 0n, "pool empty after trades");

  // Fund the throwaway recipients for gas, then each claims.
  await (await deployer.sendTransaction({ to: walletA.address, value: ethers.parseEther("0.0005") })).wait();
  await (await deployer.sendTransaction({ to: walletB.address, value: ethers.parseEther("0.0005") })).wait();

  const expected = [
    (pool * 5000n) / 10_000n,
    (pool * 3000n) / 10_000n,
    (pool * 2000n) / 10_000n,
  ];
  const claimers: any[] = [deployer, walletA, walletB];
  // Verify via on-chain state, not wallet balances: on OP-Stack
  // chains the wallet delta also includes the L1 data fee, which
  // the first run proved (552 wei) and which is not a contract
  // payout. State reads are exact.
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
  const dust = await factory.creatorFeesOwed(tokenAddress);
  console.log("dust left pooled:", dust.toString());
  console.log("SEPOLIA SPLITTER PROOF: PASS");
}

main().catch((err) => {
  console.error("SEPOLIA SPLITTER PROOF: FAIL", err);
  process.exit(1);
});
