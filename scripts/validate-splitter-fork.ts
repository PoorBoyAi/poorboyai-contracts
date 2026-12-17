import { ethers } from "hardhat";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

// Fork proof for the creator fee splitter (EOD item 8, Rowdy's go
// 2026-10-30). Runs on a forked chain (HARDHAT_FORK=1): deploys the
// NEW factory code fresh, then runs create-split -> buy -> sell ->
// per-recipient claims end to end, plus the no-split regression.
// No live chain is touched: the fork is local, all funds are fork
// ETH, and nothing here deploys to Sepolia or mainnet.
async function main() {
  const [deployer, creator, trader, r1, r2] = await ethers.getSigners();
  console.log("deployer:", deployer.address);

  const factory = await ethers.deployContract("PBTokenFactory");
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  console.log("factory:", factoryAddress);

  // 1. Split token: creator + 2 recipients, 50/30/20.
  const recipients = [creator.address, r1.address, r2.address];
  const bps = [5000, 3000, 2000];
  const createTx = await factory.connect(creator).createTokenWithSplit(
    "Fork Split",
    "FSPL",
    "fork proof token",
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
  assert((await factory.tokenSplitBps(tokenAddress, r1.address)) === 3000n, "r1 bps wrong");

  // 2. Buy then sell half: both legs accrue creator fees to the pool.
  const buyValue = ethers.parseEther("0.1");
  const [tokensOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  await factory.connect(trader).buy(tokenAddress, tokensOut, { value: buyValue });
  const sellAmount = tokensOut / 2n;
  const [ethOut] = await factory.getSellQuote(tokenAddress, sellAmount);
  await factory.connect(trader).sell(tokenAddress, sellAmount, ethOut);
  const pool = await factory.creatorFeesOwed(tokenAddress);
  console.log("pool after buy+sell:", pool.toString());
  assert(pool > 0n, "pool empty after trades");

  // 3. Each recipient pulls their share; exact floor math.
  const totalAccrued = pool; // no prior claims
  const expected = [
    (totalAccrued * 5000n) / 10_000n,
    (totalAccrued * 3000n) / 10_000n,
    (totalAccrued * 2000n) / 10_000n,
  ];
  const claimers = [creator, r1, r2];
  for (let i = 0; i < 3; i++) {
    const before = await ethers.provider.getBalance(claimers[i].address);
    const tx = await factory.connect(claimers[i]).claimCreatorFeeShare(tokenAddress);
    const receipt = await tx.wait();
    const gas = receipt!.gasUsed * receipt!.gasPrice;
    const got = (await ethers.provider.getBalance(claimers[i].address)) - before + gas;
    console.log(`share ${i}: expected ${expected[i]}, got ${got}`);
    assert(got === expected[i], `share ${i} mismatch`);
  }
  const dust = await factory.creatorFeesOwed(tokenAddress);
  console.log("dust left pooled:", dust.toString());
  assert(dust === totalAccrued - (expected[0] + expected[1] + expected[2]), "dust mismatch");

  // 4. Old claim path reverts on split tokens.
  await expectRevert(
    factory.connect(creator).claimCreatorFees(tokenAddress),
    "token has fee split",
  );

  // 5. No-split regression on the same fork deployment.
  const plainTx = await factory.connect(creator).createToken(
    "Fork Plain", "FPLN", "fork plain token", "", "", "", "",
  );
  const plainReceipt = await plainTx.wait();
  const plainCreated = plainReceipt!.logs
    .map((log: any) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((e: any) => e?.name === "TokenCreated");
  const plainAddress = plainCreated.args.tokenAddress as string;
  const [plainOut] = await factory.getBuyQuote(plainAddress, buyValue);
  await factory.connect(trader).buy(plainAddress, plainOut, { value: buyValue });
  const plainFee = await factory.creatorFeesOwed(plainAddress);
  const cBefore = await ethers.provider.getBalance(creator.address);
  const claimTx = await factory.connect(creator).claimCreatorFees(plainAddress);
  const claimReceipt = await claimTx.wait();
  const cGas = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
  const cGot = (await ethers.provider.getBalance(creator.address)) - cBefore + cGas;
  assert(cGot === plainFee, "plain claim mismatch");
  console.log("plain claim ok:", cGot.toString());

  console.log("FORK SPLITTER PROOF: PASS");
}

async function expectRevert(promise: Promise<any>, fragment: string) {
  try {
    await promise;
    throw new Error(`expected revert containing "${fragment}" but tx succeeded`);
  } catch (err: any) {
    const msg = String(err?.message ?? err);
    if (msg.includes("expected revert containing")) throw err;
    assert(msg.includes(fragment), `revert did not contain "${fragment}": ${msg.slice(0, 200)}`);
  }
}

main().catch((err) => {
  console.error("FORK SPLITTER PROOF: FAIL", err);
  process.exit(1);
});
