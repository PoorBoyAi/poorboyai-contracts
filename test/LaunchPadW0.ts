import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

// W0 additions (spec §5.2 + settled policy):
//  1. Graduator role — a dedicated hot key can settle graduations ONLY to
//     the owner-configured recipient, and holds no other power.
//  2. Pull-based creator fees — fees accrue in the factory; trades must not
//     revert when the creator address cannot receive ETH.
//  3. PBLiquidityLocker minimum lock duration of 180 days (6 months).

const DAY = 86_400n;

describe("LaunchPad W0 — graduator role", function () {
  async function deployFixture() {
    const [owner, creator, trader, graduator, worker, stranger] =
      await ethers.getSigners();
    const factory = await ethers.deployContract("PBTokenFactory");
    await factory.waitForDeployment();
    return { factory, owner, creator, trader, graduator, worker, stranger };
  }

  async function createToken(factory: any, creator: any) {
    const tx = await factory
      .connect(creator)
      .createToken("Grad Probe", "GRAD", "w0 probe", "", "", "", "");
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
    return created.args.tokenAddress as string;
  }

  async function driveToReady(factory: any, trader: any, address: string) {
    const threshold = await factory.GRADUATION_THRESHOLD();
    const buyValue = (threshold * 10_000n) / 9_850n + 1n;
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    const info = await factory.tokens(address);
    expect(info.graduationReady).to.equal(true);
    return info;
  }

  it("lets only the owner configure graduator and recipient", async function () {
    const { factory, graduator, worker, stranger } = await deployFixture();

    await expect(factory.connect(stranger).setGraduator(graduator.address))
      .to.be.revertedWith("PBTokenFactory: not owner");
    await expect(
      factory.connect(stranger).setGraduationRecipient(worker.address),
    ).to.be.revertedWith("PBTokenFactory: not owner");
    await expect(factory.setGraduationRecipient(ethers.ZeroAddress))
      .to.be.revertedWith("PBTokenFactory: zero address");

    await expect(factory.setGraduator(graduator.address))
      .to.emit(factory, "GraduatorUpdated")
      .withArgs(ethers.ZeroAddress, graduator.address);
    await expect(factory.setGraduationRecipient(worker.address))
      .to.emit(factory, "GraduationRecipientUpdated")
      .withArgs(ethers.ZeroAddress, worker.address);

    expect(await factory.graduator()).to.equal(graduator.address);
    expect(await factory.graduationRecipient()).to.equal(worker.address);
  });

  it("graduator settles via the no-arg path, paid only to the configured recipient", async function () {
    const { factory, creator, trader, graduator, worker, stranger } =
      await deployFixture();
    const address = await createToken(factory, creator);
    const token = await ethers.getContractAt("PBToken", address);
    const infoBefore = await driveToReady(factory, trader, address);

    await factory.setGraduator(graduator.address);
    await factory.setGraduationRecipient(worker.address);

    // A stranger cannot settle at all.
    await expect(factory.connect(stranger)["graduate(address)"](address))
      .to.be.revertedWith("PBTokenFactory: not authorized");
    // The graduator cannot use the owner-only explicit-recipient path —
    // it can never choose where a settlement goes.
    await expect(
      factory.connect(graduator)["graduate(address,address)"](
        address,
        stranger.address,
      ),
    ).to.be.revertedWith("PBTokenFactory: not owner");

    const workerEthBefore = await ethers.provider.getBalance(worker.address);
    await expect(factory.connect(graduator)["graduate(address)"](address))
      .to.emit(factory, "Graduated")
      .withArgs(
        address,
        worker.address,
        infoBefore.ethReserve,
        infoBefore.tokenReserve,
      );

    expect(
      (await ethers.provider.getBalance(worker.address)) - workerEthBefore,
    ).to.equal(infoBefore.ethReserve);
    expect(await token.balanceOf(worker.address)).to.equal(
      infoBefore.tokenReserve,
    );
    expect((await factory.tokens(address)).graduated).to.equal(true);
  });

  it("graduator holds no other power: no fee withdrawal, no role changes, no ownership", async function () {
    const { factory, creator, trader, graduator, worker } =
      await deployFixture();
    const address = await createToken(factory, creator);
    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    expect(await factory.platformFeesAccrued()).to.be.gt(0n);

    await factory.setGraduator(graduator.address);

    await expect(factory.connect(graduator).withdrawPlatformFees())
      .to.be.revertedWith("PBTokenFactory: not owner");
    await expect(factory.connect(graduator).setGraduator(graduator.address))
      .to.be.revertedWith("PBTokenFactory: not owner");
    await expect(
      factory.connect(graduator).setGraduationRecipient(worker.address),
    ).to.be.revertedWith("PBTokenFactory: not owner");
    await expect(factory.connect(graduator).transferOwnership(graduator.address))
      .to.be.revertedWith("PBTokenFactory: not owner");

    // Nothing moved.
    expect(await factory.platformFeesAccrued()).to.be.gt(0n);
    expect(await factory.graduator()).to.equal(graduator.address);
    expect(await factory.graduationRecipient()).to.equal(ethers.ZeroAddress);
  });

  it("no-arg graduation reverts until a recipient is configured; clearing the role revokes it", async function () {
    const { factory, creator, trader, graduator, worker } =
      await deployFixture();
    const address = await createToken(factory, creator);
    await driveToReady(factory, trader, address);

    await factory.setGraduator(graduator.address);
    // Recipient not yet configured — even the owner cannot use this path.
    await expect(factory["graduate(address)"](address))
      .to.be.revertedWith("PBTokenFactory: recipient not set");
    await expect(factory.connect(graduator)["graduate(address)"](address))
      .to.be.revertedWith("PBTokenFactory: recipient not set");

    // Configure, then clear the role: the ex-graduator is a stranger again.
    await factory.setGraduationRecipient(worker.address);
    await factory.setGraduator(ethers.ZeroAddress);
    await expect(factory.connect(graduator)["graduate(address)"](address))
      .to.be.revertedWith("PBTokenFactory: not authorized");

    // The owner's explicit-recipient fallback still settles.
    await factory["graduate(address,address)"](address, worker.address);
    expect((await factory.tokens(address)).graduated).to.equal(true);
  });
});

