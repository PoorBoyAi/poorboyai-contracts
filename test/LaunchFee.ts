import { expect } from "chai";
import { ethers } from "hardhat";

// Launch fee (decided 2026-10-22, reversing the original free-creation
// policy): createToken requires msg.value == launchFeeWei exactly — a
// flat $1 anti-junk charge on every launch, every tier, no waivers.
// The contract cannot read USD, so the owner keeps launchFeeWei at
// ≈ $1 of ETH; 0 disables the fee (testnet convenience) and mainnet
// launches with it set ≈ $1 (W6 arm checklist verifies on-chain).
// Paid fees accrue pull-based in launchFeesOwed for the owner to claim.

const FEE_A = ethers.parseEther("0.0004"); // ≈ $1 at $2,500/ETH
const FEE_B = ethers.parseEther("0.0008");

describe("PBTokenFactory — launch fee", function () {
  async function deployFixture() {
    const [owner, creator, trader, stranger] = await ethers.getSigners();
    const factory = await ethers.deployContract("PBTokenFactory");
    await factory.waitForDeployment();
    return { factory, owner, creator, trader, stranger };
  }

  async function createToken(factory: any, creator: any, value: bigint) {
    const tx = await factory.connect(creator).createToken(
      "Fee Lane",
      "FEE1",
      "launch fee probe",
      "",
      "",
      "",
      "",
      { value },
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

  it("defaults to a zero fee: free creation works, any value sent reverts", async function () {
    const { factory, creator } = await deployFixture();
    expect(await factory.launchFeeWei()).to.equal(0n);
    expect(await factory.launchFeesOwed()).to.equal(0n);

    // With the fee disabled, sending even 1 wei is an overpay — exact means exact.
    await expect(
      factory.connect(creator).createToken("X", "X", "", "", "", "", "", { value: 1n }),
    ).to.be.revertedWith("PBTokenFactory: launch fee");

    await createToken(factory, creator, 0n);
    expect(await factory.totalTokens()).to.equal(1n);
    expect(await factory.launchFeesOwed()).to.equal(0n);
  });

  it("requires the exact fee: underpay and overpay revert, exact succeeds and accrues", async function () {
    const { factory, creator } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    expect(await factory.launchFeeWei()).to.equal(FEE_A);

    await expect(createToken(factory, creator, FEE_A - 1n))
      .to.be.revertedWith("PBTokenFactory: launch fee");
    await expect(createToken(factory, creator, FEE_A + 1n))
      .to.be.revertedWith("PBTokenFactory: launch fee");
    await expect(createToken(factory, creator, 0n))
      .to.be.revertedWith("PBTokenFactory: launch fee");
    expect(await factory.totalTokens()).to.equal(0n);
    expect(await factory.launchFeesOwed()).to.equal(0n);

    const { address, receipt } = await createToken(factory, creator, FEE_A);
    const paid = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .find((event: any) => event.name === "LaunchFeePaid");
    expect(paid.args.creator).to.equal(creator.address);
    expect(paid.args.tokenAddress).to.equal(address);
    expect(paid.args.amount).to.equal(FEE_A);
    expect(await factory.launchFeesOwed()).to.equal(FEE_A);

    // A second launch accrues on top; the factory holds exactly the sum.
    await createToken(factory, creator, FEE_A);
    expect(await factory.launchFeesOwed()).to.equal(FEE_A * 2n);
    expect(await ethers.provider.getBalance(await factory.getAddress()))
      .to.equal(FEE_A * 2n);
  });

  it("owner claims the exact accrual once; a second claim has nothing to pay", async function () {
    const { factory, owner, creator } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    await createToken(factory, creator, FEE_A);
    await createToken(factory, creator, FEE_A);
    const accrued = FEE_A * 2n;

    const ownerBefore = await ethers.provider.getBalance(owner.address);
    const claimTx = await factory.claimLaunchFees();
    const claimReceipt = await claimTx.wait();
    const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;

    await expect(claimTx)
      .to.emit(factory, "LaunchFeesClaimed")
      .withArgs(owner.address, accrued);
    expect(
      (await ethers.provider.getBalance(owner.address)) - ownerBefore + gasCost,
    ).to.equal(accrued);
    expect(await factory.launchFeesOwed()).to.equal(0n);

    await expect(factory.claimLaunchFees())
      .to.be.revertedWith("PBTokenFactory: no launch fees");
  });

  it("claim is fail-safe: a rejecting owner reverts with the accrual intact, then claims in full once receivable", async function () {
    const { factory, creator } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    await createToken(factory, creator, FEE_A);
    await createToken(factory, creator, FEE_A);
    const accrued = FEE_A * 2n;

    const helper = await ethers.deployContract("ToggleableFactoryOwner");
    await helper.waitForDeployment();
    const helperAddress = await helper.getAddress();
    await factory.transferOwnership(helperAddress);
    expect(await factory.owner()).to.equal(helperAddress);

    // The new owner rejects plain ETH: the claim must fail AND keep the
    // accrual fully intact — fees are never lost to a broken receiver.
    await expect(helper.claimLaunchFees(await factory.getAddress()))
      .to.be.revertedWith("PBTokenFactory: launch fee claim failed");
    expect(await factory.launchFeesOwed()).to.equal(accrued);
    expect(await ethers.provider.getBalance(helperAddress)).to.equal(0n);

    // Once it can receive, the same claim pays out in full.
    await helper.setAcceptsEth(true);
    await helper.claimLaunchFees(await factory.getAddress());
    expect(await factory.launchFeesOwed()).to.equal(0n);
    expect(await ethers.provider.getBalance(helperAddress)).to.equal(accrued);
  });

  it("only the owner can set the fee or claim launch fees", async function () {
    const { factory, creator, stranger } = await deployFixture();

    await expect(factory.connect(stranger).setLaunchFeeWei(FEE_A))
      .to.be.revertedWith("PBTokenFactory: not owner");
    await expect(factory.connect(stranger).claimLaunchFees())
      .to.be.revertedWith("PBTokenFactory: not owner");
    expect(await factory.launchFeeWei()).to.equal(0n);

    await expect(factory.setLaunchFeeWei(FEE_A))
      .to.emit(factory, "LaunchFeeUpdated")
      .withArgs(0n, FEE_A);
    await createToken(factory, creator, FEE_A);
    // Even the launch's own creator cannot claim the platform's fees.
    await expect(factory.connect(creator).claimLaunchFees())
      .to.be.revertedWith("PBTokenFactory: not owner");
    expect(await factory.launchFeesOwed()).to.equal(FEE_A);
  });

  it("a fee change applies to future launches only", async function () {
    const { factory, creator, trader } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    const { address } = await createToken(factory, creator, FEE_A);

    await expect(factory.setLaunchFeeWei(FEE_B))
      .to.emit(factory, "LaunchFeeUpdated")
      .withArgs(FEE_A, FEE_B);

    // The old amount no longer launches; the new amount does.
    await expect(createToken(factory, creator, FEE_A))
      .to.be.revertedWith("PBTokenFactory: launch fee");
    await createToken(factory, creator, FEE_B);
    expect(await factory.launchFeesOwed()).to.equal(FEE_A + FEE_B);

    // The already-launched token is untouched by the change: it trades.
    const buyValue = ethers.parseEther("0.1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    expect((await factory.tokens(address)).ethReserve).to.be.gt(0n);
  });

  it("setting the fee back to zero restores free creation", async function () {
    const { factory, creator } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    await createToken(factory, creator, FEE_A);

    await expect(factory.setLaunchFeeWei(0n))
      .to.emit(factory, "LaunchFeeUpdated")
      .withArgs(FEE_A, 0n);
    await createToken(factory, creator, 0n);
    expect(await factory.totalTokens()).to.equal(2n);
    expect(await factory.launchFeesOwed()).to.equal(FEE_A);
  });

  it("composes with curve flows: reserves and all three fee buckets stay exact, and claims drain to the reserve", async function () {
    const { factory, owner, creator, trader } = await deployFixture();
    await factory.setLaunchFeeWei(FEE_A);
    const { address } = await createToken(factory, creator, FEE_A);
    const factoryAddress = await factory.getAddress();

    const buyValue = ethers.parseEther("1");
    const [tokensOut] = await factory.getBuyQuote(address, buyValue);
    await factory.connect(trader).buy(address, tokensOut, { value: buyValue });
    const sellAmount = tokensOut / 2n;
    const [ethOut] = await factory.getSellQuote(address, sellAmount);
    await factory.connect(trader).sell(address, sellAmount, ethOut);

    const info = await factory.tokens(address);
    const platformAccrued = await factory.platformFeesAccrued();
    const creatorOwed = await factory.creatorFeesOwed(address);
    expect(await factory.launchFeesOwed()).to.equal(FEE_A);
    expect(platformAccrued).to.be.gt(0n);
    expect(creatorOwed).to.be.gt(0n);
    // The factory's balance is exactly reserve + the three accruals.
    expect(await ethers.provider.getBalance(factoryAddress)).to.equal(
      info.ethReserve + platformAccrued + creatorOwed + FEE_A,
    );

    // Each bucket claims through its own door; afterwards only the
    // curve reserve remains in the factory.
    await factory.connect(creator).claimCreatorFees(address);
    await factory.withdrawPlatformFees();
    await factory.claimLaunchFees();
    expect(await ethers.provider.getBalance(factoryAddress)).to.equal(info.ethReserve);
    expect(await factory.launchFeesOwed()).to.equal(0n);
    expect(await factory.platformFeesAccrued()).to.equal(0n);
    expect(await factory.creatorFeesOwed(address)).to.equal(0n);
    expect(owner.address).to.not.equal(ethers.ZeroAddress);
  });
});
