import { expect } from "chai";
import { ethers } from "hardhat";

// Production terms (derived 2026-11-16, ETH $1,829.71): seed fixed 4.2 ETH,
// creator share $5,000 ≈ 2.732673483776117526 ETH over it.
const PROD = {
  threshold: 6_932_673_483_776_117_526n,
  seed: 4_200_000_000_000_000_000n,
  virtual: 1_073_000_000_000_000_000n,
};
// Sepolia rehearsal scale (1:1000) — the exact values the rehearsal deploys.
const REHEARSAL = {
  threshold: 6_932_673_483_776_117n,
  seed: 4_200_000_000_000_000n,
  virtual: 1_073_000_000_000_000n,
};
// Small fast scale for guard-expiry work.
const SMALL = {
  threshold: 70_000_000_000_000_000n, // 0.07 ETH
  seed: 42_000_000_000_000_000n, //      0.042 ETH
  virtual: 10_730_000_000_000_000n, //   0.01073 ETH
};
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SUPPLY = 1_000_000_000n * 10n ** 18n;

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  let y = (x + n / x) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

function expectedSqrtPriceX96(tokenIsToken0: boolean, seed: bigint, tokenAmt: bigint): bigint {
  const a = tokenIsToken0 ? seed : tokenAmt; // token1 amount
  const b = tokenIsToken0 ? tokenAmt : seed; // token0 amount
  return isqrt((a << 192n) / b);
}