describe("LaunchPad W0 — pull-based creator fees", function () {
  async function deployFixture() {
    const [owner, creator, trader, other] = await ethers.getSigners();
    const factory = await ethers.deployContract("PBTokenFactory");
    await factory.waitForDeployment();
    return { factory, owner, creator, trader, other };
  }

  async function createToken(factory: any, creator: any) {
    const tx = await factory
      .connect(creator)
      .createToken("Fee Probe", "FEE", "w0 probe", "", "", "", "");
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
    return created.args.tokenAddress as string;
  }

  it("accrues fees across buys and sells; creator claims the exact total once", async function () {
    const { factory, creator, trader, other } = await deployFixture();
    const address = await createToken(factory, creator);

    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    const buyFee = (buyValue * 50n) / 10_000n;
    expect(await factory.creatorFeesOwed(address)).to.equal(buyFee);

    const sellAmount = tokensOut / 2n;
    const [ethOut] = await factory.getSellQuote(address, sellAmount);
    await factory.connect(trader).sell(address, sellAmount, ethOut);
    const owedAfterTrades = await factory.creatorFeesOwed(address);
    expect(owedAfterTrades).to.be.gt(buyFee);

    // Only the creator may claim this token's fees.
    await expect(factory.connect(other).claimCreatorFees(address))
      .to.be.revertedWith("PBTokenFactory: not creator");
    await expect(
      factory.connect(creator).claimCreatorFees(ethers.Wallet.createRandom().address),
    ).to.be.revertedWith("PBTokenFactory: unknown token");

    const creatorBefore = await ethers.provider.getBalance(creator.address);
    const claimTx = await factory.connect(creator).claimCreatorFees(address);
    const claimReceipt = await claimTx.wait();
    const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;

    await expect(claimTx)
      .to.emit(factory, "CreatorFeesClaimed")
      .withArgs(address, creator.address, owedAfterTrades);
    expect((await ethers.provider.getBalance(creator.address)) - creatorBefore + gasCost)
      .to.equal(owedAfterTrades);
    expect(await factory.creatorFeesOwed(address)).to.equal(0n);

    // A second claim has nothing to pay.
    await expect(factory.connect(creator).claimCreatorFees(address))
      .to.be.revertedWith("PBTokenFactory: no fees to claim");
  });

  it("trades never revert when the creator cannot receive ETH; the accrual survives a failed claim", async function () {
    const { factory, trader } = await deployFixture();
    const helper = await ethers.deployContract("NonReceivingCreator");
    await helper.waitForDeployment();

    const createTx = await helper.createToken(
      await factory.getAddress(),
      "NoReceive",
      "NOREC",
    );
    const createReceipt = await createTx.wait();
    const created = createReceipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((event: any) => event?.name === "TokenCreated");
    const address = created.args.tokenAddress as string;
    expect(created.args.creator).to.equal(await helper.getAddress());

    // Under the original push-based fee this buy reverted: transfer() to a
    // contract with no receive() fails. Pull-based: it must succeed.
    const buyValue = ethers.parseEther("0.5");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    const buyFee = (buyValue * 50n) / 10_000n;
    expect(await factory.creatorFeesOwed(address)).to.equal(buyFee);

    // Sells are equally unaffected.
    const sellAmount = tokensOut / 2n;
    const [ethOut] = await factory.getSellQuote(address, sellAmount);
    await factory.connect(trader).sell(address, sellAmount, ethOut);
    const owed = await factory.creatorFeesOwed(address);
    expect(owed).to.be.gt(buyFee);

    // The claim itself cannot succeed for this creator (it cannot receive),
    // and the failed claim must leave the accrual fully intact.
    await expect(helper.claim(await factory.getAddress(), address))
      .to.be.revertedWith("PBTokenFactory: fee claim failed");
    expect(await factory.creatorFeesOwed(address)).to.equal(owed);
  });
});

