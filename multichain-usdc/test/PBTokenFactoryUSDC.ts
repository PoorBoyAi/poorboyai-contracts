import { expect } from "chai";
import { ethers } from "hardhat";

// Production terms (USDC raw units, 6 decimals) — the dollar translation
// of the ETH factory's v2 terms (see PBTokenFactoryUSDC.sol header):
// virtual 2,000 · seed 7,500 · threshold 12,500 (creator share ≈ 5,000).
const PROD = {
  threshold: 12_500_000_000n,
  seed: 7_500_000_000n,
  virtual: 2_000_000_000n,
};
// Fast test scale (same shape, 1:1000): virtual 2 · seed 7.5 · threshold 12.5 USDC.
const TEST = {
  threshold: 12_500_000n,
  seed: 7_500_000n,
  virtual: 2_000_000n,
};
const DEAD = "0x000000000000000000000000000000000000dEaD";
const SUPPLY = 1_000_000_000n * 10n ** 18n;
const USDC = (n: bigint) => n * 1_000_000n; // whole USDC → raw

describe("PBTokenFactoryUSDC", function () {
  async function deployFactory(scale = TEST) {
    const [owner, creator, buyer1, buyer2, stranger] = await ethers.getSigners();
    const usdc = await ethers.deployContract("MockUSDC", ["USD Coin (mock)", "USDC"]);
    await usdc.waitForDeployment();
    const pm = await ethers.deployContract("MockPositionManagerV2");
    await pm.waitForDeployment();
    const factory = await ethers.deployContract("PBTokenFactoryUSDC", [
      await usdc.getAddress(),
      await pm.getAddress(),
      scale.threshold,
      scale.seed,
      scale.virtual,
    ]);
    await factory.waitForDeployment();
    // Fund the trading wallets with mock USDC.
    for (const w of [creator, buyer1, buyer2, stranger]) {
      await usdc.mint(w.address, USDC(1_000n));
    }
    return { factory, usdc, pm, owner, creator, buyer1, buyer2, stranger, scale };
  }

  async function createToken(factory: any, creator: any, name = "USDC Coin", symbol = "USDCC") {
    const tx = await factory.connect(creator).createToken(name, symbol, "a usdc test coin", "", "", "", "");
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

  async function approveAndBuy(factory: any, usdc: any, buyer: any, token: string, gross: bigint, minOut = 0n) {
    await usdc.connect(buyer).approve(await factory.getAddress(), gross);
    return factory.connect(buyer).buy(token, gross, minOut);
  }

  /** Buy (single wallet) until the token is graduation-ready. */
  async function buyToThreshold(factory: any, usdc: any, buyer: any, token: string, scale: any) {
    for (let i = 0; i < 20; i++) {
      const info = await factory.tokens(token);
      if (info.graduationReady) return;
      const remainingNet = scale.threshold - info.quoteReserve;
      // gross up for the 1.5% combined fee, plus a hair
      const gross = (remainingNet * 10_000n) / 9_850n + 1_000n;
      await approveAndBuy(factory, usdc, buyer, token, gross);
    }
    throw new Error("never became ready");
  }

  it("exposes the per-chain config it was deployed with", async function () {
    const { factory, usdc, pm } = await deployFactory(PROD);
    expect(await factory.USDC()).to.equal(await usdc.getAddress());
    expect(await factory.POSITION_MANAGER()).to.equal(await pm.getAddress());
    expect(await factory.QUOTE_DECIMALS()).to.equal(6);
    expect(await factory.GRADUATION_THRESHOLD()).to.equal(PROD.threshold);
    expect(await factory.POOL_SEED()).to.equal(PROD.seed);
    expect(await factory.VIRTUAL_QUOTE()).to.equal(PROD.virtual);
  });

  it("creates a token with the full supply on the curve", async function () {
    const { factory, creator } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    const token = await ethers.getContractAt("PBToken", tokenAddr);
    expect(await token.balanceOf(await factory.getAddress())).to.equal(SUPPLY);
    const info = await factory.tokens(tokenAddr);
    expect(info.creator).to.equal(creator.address);
    expect(info.quoteReserve).to.equal(0n);
    expect(info.tokenReserve).to.equal(SUPPLY);
    expect(await factory.totalTokens()).to.equal(1n);
  });

  it("pulls the launch fee in USDC when one is set, and the owner can claim it", async function () {
    const { factory, usdc, owner, creator } = await deployFactory();
    await factory.connect(owner).setLaunchFeeUsdc(USDC(1n)); // $1 flat, as production intends
    const before = await usdc.balanceOf(creator.address);
    await usdc.connect(creator).approve(await factory.getAddress(), USDC(1n));
    await createToken(factory, creator);
    expect(await usdc.balanceOf(creator.address)).to.equal(before - USDC(1n));
    expect(await factory.launchFeesOwed()).to.equal(USDC(1n));
    const ownerBefore = await usdc.balanceOf(owner.address);
    await factory.connect(owner).claimLaunchFees();
    expect(await usdc.balanceOf(owner.address)).to.equal(ownerBefore + USDC(1n));
  });

  it("buys on the curve in USDC: quote-exact tokens out, 1% + 0.5% fees, reserve = net", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    const gross = USDC(100n);
    const [quotedOut] = await factory.getBuyQuote(tokenAddr, gross);
    const buyerUsdcBefore = await usdc.balanceOf(buyer1.address);
    await approveAndBuy(factory, usdc, buyer1, tokenAddr, gross, quotedOut);
    const token = await ethers.getContractAt("PBToken", tokenAddr);
    expect(await token.balanceOf(buyer1.address)).to.equal(quotedOut);
    expect(await usdc.balanceOf(buyer1.address)).to.equal(buyerUsdcBefore - gross);
    const info = await factory.tokens(tokenAddr);
    expect(info.quoteReserve).to.equal(gross - (gross * 150n) / 10_000n + ((gross * 100n) / 10_000n + (gross * 50n) / 10_000n - (gross * 150n) / 10_000n));
    expect(info.quoteReserve).to.equal(gross - (gross * 100n) / 10_000n - (gross * 50n) / 10_000n);
    expect(await factory.platformFeesAccrued()).to.equal((gross * 100n) / 10_000n);
    expect(await factory.creatorFeesOwed(tokenAddr)).to.equal((gross * 50n) / 10_000n);
  });

  it("reverts a buy with no USDC allowance", async function () {
    const { factory, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(10n), 0n)).to.be.reverted;
  });

  it("reverts a buy that misses its slippage floor, and the pull is rolled back", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    const before = await usdc.balanceOf(buyer1.address);
    await usdc.connect(buyer1).approve(await factory.getAddress(), USDC(10n));
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(10n), SUPPLY)).to.be.revertedWith(
      "PBTokenFactoryUSDC: slippage exceeded"
    );
    expect(await usdc.balanceOf(buyer1.address)).to.equal(before);
  });

  it("sells back into USDC at the quoted net amount", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    // 5 USDC stays well under the 12.5 USDC test threshold (100 would graduate it).
    await approveAndBuy(factory, usdc, buyer1, tokenAddr, USDC(5n));
    const token = await ethers.getContractAt("PBToken", tokenAddr);
    const held = await token.balanceOf(buyer1.address);
    const sellAmt = held / 4n;
    const [quotedOut] = await factory.getSellQuote(tokenAddr, sellAmt);
    const usdcBefore = await usdc.balanceOf(buyer1.address);
    const reserveBefore = (await factory.tokens(tokenAddr)).quoteReserve;
    await factory.connect(buyer1).sell(tokenAddr, sellAmt, quotedOut);
    expect(await usdc.balanceOf(buyer1.address)).to.equal(usdcBefore + quotedOut);
    expect((await factory.tokens(tokenAddr)).quoteReserve).to.be.lessThan(reserveBefore);
  });

  it("enforces the anti-swarm wallet cap on guarded launches", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tx = await factory
      .connect(creator)
      .createTokenWithGuards("Guarded", "GRD", "g", "", "", "", "", 100, 0, 0); // 1% of supply cap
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
    const tokenAddr = created.args.tokenAddress as string;
    // A 100 USDC buy at the start price buys far more than 1% of supply.
    await usdc.connect(buyer1).approve(await factory.getAddress(), USDC(100n));
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(100n), 0n)).to.be.revertedWith(
      "PBTokenFactoryUSDC: wallet cap"
    );
  });

  it("graduates: seeds the TOKEN/USDC pool, burns the LP NFT, creator share is pull-based USDC", async function () {
    const { factory, usdc, pm, creator, buyer1, stranger, scale } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await buyToThreshold(factory, usdc, buyer1, tokenAddr, scale);
    const info = await factory.tokens(tokenAddr);
    expect(info.graduationReady).to.equal(true);
    const reserveAtReady = info.quoteReserve;

    // Trading is paused once ready.
    await usdc.connect(buyer1).approve(await factory.getAddress(), USDC(1n));
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(1n), 0n)).to.be.revertedWith(
      "PBTokenFactoryUSDC: token graduating"
    );

    // A stranger may call graduate — permissionless, as v2.
    await factory.connect(stranger).graduate(tokenAddr);
    const after = await factory.tokens(tokenAddr);
    expect(after.graduated).to.equal(true);
    expect(after.graduatedPool).to.not.equal(ethers.ZeroAddress);
    // LP position NFT (id 1 in the mock manager) sits at the burn address.
    expect(await pm.ownerOf(1n)).to.equal(DEAD);
    // Mock PM consumed 100%: seedUsed == seed, creator share = reserve − seed.
    expect(await factory.creatorGraduationOwed(tokenAddr)).to.equal(reserveAtReady - scale.seed);
    // The pool side holds the seed USDC (pulled by the manager).
    expect(await usdc.balanceOf(await pm.getAddress())).to.equal(scale.seed);

    // Creator claims the payout in USDC.
    const creatorBefore = await usdc.balanceOf(creator.address);
    await factory.connect(creator).claimGraduationPayout(tokenAddr);
    expect(await usdc.balanceOf(creator.address)).to.equal(creatorBefore + (reserveAtReady - scale.seed));
    expect(await factory.creatorGraduationOwed(tokenAddr)).to.equal(0n);
  });

  it("graduation with a partially-placing mint keeps the dust in the creator share", async function () {
    const { factory, usdc, pm, creator, buyer1, scale } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await buyToThreshold(factory, usdc, buyer1, tokenAddr, scale);
    const reserveAtReady = (await factory.tokens(tokenAddr)).quoteReserve;
    await pm.setConsumptionBps(9_950n); // mint places 99.5% of desired (≥ the 99% floor)
    await factory.graduate(tokenAddr);
    const seedUsed = (scale.seed * 9_950n) / 10_000n;
    expect(await factory.creatorGraduationOwed(tokenAddr)).to.equal(reserveAtReady - seedUsed);
  });

  it("lets the creator claim trading fees and the owner withdraw platform fees, in USDC", async function () {
    const { factory, usdc, owner, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await approveAndBuy(factory, usdc, buyer1, tokenAddr, USDC(100n));
    const creatorOwed = await factory.creatorFeesOwed(tokenAddr);
    const creatorBefore = await usdc.balanceOf(creator.address);
    await factory.connect(creator).claimCreatorFees(tokenAddr);
    expect(await usdc.balanceOf(creator.address)).to.equal(creatorBefore + creatorOwed);

    const platform = await factory.platformFeesAccrued();
    const ownerBefore = await usdc.balanceOf(owner.address);
    await factory.connect(owner).withdrawPlatformFees();
    expect(await usdc.balanceOf(owner.address)).to.equal(ownerBefore + platform);
  });

  it("fails closed when the quote token misbehaves (false return / revert)", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await usdc.connect(buyer1).approve(await factory.getAddress(), USDC(10n));
    await usdc.setTransferMode(1); // transfers return false, move nothing
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(10n), 0n)).to.be.reverted;
    await usdc.setTransferMode(2); // transfers revert
    await expect(factory.connect(buyer1).buy(tokenAddr, USDC(10n), 0n)).to.be.reverted;
    await usdc.setTransferMode(0);
    await factory.connect(buyer1).buy(tokenAddr, USDC(10n), 0n); // healthy again
  });

  it("rejects trades on unknown tokens and oversells", async function () {
    const { factory, usdc, creator, buyer1 } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    await usdc.connect(buyer1).approve(await factory.getAddress(), USDC(10n));
    await expect(factory.connect(buyer1).buy(buyer1.address, USDC(10n), 0n)).to.be.revertedWith(
      "PBTokenFactoryUSDC: unknown token"
    );
    await expect(factory.connect(buyer1).sell(tokenAddr, 1n, 0n)).to.be.reverted;
  });

  it("REGRESSION (live Base Sepolia find): sqrtPrice stays exact in the token-is-token1 orientation at live scale", async function () {
    // The first live deployment (2026-12-16) reverted graduation inside
    // the REAL Uniswap position manager ("Price slippage check"): the
    // inherited v2 sqrtPrice helper's shifted intermediate silently
    // wrapped for a/b ≈ 3e20 (18-dec token vs 6-dec USDC, token sorted
    // as token1). This test pins the fixed helper at the exact live
    // scale and orientation.
    const LIVE = { threshold: 900_000n, seed: 600_000n, virtual: 200_000n };
    const [owner, creator, buyer] = await ethers.getSigners();
    const usdc = await ethers.deployContract("MockUSDC", ["USD Coin (mock)", "USDC"]);
    await usdc.waitForDeployment();
    const pm = await ethers.deployContract("MockPositionManagerV2");
    await pm.waitForDeployment();
    const factory = await ethers.deployContract("PBTokenFactoryUSDC", [
      await usdc.getAddress(), await pm.getAddress(), LIVE.threshold, LIVE.seed, LIVE.virtual,
    ]);
    await factory.waitForDeployment();
    await usdc.mint(buyer.address, 950_000n);
    // Force the failing orientation: token address ABOVE the USDC address.
    let tokenAddr = "";
    for (let i = 0; i < 12; i++) {
      tokenAddr = await createToken(factory, creator, "Orient " + i, "ORI" + i);
      if (tokenAddr.toLowerCase() > (await usdc.getAddress()).toLowerCase()) break;
    }
    expect(BigInt(tokenAddr)).to.be.greaterThan(BigInt(await usdc.getAddress()));
    await approveAndBuy(factory, usdc, buyer, tokenAddr, 100_000n);
    const token = await ethers.getContractAt("PBToken", tokenAddr);
    const held = await token.balanceOf(buyer.address);
    await factory.connect(buyer).sell(tokenAddr, held / 10n, 0n);
    let info = await factory.tokens(tokenAddr);
    const gross = ((LIVE.threshold - info.quoteReserve) * 10_000n) / 9_850n + 500n;
    await approveAndBuy(factory, usdc, buyer, tokenAddr, gross);
    info = await factory.tokens(tokenAddr);
    expect(info.graduationReady).to.equal(true);
    const tokenAmt = info.tokenReserve;
    await factory.graduate(tokenAddr);
    // Expected sqrtPriceX96 = isqrt((tokenAmt << 192) / seed), token1/token0.
    const expected = (() => {
      const q = (tokenAmt << 192n) / LIVE.seed;
      let x = 1n << BigInt(Math.ceil(q.toString(2).length / 2));
      let y = (x + q / x) / 2n;
      while (y < x) { x = y; y = (x + q / x) / 2n; }
      return x;
    })();
    const used = await pm.lastSqrtPriceX96();
    const diff = used > expected ? used - expected : expected - used;
    expect(diff * 1_000_000n).to.be.lessThan(expected); // within 1e-6 relative
    // At the correct price the mock mint consumes the full seed.
    expect(await factory.creatorGraduationOwed(tokenAddr)).to.equal(info.quoteReserve - LIVE.seed);
  });

  it("spot price and graduation progress read in USDC terms", async function () {
    const { factory, usdc, creator, buyer1, scale } = await deployFactory();
    const tokenAddr = await createToken(factory, creator);
    // At creation: price = VIRTUAL / SUPPLY (raw USDC per whole token ×1e18).
    expect(await factory.getSpotPrice(tokenAddr)).to.equal((scale.virtual * 10n ** 18n) / SUPPLY);
    expect(await factory.getGraduationProgress(tokenAddr)).to.equal(0n);
    await approveAndBuy(factory, usdc, buyer1, tokenAddr, USDC(100n));
    expect(await factory.getGraduationProgress(tokenAddr)).to.be.greaterThan(0n);
  });
});
