import { expect } from "chai";
import { ethers } from "hardhat";
import { anyValue } from "@nomicfoundation/hardhat-chai-matchers/withArgs";

describe("PBTokenFactory", function () {
  async function deployFixture() {
    const [owner, creator, trader, other] = await ethers.getSigners();
    const factory = await ethers.deployContract("PBTokenFactory");
    await factory.waitForDeployment();
    return { factory, owner, creator, trader, other };
  }

  async function createToken(factory: any, creator: any) {
    const tx = await factory.connect(creator).createToken(
      "Sepolia Signal",
      "SEPS",
      "A testnet token",
      "ipfs://image",
      "https://poorboy.ai",
      "poorboyai",
      "poorboyai",
    );
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((event: any) => event?.name === "TokenCreated");

    expect(created).to.not.equal(undefined);
    return {
      address: created.args.tokenAddress as string,
      receipt,
    };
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

  async function tokenFor(factory: any, address: string) {
    return ethers.getContractAt("PBToken", address);
  }

  it("creates a token, persists its info, and emits TokenCreated", async function () {
    const { factory, creator } = await deployFixture();
    const { address, receipt } = await createToken(factory, creator);
    const info = await factory.tokens(address);
    const token = await tokenFor(factory, address);

    expect(await factory.totalTokens()).to.equal(1n);
    expect(info.tokenAddress).to.equal(address);
    expect(info.creator).to.equal(creator.address);
    expect(info.ethReserve).to.equal(0n);
    expect(info.tokenReserve).to.equal(await factory.INITIAL_SUPPLY());
    expect(info.k).to.equal((await factory.VIRTUAL_ETH()) * (await factory.INITIAL_SUPPLY()));
    expect(await token.name()).to.equal("Sepolia Signal");
    expect(await token.symbol()).to.equal("SEPS");
    expect(await token.balanceOf(await factory.getAddress())).to.equal(await factory.INITIAL_SUPPLY());
    expect(parsedEvents(factory, receipt).filter((event: any) => event.name === "TokenCreated")).to.have
      .length(1);
  });

  it("matches buy quote math and accounts for the net reserve and both fees", async function () {
    const { factory, creator, trader } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const token = await tokenFor(factory, address);
    const buyValue = ethers.parseEther("1");
    const platformFee = buyValue * 100n / 10_000n;
    const creatorFee = buyValue * 50n / 10_000n;
    const netEth = buyValue - platformFee - creatorFee;
    const initialSupply = await factory.INITIAL_SUPPLY();
    const virtualEth = await factory.VIRTUAL_ETH();
    const k = (await factory.tokens(address)).k;
    const expectedTokenReserve = k / (virtualEth + netEth);
    const expectedTokensOut = initialSupply - expectedTokenReserve;
    const [quotedTokensOut] = await factory.getBuyQuote(address, buyValue);
    const creatorBefore = await ethers.provider.getBalance(creator.address);

    expect(quotedTokensOut).to.equal(expectedTokensOut);
    await expect(factory.connect(trader).buy(address, quotedTokensOut, { value: buyValue }))
      .to.emit(factory, "Trade")
      .withArgs(address, trader.address, true, buyValue, quotedTokensOut, anyValue, anyValue);

    const info = await factory.tokens(address);
    expect(info.ethReserve).to.equal(netEth);
    expect(info.tokenReserve).to.equal(expectedTokenReserve);
    expect(await token.balanceOf(trader.address)).to.equal(quotedTokensOut);
    expect(await factory.platformFeesAccrued()).to.equal(platformFee);
    // Pull-based (W0): the creator fee accrues in the factory; the creator's
    // wallet balance does not move during a trade.
    expect(await factory.creatorFeesOwed(address)).to.equal(creatorFee);
    expect(await ethers.provider.getBalance(creator.address)).to.equal(creatorBefore);
  });

  it("matches sell quote math and accounts for gross reserve reduction and fees", async function () {
    const { factory, creator, trader } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const token = await tokenFor(factory, address);
    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });

    const sellAmount = tokensOut / 2n;
    const infoBefore = await factory.tokens(address);
    const effectiveEth = infoBefore.ethReserve + await factory.VIRTUAL_ETH();
    const newTokenReserve = infoBefore.tokenReserve + sellAmount;
    const newEffectiveEth = infoBefore.k / newTokenReserve;
    const grossEthOut = effectiveEth - newEffectiveEth;
    const platformFee = grossEthOut * 100n / 10_000n;
    const creatorFee = grossEthOut * 50n / 10_000n;
    const expectedEthOut = grossEthOut - platformFee - creatorFee;
    const [quotedEthOut] = await factory.getSellQuote(address, sellAmount);
    const traderBefore = await ethers.provider.getBalance(trader.address);
    const creatorBefore = await ethers.provider.getBalance(creator.address);

    expect(quotedEthOut).to.equal(expectedEthOut);
    const sellTx = await factory.connect(trader).sell(address, sellAmount, quotedEthOut);
    const sellReceipt = await sellTx.wait();
    const gasCost = sellReceipt!.gasUsed * sellReceipt!.gasPrice;
    const infoAfter = await factory.tokens(address);

    expect(infoBefore.ethReserve - infoAfter.ethReserve).to.equal(grossEthOut);
    expect(infoAfter.tokenReserve).to.equal(newTokenReserve);
    expect(await token.balanceOf(trader.address)).to.equal(tokensOut - sellAmount);
    expect(await factory.platformFeesAccrued()).to.equal(
      buyValue * 100n / 10_000n + platformFee,
    );
    expect((await ethers.provider.getBalance(trader.address)) - traderBefore + gasCost).to.equal(
      expectedEthOut,
    );
    // Pull-based (W0): owed = the earlier buy's creator fee + this sell's.
    expect(await factory.creatorFeesOwed(address)).to.equal(
      buyValue * 50n / 10_000n + creatorFee,
    );
    expect(await ethers.provider.getBalance(creator.address)).to.equal(creatorBefore);
    expect(parsedEvents(factory, sellReceipt).filter((event: any) => event.name === "Trade")).to.have
      .length(1);
  });

  it("preserves reserves, quotes, and fee accounting across mixed trade sequences", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const token = await tokenFor(factory, address);
    const factoryAddress = await factory.getAddress();
    const tokenInitialSupply = await factory.INITIAL_SUPPLY();
    const virtualEth = await factory.VIRTUAL_ETH();
    const platformFeeBps = await factory.PLATFORM_FEE_BPS();
    const creatorFeeBps = await factory.CREATOR_FEE_BPS();
    const bpsBase = await factory.BPS_BASE();
    const k = (await factory.tokens(address)).k;

    const actions: Array<
      | { kind: "buy"; actor: any; ethIn: bigint }
      | { kind: "sell"; actor: any; divisor: bigint }
    > = [
      { kind: "buy", actor: trader, ethIn: ethers.parseEther("0.40") },
      { kind: "buy", actor: other, ethIn: ethers.parseEther("0.25") },
      { kind: "sell", actor: trader, divisor: 3n },
      { kind: "buy", actor: trader, ethIn: ethers.parseEther("0.70") },
      { kind: "sell", actor: other, divisor: 2n },
      { kind: "buy", actor: other, ethIn: ethers.parseEther("0.55") },
      { kind: "sell", actor: trader, divisor: 4n },
      { kind: "buy", actor: trader, ethIn: ethers.parseEther("0.85") },
      { kind: "sell", actor: other, divisor: 3n },
      { kind: "buy", actor: other, ethIn: ethers.parseEther("0.30") },
      { kind: "sell", actor: trader, divisor: 2n },
      { kind: "sell", actor: other, divisor: 2n },
    ];

    for (const action of actions) {
      const infoBefore = await factory.tokens(address);
      const platformFeesBefore = await factory.platformFeesAccrued();
      const factoryBalanceBefore = await ethers.provider.getBalance(factoryAddress);
      const creatorBalanceBefore = await ethers.provider.getBalance(creator.address);
      const creatorFeesOwedBefore = await factory.creatorFeesOwed(address);
      const actorTokenBalanceBefore = await token.balanceOf(action.actor.address);
      const actorEthBalanceBefore = await ethers.provider.getBalance(action.actor.address);
      let expectedTokenAmount: bigint;
      let expectedEthAmount: bigint;
      let expectedGrossEthOut = 0n;
      let expectedPlatformFee: bigint;
      let expectedCreatorFee: bigint;
      let receipt: any;

      if (action.kind === "buy") {
        const platformFee = (action.ethIn * platformFeeBps) / bpsBase;
        const creatorFee = (action.ethIn * creatorFeeBps) / bpsBase;
        const netEth = action.ethIn - platformFee - creatorFee;
        const expectedTokenReserve = k / (infoBefore.ethReserve + virtualEth + netEth);
        const expectedTokensOut = infoBefore.tokenReserve - expectedTokenReserve;
        const [quotedTokensOut, quotedPrice] = await factory.getBuyQuote(address, action.ethIn);

        expect(quotedTokensOut).to.equal(expectedTokensOut);
        expect(quotedTokensOut).to.be.gt(0n);

        expectedTokenAmount = quotedTokensOut;
        expectedEthAmount = action.ethIn;
        expectedPlatformFee = platformFee;
        expectedCreatorFee = creatorFee;
        const tx = await factory.connect(action.actor).buy(address, quotedTokensOut, {
          value: action.ethIn,
        });
        receipt = await tx.wait();
        const tradeEvents = parsedEvents(factory, receipt).filter(
          (event: any) => event.name === "Trade",
        );
        expect(tradeEvents).to.have.length(1);
        expect(tradeEvents[0].args.ethAmount).to.equal(action.ethIn);
        expect(tradeEvents[0].args.tokenAmount).to.equal(quotedTokensOut);
        expect(tradeEvents[0].args.newPrice).to.equal(quotedPrice);
        expectedEthAmount = netEth;
      } else {
        const sellAmount = actorTokenBalanceBefore / action.divisor;
        expect(sellAmount).to.be.gt(0n);
        const newTokenReserve = infoBefore.tokenReserve + sellAmount;
        const grossEthOut =
          infoBefore.ethReserve + virtualEth - (k / newTokenReserve);
        const platformFee = (grossEthOut * platformFeeBps) / bpsBase;
        const creatorFee = (grossEthOut * creatorFeeBps) / bpsBase;
        const netEthOut = grossEthOut - platformFee - creatorFee;
        const [quotedEthOut, quotedPrice] = await factory.getSellQuote(address, sellAmount);

        expect(quotedEthOut).to.equal(netEthOut);
        expect(grossEthOut <= infoBefore.ethReserve).to.equal(true);
        expect(netEthOut + creatorFee).to.be.lte(infoBefore.ethReserve);

        expectedTokenAmount = sellAmount;
        expectedEthAmount = quotedEthOut;
        expectedGrossEthOut = grossEthOut;
        expectedPlatformFee = platformFee;
        expectedCreatorFee = creatorFee;
        const tx = await factory.connect(action.actor).sell(address, sellAmount, quotedEthOut);
        receipt = await tx.wait();
        const tradeEvents = parsedEvents(factory, receipt).filter(
          (event: any) => event.name === "Trade",
        );
        expect(tradeEvents).to.have.length(1);
        expect(tradeEvents[0].args.ethAmount).to.equal(quotedEthOut);
        expect(tradeEvents[0].args.tokenAmount).to.equal(sellAmount);
        expect(tradeEvents[0].args.newPrice).to.equal(quotedPrice);
      }

      const infoAfter = await factory.tokens(address);
      const platformFeesAfter = await factory.platformFeesAccrued();
      const factoryBalanceAfter = await ethers.provider.getBalance(factoryAddress);
      const creatorBalanceAfter = await ethers.provider.getBalance(creator.address);
      const creatorFeesOwedAfter = await factory.creatorFeesOwed(address);
      const actorTokenBalanceAfter = await token.balanceOf(action.actor.address);
      const actorEthBalanceAfter = await ethers.provider.getBalance(action.actor.address);

      if (action.kind === "buy") {
        const netEth = expectedEthAmount;
        expect(infoAfter.ethReserve - infoBefore.ethReserve).to.equal(netEth);
        expect(infoBefore.tokenReserve - infoAfter.tokenReserve).to.equal(expectedTokenAmount);
        expect(actorTokenBalanceAfter - actorTokenBalanceBefore).to.equal(expectedTokenAmount);
        // Pull-based (W0): the full buy value stays in the factory —
        // net reserve + platform accrual + creator accrual.
        expect(factoryBalanceAfter - factoryBalanceBefore).to.equal(
          netEth + expectedPlatformFee + expectedCreatorFee,
        );
      } else {
        const gasCost = receipt!.gasUsed * receipt!.gasPrice;
        expect(infoBefore.ethReserve - infoAfter.ethReserve).to.equal(expectedGrossEthOut);
        expect(infoAfter.tokenReserve - infoBefore.tokenReserve).to.equal(expectedTokenAmount);
        expect(actorTokenBalanceBefore - actorTokenBalanceAfter).to.equal(expectedTokenAmount);
        expect(actorEthBalanceAfter - actorEthBalanceBefore + gasCost).to.equal(expectedEthAmount);
        // Pull-based (W0): only the seller's net ETH leaves the factory;
        // the creator fee stays behind as an accrual.
        expect(factoryBalanceBefore - factoryBalanceAfter).to.equal(
          expectedEthAmount,
        );
        expect(expectedEthAmount + expectedCreatorFee).to.be.lte(infoBefore.ethReserve);
      }

      expect(platformFeesAfter - platformFeesBefore).to.equal(expectedPlatformFee);
      // Pull-based (W0): the creator fee accrues in the factory and the
      // creator's wallet balance never moves during a trade.
      expect(creatorFeesOwedAfter - creatorFeesOwedBefore).to.equal(expectedCreatorFee);
      expect(creatorBalanceAfter).to.equal(creatorBalanceBefore);
      expect(await token.balanceOf(factoryAddress)).to.equal(infoAfter.tokenReserve);
      expect(factoryBalanceAfter).to.equal(
        infoAfter.ethReserve + platformFeesAfter + creatorFeesOwedAfter,
      );
      expect(infoAfter.tokenReserve).to.equal(
        action.kind === "buy"
          ? infoBefore.tokenReserve - expectedTokenAmount
          : infoBefore.tokenReserve + expectedTokenAmount,
      );
    }

    expect(await token.balanceOf(factoryAddress)).to.equal(
      (await factory.tokens(address)).tokenReserve,
    );
    expect((await factory.tokens(address)).tokenReserve).to.be.lt(tokenInitialSupply);
  });

  it("withdraws accrued platform fees only through the owner", async function () {
    const { factory, owner, creator, trader, other } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });

    const accrued = await factory.platformFeesAccrued();
    const ownerBefore = await ethers.provider.getBalance(owner.address);
    await expect(factory.connect(other).withdrawPlatformFees())
      .to.be.revertedWith("PBTokenFactory: not owner");

    const withdrawTx = await factory.withdrawPlatformFees();
    const withdrawReceipt = await withdrawTx.wait();
    const gasCost = withdrawReceipt!.gasUsed * withdrawReceipt!.gasPrice;

    expect(await factory.platformFeesAccrued()).to.equal(0n);
    expect((await ethers.provider.getBalance(owner.address)) - ownerBefore + gasCost).to.equal(accrued);
  });

  it("rejects unknown tokens, zero-value trades, and sells without enough reserve", async function () {
    const { factory, creator, trader } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const token = await tokenFor(factory, address);
    const unknown = ethers.Wallet.createRandom().address;

    await expect(factory.connect(trader).buy(unknown, 0n, { value: 1n }))
      .to.be.revertedWith("PBTokenFactory: unknown token");
    await expect(factory.connect(trader).sell(unknown, 1n, 0n))
      .to.be.revertedWith("PBTokenFactory: unknown token");
    await expect(factory.connect(trader).buy(address, 0n))
      .to.be.revertedWith("PBTokenFactory: send ETH to buy");
    await expect(factory.connect(trader).sell(address, 0n, 0n))
      .to.be.revertedWith("PBTokenFactory: zero token amount");

    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });

    // Seed an impossible local-only balance so the factory's reserve guard is
    // exercised instead of PBToken's ordinary insufficient-balance guard.
    const balanceSlot = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(["address", "uint256"], [trader.address, 4n]),
    );
    await ethers.provider.send("hardhat_setStorageAt", [
      address,
      balanceSlot,
      ethers.zeroPadValue(ethers.toBeHex(await factory.INITIAL_SUPPLY()), 32),
    ]);
    await expect(factory.connect(trader).sell(address, await factory.INITIAL_SUPPLY(), 0n))
      .to.be.revertedWith("PBTokenFactory: insufficient reserve");
    expect(await token.balanceOf(trader.address)).to.equal(await factory.INITIAL_SUPPLY());
  });

  it("rejects buy and sell transactions when the slippage minimum is missed", async function () {
    const { factory, creator, trader } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const buyValue = ethers.parseEther("0.1");
    const [buyQuote] = await factory.getBuyQuote(address, buyValue);

    await expect(
      factory.connect(trader).buy(address, buyQuote + 1n, { value: buyValue }),
    ).to.be.revertedWith("PBTokenFactory: slippage exceeded");

    await factory.connect(trader).buy(address, buyQuote, { value: buyValue });
    const token = await tokenFor(factory, address);
    const balance = await token.balanceOf(trader.address);
    const [sellQuote] = await factory.getSellQuote(address, balance);

    await expect(
      factory.connect(trader).sell(address, balance, sellQuote + 1n),
    ).to.be.revertedWith("PBTokenFactory: slippage exceeded");
    expect(await token.balanceOf(trader.address)).to.equal(balance);
  });

  it("emits graduation once, preserves exact reserves, and blocks all post-graduation trading", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const { address } = await createToken(factory, creator);
    const threshold = await factory.GRADUATION_THRESHOLD();
    const buyValue = threshold * 10_000n / 9_850n + 1n;
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    const buyTx = await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    const buyReceipt = await buyTx.wait();
    const infoBefore = await factory.tokens(address);
    const token = await tokenFor(factory, address);
    const readyEvents = parsedEvents(factory, buyReceipt).filter(
      (event: any) => event.name === "GraduationReady",
    );

    expect(readyEvents).to.have.length(1);
    expect(readyEvents[0].args.ethReserve).to.equal(infoBefore.ethReserve);
    expect(readyEvents[0].args.tokenReserve).to.equal(infoBefore.tokenReserve);
    expect(infoBefore.graduationReady).to.equal(true);
    expect(infoBefore.graduated).to.equal(false);
    expect(await factory.getGraduationProgress(address)).to.equal(100n);
    expect(await factory.getBuyQuote(address, 1n)).to.deep.equal([0n, 0n]);
    expect(await factory.getSellQuote(address, 1n)).to.deep.equal([0n, 0n]);

    await expect(
      factory.connect(other).buy(address, 0n, { value: ethers.parseEther("0.01") }),
    ).to.be.revertedWith("PBTokenFactory: token graduating");
    await expect(factory.connect(trader).sell(address, 1n, 0n))
      .to.be.revertedWith("PBTokenFactory: token graduating");

    const recipientEthBefore = await ethers.provider.getBalance(other.address);
    const recipientTokensBefore = await token.balanceOf(other.address);
    // Fully-qualified signature: W0 added a graduate(address) overload.
    const settleTx = await factory["graduate(address,address)"](address, other.address);
    const settleReceipt = await settleTx.wait();
    const settleEvents = parsedEvents(factory, settleReceipt);
    const ethAmount = infoBefore.ethReserve;
    const tokenAmount = infoBefore.tokenReserve;

    expect(settleEvents.filter((event: any) => event.name === "GraduationStarted")).to.have.length(1);
    expect(settleEvents.filter((event: any) => event.name === "Graduated")).to.have.length(1);
    expect(await ethers.provider.getBalance(other.address) - recipientEthBefore).to.equal(ethAmount);
    expect((await token.balanceOf(other.address)) - recipientTokensBefore).to.equal(tokenAmount);

    const infoAfter = await factory.tokens(address);
    expect(infoAfter.ethReserve).to.equal(0n);
    expect(infoAfter.tokenReserve).to.equal(0n);
    expect(infoAfter.graduated).to.equal(true);
    expect(await factory.getBuyQuote(address, 1n)).to.deep.equal([0n, 0n]);
    expect(await factory.getSellQuote(address, 1n)).to.deep.equal([0n, 0n]);
    await expect(factory["graduate(address,address)"](address, other.address))
      .to.be.revertedWith("PBTokenFactory: already graduated");
  });

  it("returns zero quotes for unknown tokens", async function () {
    const { factory } = await deployFixture();
    const unknown = ethers.Wallet.createRandom().address;

    expect(await factory.getBuyQuote(unknown, 1n)).to.deep.equal([0n, 0n]);
    expect(await factory.getSellQuote(unknown, 1n)).to.deep.equal([0n, 0n]);
    expect(await factory.getSpotPrice(unknown)).to.equal(0n);
    expect(await factory.getGraduationProgress(unknown)).to.equal(0n);
  });

  // ─── Creator fee split (EOD item 8, Rowdy's go 2026-10-30) ───────────
  async function createSplitToken(factory: any, creator: any, recipients: string[], bps: number[]) {
    const tx = await factory.connect(creator).createTokenWithSplit(
      "Split Signal",
      "SPLT",
      "A split testnet token",
      "ipfs://image",
      "https://poorboy.ai",
      "poorboyai",
      "poorboyai",
      recipients,
      bps,
    );
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((event: any) => event?.name === "TokenCreated");
    expect(created).to.not.equal(undefined);
    return { address: created.args.tokenAddress as string, receipt };
  }

  async function buyForFees(factory: any, trader: any, address: string, buyValue: bigint) {
    const [quotedTokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, quotedTokensOut, { value: buyValue });
    return quotedTokensOut;
  }

  it("stores a split at creation and emits FeeSplitSet", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const recipients = [creator.address, trader.address, other.address];
    const bps = [5000, 3000, 2000];
    const { address, receipt } = await createSplitToken(factory, creator, recipients, bps);

    expect(await factory.tokenSplitRecipients(address, 0)).to.equal(creator.address);
    expect(await factory.tokenSplitRecipients(address, 1)).to.equal(trader.address);
    expect(await factory.tokenSplitRecipients(address, 2)).to.equal(other.address);
    expect(await factory.tokenSplitBps(address, creator.address)).to.equal(5000n);
    expect(await factory.tokenSplitBps(address, trader.address)).to.equal(3000n);
    expect(await factory.tokenSplitBps(address, other.address)).to.equal(2000n);
    expect(parsedEvents(factory, receipt).filter((e: any) => e.name === "FeeSplitSet")).to.have.length(1);
  });

  it("splits one buy's creator fee across recipients by pull", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const recipients = [creator.address, trader.address, other.address];
    const bps = [5000, 3000, 2000];
    const { address } = await createSplitToken(factory, creator, recipients, bps);

    const buyValue = ethers.parseEther("1");
    await buyForFees(factory, trader, address, buyValue);
    const creatorFee = buyValue * 50n / 10_000n; // 0.005 ETH
    expect(await factory.creatorFeesOwed(address)).to.equal(creatorFee);

    const shares: Array<[any, bigint]> = [
      [creator, creatorFee * 5000n / 10_000n],
      [trader, creatorFee * 3000n / 10_000n],
      [other, creatorFee * 2000n / 10_000n],
    ];
    for (const [signer, share] of shares) {
      const before = await ethers.provider.getBalance(signer.address);
      const tx = await factory.connect(signer).claimCreatorFeeShare(address);
      const claimReceipt = await tx.wait();
      const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
      expect((await ethers.provider.getBalance(signer.address)) - before + gasCost).to.equal(share);
    }
    expect(await factory.creatorFeesOwed(address)).to.equal(0n);
    // Second claims have nothing left.
    await expect(factory.connect(creator).claimCreatorFeeShare(address))
      .to.be.revertedWith("PBTokenFactory: no share to claim");
  });

  it("reverts split creation on bad inputs", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const signers = await ethers.getSigners();
    const eleven = signers.slice(0, 11).map((s: any) => s.address);
    const meta = ["Split Signal", "SPLT", "A split testnet token", "ipfs://image", "https://poorboy.ai", "poorboyai", "poorboyai"] as const;
    const attempt = (r: string[], b: number[]) =>
      factory.connect(creator).createTokenWithSplit(...meta, r, b);

    await expect(attempt([creator.address, trader.address], [5000, 4000]))
      .to.be.revertedWith("PBTokenFactory: split must sum 10000");
    await expect(attempt([creator.address, creator.address], [5000, 5000]))
      .to.be.revertedWith("PBTokenFactory: split duplicate");
    await expect(attempt([creator.address, ethers.ZeroAddress], [5000, 5000]))
      .to.be.revertedWith("PBTokenFactory: split zero address");
    await expect(attempt([creator.address, trader.address], [0, 10000]))
      .to.be.revertedWith("PBTokenFactory: split zero share");
    await expect(attempt([creator.address], [5000, 5000]))
      .to.be.revertedWith("PBTokenFactory: split length mismatch");
    await expect(attempt([], []))
      .to.be.revertedWith("PBTokenFactory: split size");
    await expect(attempt(eleven, Array(11).fill(1000)))
      .to.be.revertedWith("PBTokenFactory: split size");
    // Ten recipients at 1000 bps each is exactly the max and passes.
    const ten = signers.slice(0, 10).map((s: any) => s.address);
    await expect(attempt(ten, Array(10).fill(1000))).to.not.be.reverted;
    expect(other).to.not.equal(undefined);
  });

  it("keeps the single-creator claim off split tokens and strangers off shares", async function () {
    const { factory, creator, trader, other, owner } = await deployFixture();
    const recipients = [creator.address, trader.address];
    const { address } = await createSplitToken(factory, creator, recipients, [6000, 4000]);
    await buyForFees(factory, trader, address, ethers.parseEther("1"));

    await expect(factory.connect(creator).claimCreatorFees(address))
      .to.be.revertedWith("PBTokenFactory: token has fee split");
    await expect(factory.connect(owner).claimCreatorFeeShare(address))
      .to.be.revertedWith("PBTokenFactory: not a split recipient");
    await expect(factory.connect(other).claimCreatorFeeShare(address))
      .to.be.revertedWith("PBTokenFactory: not a split recipient");
  });

  it("leaves division dust pooled and claimable only after more accrual", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const recipients = [creator.address, trader.address, other.address];
    const { address } = await createSplitToken(factory, creator, recipients, [3333, 3333, 3334]);

    // 2,000,200 wei in → creator fee exactly 10,001 wei (odd on purpose).
    await buyForFees(factory, trader, address, 2_000_200n);
    expect(await factory.creatorFeesOwed(address)).to.equal(10_001n);
    const expected = [3333n, 3333n, 3334n];
    for (let i = 0; i < 3; i++) {
      const signer = [creator, trader, other][i];
      const before = await ethers.provider.getBalance(signer.address);
      const tx = await factory.connect(signer).claimCreatorFeeShare(address);
      const claimReceipt = await tx.wait();
      const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
      expect((await ethers.provider.getBalance(signer.address)) - before + gasCost).to.equal(expected[i]);
    }
    // 1 wei of dust stays pooled; nobody can claim it yet.
    expect(await factory.creatorFeesOwed(address)).to.equal(1n);
    await expect(factory.connect(creator).claimCreatorFeeShare(address))
      .to.be.revertedWith("PBTokenFactory: no share to claim");
  });

  it("stores a split on presale launches too", async function () {
    const { factory, creator, trader } = await deployFixture();
    const allocation = 10_000_000n * 10n ** 18n;
    const hash = ethers.keccak256(ethers.toUtf8Bytes("split presale terms"));
    const tx = await factory.connect(creator).createTokenWithPresaleSplit(
      "Split Presale",
      "SPS",
      "A split presale token",
      "",
      "",
      "",
      "",
      allocation,
      hash,
      [creator.address, trader.address],
      [7000, 3000],
    );
    const receipt = await tx.wait();
    const created = parsedEvents(factory, receipt).find((e: any) => e.name === "TokenCreated");
    expect(created).to.not.equal(undefined);
    const address = created.args.tokenAddress as string;
    expect(await factory.tokenSplitBps(address, creator.address)).to.equal(7000n);
    expect(await factory.tokenSplitBps(address, trader.address)).to.equal(3000n);
  });

  it("leaves no-split tokens on the exact old claim path", async function () {
    const { factory, creator, trader } = await deployFixture();
    const { address } = await createToken(factory, creator);
    await buyForFees(factory, trader, address, ethers.parseEther("1"));
    const creatorFee = ethers.parseEther("1") * 50n / 10_000n;
    expect(await factory.creatorFeesOwed(address)).to.equal(creatorFee);
    const before = await ethers.provider.getBalance(creator.address);
    const tx = await factory.connect(creator).claimCreatorFees(address);
    const claimReceipt = await tx.wait();
    const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
    expect((await ethers.provider.getBalance(creator.address)) - before + gasCost).to.equal(creatorFee);
    expect(await factory.creatorFeesOwed(address)).to.equal(0n);
  });
});