describe("LaunchPad W0 — PBLiquidityLocker minimum lock", function () {
  async function deployFixture() {
    const [owner, depositor, recipient] = await ethers.getSigners();
    const locker = await ethers.deployContract("PBLiquidityLocker");
    await locker.waitForDeployment();
    const nft = await ethers.deployContract("MockPositionNFT");
    await nft.waitForDeployment();
    return { locker, nft, owner, depositor, recipient };
  }

  async function latestTimestamp() {
    const block = await ethers.provider.getBlock("latest");
    return BigInt(block!.timestamp);
  }

  it("exposes a 180-day minimum and rejects shorter locks", async function () {
    const { locker, nft, depositor } = await deployFixture();
    expect(await locker.MIN_LOCK_DURATION()).to.equal(180n * DAY);

    const now = await latestTimestamp();
    await nft.mint(depositor.address, 1n);
    await nft.mint(depositor.address, 2n);

    // 30 days — a typical "short lock" — must be rejected.
    await expect(
      locker.connect(depositor).lock(
        await nft.getAddress(),
        1n,
        now + 30n * DAY,
      ),
    ).to.be.revertedWith("PBLiquidityLocker: lock below minimum duration");
    // One second below the minimum is still below it.
    await expect(
      locker.connect(depositor).lock(
        await nft.getAddress(),
        1n,
        now + 180n * DAY - 1n,
      ),
    ).to.be.revertedWith("PBLiquidityLocker: lock below minimum duration");
    // Nothing was pulled in by the rejected attempts.
    expect(await nft.ownerOf(1n)).to.equal(depositor.address);
  });

  it("accepts a lock at exactly the minimum; unlock still needs owner + elapsed time", async function () {
    const { locker, nft, owner, depositor, recipient } = await deployFixture();
    await nft.mint(depositor.address, 7n);

    // Pin the lock transaction's block timestamp so "exactly the minimum"
    // is exact: the lock call must land in a block stamped blockTs.
    const blockTs = (await time.latest()) + 10_000;
    await time.setNextBlockTimestamp(blockTs);
    const unlockTime = BigInt(blockTs) + 180n * DAY;

    await expect(
      locker.connect(depositor).lock(await nft.getAddress(), 7n, unlockTime),
    )
      .to.emit(locker, "LiquidityLocked")
      .withArgs(await nft.getAddress(), 7n, depositor.address, unlockTime);
    expect(await nft.ownerOf(7n)).to.equal(await locker.getAddress());

    // Too early, even for the owner.
    await expect(locker.unlock(7n, recipient.address))
      .to.be.revertedWith("PBLiquidityLocker: still locked");
    // Not the owner, even after the wait.
    await ethers.provider.send("evm_increaseTime", [Number(180n * DAY)]);
    await ethers.provider.send("evm_mine", []);
    await expect(locker.connect(depositor).unlock(7n, recipient.address))
      .to.be.revertedWith("PBLiquidityLocker: not owner");

    await expect(locker.unlock(7n, recipient.address))
      .to.emit(locker, "LiquidityUnlocked")
      .withArgs(await nft.getAddress(), 7n, recipient.address);
    expect(await nft.ownerOf(7n)).to.equal(recipient.address);
  });
});