describe("PBTokenFactoryV2", function () {
  async function deployFactory(scale = PROD) {
    const [owner, creator, buyer1, buyer2, stranger, other] = await ethers.getSigners();
    const weth = await ethers.deployContract("MockWETH");
    await weth.waitForDeployment();
    const pm = await ethers.deployContract("MockPositionManagerV2");
    await pm.waitForDeployment();
    const factory = await ethers.deployContract("PBTokenFactoryV2", [
      await weth.getAddress(),
      await pm.getAddress(),
      scale.threshold,
      scale.seed,
      scale.virtual,
    ]);
    await factory.waitForDeployment();
    return { factory, weth, pm, owner, creator, buyer1, buyer2, stranger, other, scale };
  }

  async function createToken(factory: any, creator: any, name = "V2 Coin", symbol = "V2C") {
    const tx = await factory
      .connect(creator)
      .createToken(name, symbol, "a v2 test coin", "", "", "", "");
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    return created.args.tokenAddress as string;
  }

  function parsedEvents(factory: any, receipt: any) {
    return receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  }

  /** Buy enough (single shot, 3% over the net need) to cross the threshold. */
  async function buyToReady(factory: any, token: string, buyer: any, scale: any) {
    const gross = (scale.threshold * 103n) / 100n;
    const tx = await factory.connect(buyer).buy(token, 0, { value: gross });
    await tx.wait();
    const info = await factory.tokens(token);
    expect(info.graduationReady).to.equal(true);
    return info;
  }

  async function increaseTime(seconds: number) {
    await ethers.provider.send("evm_increaseTime", [seconds]);
    await ethers.provider.send("evm_mine", []);
  }

  it("exposes the graduation split terms on-chain", async function () {
    const { factory, weth, pm, scale } = await deployFactory();
    expect(await factory.GRADUATION_THRESHOLD()).to.equal(scale.threshold);
    expect(await factory.POOL_SEED_ETH()).to.equal(scale.seed);
    expect(await factory.VIRTUAL_ETH()).to.equal(scale.virtual);
    expect(await factory.WETH()).to.equal(await weth.getAddress());
    expect(await factory.POSITION_MANAGER()).to.equal(await pm.getAddress());
    expect(await factory.LP_BURN_ADDRESS()).to.equal(DEAD);
    expect(await factory.POOL_FEE_TIER()).to.equal(10_000n);
    // The creator share implied at the threshold is the spec's ~2.8 ETH leg.
    expect(scale.threshold - scale.seed).to.equal(2_732_673_483_776_117_526n);
  });

  it("rejects a threshold that does not exceed the seed", async function () {
    const [owner] = await ethers.getSigners();
    const weth = await ethers.deployContract("MockWETH");
    const pm = await ethers.deployContract("MockPositionManagerV2");
    await expect(
      ethers.deployContract("PBTokenFactoryV2", [
        await weth.getAddress(),
        await pm.getAddress(),
        PROD.seed,
        PROD.seed,
        PROD.virtual,
      ]),
    ).to.be.revertedWith("PBTokenFactoryV2: threshold must exceed seed");
    expect(owner.address).to.not.equal(ethers.ZeroAddress);
  });

  it("creates, trades and accrues pull-based fees like v1", async function () {
    const { factory, creator, buyer1 } = await deployFactory();
    const token = await createToken(factory, creator);
    const tokenC = await ethers.getContractAt("PBToken", token);

    await factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.5") });
    expect(await tokenC.balanceOf(buyer1.address)).to.be.gt(0n);
    expect(await factory.creatorFeesOwed(token)).to.be.gt(0n);
    expect(await factory.platformFeesAccrued()).to.be.gt(0n);

    const bal = await tokenC.balanceOf(buyer1.address);
    await tokenC.connect(buyer1).approve(await factory.getAddress(), bal);
    // PBToken moves curve tokens via factoryBurn on sell; no approval path is
    // used by the factory, so a plain sell of part of the balance works.
    await factory.connect(buyer1).sell(token, bal / 2n, 0);
    expect(await factory.creatorFeesOwed(token)).to.be.gt(0n);

    const owed = await factory.creatorFeesOwed(token);
    await expect(factory.connect(creator).claimCreatorFees(token)).to.changeEtherBalance(
      creator,
      owed,
    );
    expect(await factory.creatorFeesOwed(token)).to.equal(0n);
  });

  it("graduates at production scale: fixed seed, remainder to creator, LP burned, permissionless", async function () {
    const { factory, weth, pm, creator, buyer1, stranger, scale } = await deployFactory();
    const token = await createToken(factory, creator);
    const tokenC = await ethers.getContractAt("PBToken", token);
    const ready = await buyToReady(factory, token, buyer1, scale);
    const reserve: bigint = ready.ethReserve;
    const tokenReserve: bigint = ready.tokenReserve;
    expect(reserve).to.be.gte(scale.threshold);

    // A role-less stranger triggers graduation — no owner, no graduator role.
    const tx = await factory.connect(stranger).graduate(token);
    const receipt = await tx.wait();
    const grad = parsedEvents(factory, receipt).find((e: any) => e.name === "Graduated");
    expect(grad, "Graduated event").to.not.equal(undefined);
    expect(grad.args.ethReserve).to.equal(reserve);
    expect(grad.args.seedDesired).to.equal(scale.seed);
    expect(grad.args.seedUsed).to.equal(scale.seed); // mock places 100%
    expect(grad.args.tokenAmount).to.equal(tokenReserve);
    expect(grad.args.creatorShare).to.equal(reserve - scale.seed);

    const info = await factory.tokens(token);
    expect(info.graduated).to.equal(true);
    expect(info.ethReserve).to.equal(0n);
    expect(info.graduatedPool).to.equal(grad.args.pool);
    expect(info.graduatedPositionId).to.equal(1n);

    // LP is burned — permanently, to the dead address.
    expect(await pm.ownerOf(1n)).to.equal(DEAD);
    // Pool holds exactly the seed side and all remaining tokens.
    expect(await weth.balanceOf(await pm.getAddress())).to.equal(scale.seed);
    expect(await tokenC.balanceOf(await pm.getAddress())).to.equal(tokenReserve);
    expect(await weth.balanceOf(await factory.getAddress())).to.equal(0n);

    // Pool initialized at the curve's exit ratio.
    const tokenIsToken0 =
      token.toLowerCase() < (await weth.getAddress()).toLowerCase();
    const expected = expectedSqrtPriceX96(tokenIsToken0, scale.seed, tokenReserve);
    const actual: bigint = await pm.lastSqrtPriceX96();
    const diff = actual > expected ? actual - expected : expected - actual;
    expect(diff).to.be.lte(expected / 1_000_000n + 2n);

    // Payout accrues to the recorded creator only, and claims exactly once.
    expect(await factory.creatorGraduationOwed(token)).to.equal(reserve - scale.seed);
    await expect(factory.connect(stranger).claimGraduationPayout(token)).to.be.revertedWith(
      "PBTokenFactoryV2: not creator",
    );
    await expect(factory.connect(creator).claimGraduationPayout(token)).to.changeEtherBalance(
      creator,
      reserve - scale.seed,
    );
    await expect(factory.connect(creator).claimGraduationPayout(token)).to.be.revertedWith(
      "PBTokenFactoryV2: no payout to claim",
    );

    // Terminal state: no more trading, no second graduation.
    await expect(
      factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.1") }),
    ).to.be.revertedWith("PBTokenFactoryV2: token graduating");
    await expect(factory.connect(stranger).graduate(token)).to.be.revertedWith(
      "PBTokenFactoryV2: already graduated",
    );
  });

  it("graduates identically at the Sepolia rehearsal scale (1:1000)", async function () {
    const { factory, creator, buyer1, stranger, scale } = await deployFactory(REHEARSAL);
    const token = await createToken(factory, creator);
    const ready = await buyToReady(factory, token, buyer1, scale);
    const reserve: bigint = ready.ethReserve;

    const tx = await factory.connect(stranger).graduate(token);
    const receipt = await tx.wait();
    const grad = parsedEvents(factory, receipt).find((e: any) => e.name === "Graduated");
    expect(grad.args.seedDesired).to.equal(REHEARSAL.seed);
    expect(grad.args.seedUsed).to.equal(REHEARSAL.seed);
    // Accounting identity holds exactly at test scale: pool + creator == reserve.
    expect(grad.args.seedUsed + grad.args.creatorShare).to.equal(reserve);
    expect(await factory.creatorGraduationOwed(token)).to.equal(reserve - REHEARSAL.seed);
    // The creator share at this scale is the 2.8-ETH-equivalent leg (÷1000),
    // modulo the small overshoot of the crossing buy.
    expect(grad.args.creatorShare).to.be.gte(2_732_673_483_776_117n);
    expect(grad.args.creatorShare).to.be.lt(2_732_673_483_776_117n + REHEARSAL.seed / 10n);
  });

  it("accounts mint dust to the creator and refuses a thin seed", async function () {
    const { factory, weth, pm, creator, buyer1, stranger, scale } = await deployFactory();
    const token = await createToken(factory, creator);
    const tokenC = await ethers.getContractAt("PBToken", token);
    const ready = await buyToReady(factory, token, buyer1, scale);
    const reserve: bigint = ready.ethReserve;
    const tokenReserve: bigint = ready.tokenReserve;

    // Mint places only 99.5%: graduation still completes; the unplaced
    // seed dust is unwrapped and lands in the creator's proceeds — every
    // reserve wei is either in the pool or owed to the creator.
    await pm.setConsumptionBps(9950);
    const tx = await factory.connect(stranger).graduate(token);
    const receipt = await tx.wait();
    const grad = parsedEvents(factory, receipt).find((e: any) => e.name === "Graduated");
    const seedUsed: bigint = (scale.seed * 9950n) / 10_000n;
    expect(grad.args.seedUsed).to.equal(seedUsed);
    expect(grad.args.creatorShare).to.equal(reserve - seedUsed);
    expect(await weth.balanceOf(await factory.getAddress())).to.equal(0n);
    expect(await weth.balanceOf(await pm.getAddress())).to.equal(seedUsed);
    // Token-side dust stays in the factory (documented; no withdrawal path).
    const tokenUsed = (tokenReserve * 9950n) / 10_000n;
    expect(await tokenC.balanceOf(await factory.getAddress())).to.equal(
      tokenReserve - tokenUsed,
    );
    await expect(factory.connect(creator).claimGraduationPayout(token)).to.changeEtherBalance(
      creator,
      reserve - seedUsed,
    );

    // A mint that would place only 98% breaches the 99% floor: the whole
    // graduation reverts and the token stays ready (retryable), rather
    // than seeding a thinner pool.
    const token2 = await createToken(factory, creator, "Thin Seed", "THIN");
    await buyToReady(factory, token2, buyer1, scale);
    await pm.setConsumptionBps(9800);
    await expect(factory.connect(stranger).graduate(token2)).to.be.reverted;
    const info2 = await factory.tokens(token2);
    expect(info2.graduationReady).to.equal(true);
    expect(info2.graduated).to.equal(false);
    await pm.setConsumptionBps(10_000);
    await factory.connect(stranger).graduate(token2);
    expect((await factory.tokens(token2)).graduated).to.equal(true);
  });

  it("graduation completes for a creator that cannot receive ETH; payout stays claimable", async function () {
    const { factory, buyer1, stranger, scale } = await deployFactory();
    const helper = await ethers.deployContract("NonReceivingCreatorV2");
    await helper.waitForDeployment();
    const tx = await helper.createToken(factory, "NoReceive", "NOREC");
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    const token = created.args.tokenAddress as string;
    expect(created.args.creator).to.equal(await helper.getAddress());

    await buyToReady(factory, token, buyer1, scale);
    // Graduation pushes nothing to the creator, so it cannot be bricked.
    await factory.connect(stranger).graduate(token);
    const owed = await factory.creatorGraduationOwed(token);
    expect(owed).to.be.gt(0n);
    // The claim itself fails (the send fails) and the accrual survives.
    await expect(helper.claimPayout(factory, token)).to.be.revertedWith(
      "PBTokenFactoryV2: payout claim failed",
    );
    expect(await factory.creatorGraduationOwed(token)).to.equal(owed);
  });

  it("enforces creator-set anti-swarm guards: cap, cooldown, per-wallet scope", async function () {
    const { factory, creator, buyer1, buyer2 } = await deployFactory();
    const capBps = 100n; // 1% of supply = 10M tokens
    const cap = (SUPPLY * capBps) / 10_000n;
    const tx = await factory
      .connect(creator)
      .createTokenWithGuards("Guarded", "GRD", "guarded launch", "", "", "", "", capBps, 600, 0);
    const receipt = await tx.wait();
    const created = parsedEvents(factory, receipt).find((e: any) => e.name === "TokenCreated");
    const guards = parsedEvents(factory, receipt).find((e: any) => e.name === "GuardsSet");
    const token = created.args.tokenAddress as string;
    // guardUntilReserve defaulted to half the threshold.
    expect(guards.args.guardUntilReserve).to.equal(PROD.threshold / 2n);
    expect(guards.args.maxWalletBps).to.equal(capBps);
    expect(guards.args.cooldownSeconds).to.equal(600n);

    // First buy: size it under the cap via the quote.
    const gross1 = ethers.parseEther("0.0066");
    const [quoted] = await factory.getBuyQuote(token, gross1);
    expect(quoted).to.be.gt(0n);
    expect(quoted).to.be.lte(cap);
    await factory.connect(buyer1).buy(token, 0, { value: gross1 });
    expect(await factory.guardBought(token, buyer1.address)).to.equal(quoted);

    // Cooldown: an immediate second buy from the same wallet reverts…
    await expect(
      factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.001") }),
    ).to.be.revertedWith("PBTokenFactoryV2: buy cooldown");
    // …but a different wallet is unaffected.
    await factory.connect(buyer2).buy(token, 0, { value: ethers.parseEther("0.001") });

    // After the cooldown, a buy that would cross the cap reverts…
    await increaseTime(601);
    const bought: bigint = await factory.guardBought(token, buyer1.address);
    const room = cap - bought;
    expect(room).to.be.gt(0n);
    const [bigQuote] = await factory.getBuyQuote(token, ethers.parseEther("0.0066"));
    expect(bigQuote).to.be.gt(room);
    await expect(
      factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.0066") }),
    ).to.be.revertedWith("PBTokenFactoryV2: wallet cap");
    // …while a buy that fits inside the cap succeeds.
    const [smallQuote] = await factory.getBuyQuote(token, ethers.parseEther("0.0005"));
    expect(smallQuote).to.be.lte(room);
    await factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.0005") });

    // Sells are never blocked by guards (buyer2 sells inside its window).
    const tokenC = await ethers.getContractAt("PBToken", token);
    const bal2 = await tokenC.balanceOf(buyer2.address);
    await factory.connect(buyer2).sell(token, bal2 / 2n, 0);
  });

  it("guards lapse once the reserve reaches guardUntilReserve", async function () {
    const { factory, creator, buyer1, buyer2, scale } = await deployFactory(SMALL);
    const until = ethers.parseEther("0.02");
    const tx = await factory
      .connect(creator)
      .createTokenWithGuards("Lapse", "LPS", "guard lapse", "", "", "", "", 9000, 3600, until);
    const receipt = await tx.wait();
    const created = parsedEvents(factory, receipt).find((e: any) => e.name === "TokenCreated");
    const token = created.args.tokenAddress as string;

    await factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.012") });
    await factory.connect(buyer2).buy(token, 0, { value: ethers.parseEther("0.012") });
    const info = await factory.tokens(token);
    expect(info.ethReserve).to.be.gte(until);
    expect(info.ethReserve).to.be.lt(scale.threshold);

    // buyer1 is deep inside its 3600s cooldown, but guards have lapsed:
    // the buy goes through with no time travel.
    await factory.connect(buyer1).buy(token, 0, { value: ethers.parseEther("0.001") });
    expect(await factory.guardBought(token, buyer1.address)).to.be.gt(0n);
  });

  it("validates guard parameters at creation", async function () {
    const { factory, creator, scale } = await deployFactory();
    await expect(
      factory
        .connect(creator)
        .createTokenWithGuards("Bad", "BAD", "", "", "", "", "", 10_001, 0, 0),
    ).to.be.revertedWith("PBTokenFactoryV2: cap over 100%");
    await expect(
      factory
        .connect(creator)
        .createTokenWithGuards(
          "Bad",
          "BAD",
          "",
          "",
          "",
          "",
          "",
          100,
          0,
          scale.threshold + 1n,
        ),
    ).to.be.revertedWith("PBTokenFactoryV2: guard window past threshold");
  });

  it("keeps the v1 launch-fee discipline (exact amount, pull-based claim)", async function () {
    const { factory, owner, creator } = await deployFactory();
    const fee = ethers.parseEther("0.001");
    await factory.connect(owner).setLaunchFeeWei(fee);
    await expect(
      factory.connect(creator).createToken("Fee", "FEE", "", "", "", "", ""),
    ).to.be.revertedWith("PBTokenFactoryV2: launch fee");
    await factory.connect(creator).createToken("Fee", "FEE", "", "", "", "", "", { value: fee });
    expect(await factory.launchFeesOwed()).to.equal(fee);
    await expect(factory.connect(owner).claimLaunchFees()).to.changeEtherBalance(owner, fee);
  });

  it("refuses graduation before the threshold and for unknown tokens", async function () {
    const { factory, creator, stranger } = await deployFactory();
    const token = await createToken(factory, creator);
    await expect(factory.connect(stranger).graduate(token)).to.be.revertedWith(
      "PBTokenFactoryV2: not ready",
    );
    await expect(
      factory.connect(stranger).graduate("0x0000000000000000000000000000000000001234"),
    ).to.be.revertedWith("PBTokenFactoryV2: unknown token");
  });
});
