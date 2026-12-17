import { expect } from "chai";
import { ethers } from "hardhat";

const ETH_LEG = ethers.ZeroAddress;

describe("PBBatchSend", function () {
  async function deployFixture() {
    const [sender, alice, bob, carol] = await ethers.getSigners();
    const batch = await ethers.deployContract("PBBatchSend");
    await batch.waitForDeployment();
    const batchAddr = await batch.getAddress();

    const tokenA = await ethers.deployContract("MockBatchToken", ["Token A", "TKA"]);
    await tokenA.waitForDeployment();
    const tokenB = await ethers.deployContract("MockBatchToken", ["Token B", "TKB"]);
    await tokenB.waitForDeployment();

    const E = (n: string) => ethers.parseEther(n);
    await tokenA.mint(sender.address, E("1000"));
    await tokenB.mint(sender.address, E("1000"));
    await tokenA.connect(sender).approve(batchAddr, ethers.MaxUint256);
    await tokenB.connect(sender).approve(batchAddr, ethers.MaxUint256);

    return { batch, batchAddr, tokenA, tokenB, sender, alice, bob, carol, E };
  }

  it("sends a mixed-token batch to different recipients, exactly", async function () {
    const { batch, tokenA, tokenB, alice, bob, E } = await deployFixture();
    const tx = await batch.batchSend([
      { token: await tokenA.getAddress(), to: alice.address, amount: E("10") },
      { token: await tokenB.getAddress(), to: bob.address, amount: E("25") },
    ]);
    await expect(tx).to.emit(batch, "BatchExecuted");
    expect(await tokenA.balanceOf(alice.address)).to.equal(E("10"));
    expect(await tokenB.balanceOf(bob.address)).to.equal(E("25"));
  });

  it("matches the Doji shape: many tokens + an ETH leg to ONE recipient", async function () {
    const { batch, tokenA, tokenB, alice, E } = await deployFixture();
    const ethBefore = await ethers.provider.getBalance(alice.address);
    await batch.batchSend(
      [
        { token: await tokenA.getAddress(), to: alice.address, amount: E("5") },
        { token: await tokenB.getAddress(), to: alice.address, amount: E("7") },
        { token: ETH_LEG, to: alice.address, amount: E("0.5") },
      ],
      { value: E("0.5") },
    );
    expect(await tokenA.balanceOf(alice.address)).to.equal(E("5"));
    expect(await tokenB.balanceOf(alice.address)).to.equal(E("7"));
    expect(await ethers.provider.getBalance(alice.address)).to.equal(ethBefore + E("0.5"));
  });

  it("covers the airdrop shape: one token to many recipients", async function () {
    const { batch, tokenA, alice, bob, carol, E } = await deployFixture();
    await batch.batchSend([
      { token: await tokenA.getAddress(), to: alice.address, amount: E("1") },
      { token: await tokenA.getAddress(), to: bob.address, amount: E("2") },
      { token: await tokenA.getAddress(), to: carol.address, amount: E("3") },
    ]);
    expect(await tokenA.balanceOf(alice.address)).to.equal(E("1"));
    expect(await tokenA.balanceOf(bob.address)).to.equal(E("2"));
    expect(await tokenA.balanceOf(carol.address)).to.equal(E("3"));
  });

  it("reverts the WHOLE batch when a later leg lacks allowance — nothing moves", async function () {
    const { batch, batchAddr, tokenA, tokenB, sender, alice, bob, E } = await deployFixture();
    // Cut tokenB's allowance below the leg amount.
    await tokenB.connect(sender).approve(batchAddr, E("1"));
    await expect(
      batch.batchSend([
        { token: await tokenA.getAddress(), to: alice.address, amount: E("10") },
        { token: await tokenB.getAddress(), to: bob.address, amount: E("25") },
      ]),
    ).to.be.revertedWith("PBBatchSend: transfer failed");
    expect(await tokenA.balanceOf(alice.address)).to.equal(0n);
    expect(await tokenB.balanceOf(bob.address)).to.equal(0n);
  });

  it("reverts when a token returns false instead of reverting", async function () {
    const { batch, tokenA, tokenB, alice, E } = await deployFixture();
    await tokenB.setTransferFromMode(1);
    await expect(
      batch.batchSend([
        { token: await tokenA.getAddress(), to: alice.address, amount: E("10") },
        { token: await tokenB.getAddress(), to: alice.address, amount: E("10") },
      ]),
    ).to.be.revertedWith("PBBatchSend: transfer failed");
    expect(await tokenA.balanceOf(alice.address)).to.equal(0n);
  });

  it("reverts when a token's transferFrom reverts", async function () {
    const { batch, tokenB, alice, E } = await deployFixture();
    await tokenB.setTransferFromMode(2);
    await expect(
      batch.batchSend([{ token: await tokenB.getAddress(), to: alice.address, amount: E("10") }]),
    ).to.be.revertedWith("PBBatchSend: transfer failed");
    expect(await tokenB.balanceOf(alice.address)).to.equal(0n);
  });

  it("rejects zero-amount legs, empty batches, zero recipients, and self-recipient", async function () {
    const { batch, batchAddr, tokenA, alice, E } = await deployFixture();
    const a = await tokenA.getAddress();
    await expect(batch.batchSend([{ token: a, to: alice.address, amount: 0n }])).to.be.revertedWith(
      "PBBatchSend: zero amount",
    );
    await expect(batch.batchSend([])).to.be.revertedWith("PBBatchSend: empty batch");
    await expect(
      batch.batchSend([{ token: a, to: ethers.ZeroAddress, amount: E("1") }]),
    ).to.be.revertedWith("PBBatchSend: zero recipient");
    await expect(batch.batchSend([{ token: a, to: batchAddr, amount: E("1") }])).to.be.revertedWith(
      "PBBatchSend: recipient is this contract",
    );
  });

  it("rejects batches over the leg cap", async function () {
    const { batch, tokenA, alice, E } = await deployFixture();
    const a = await tokenA.getAddress();
    const legs = Array.from({ length: 201 }, () => ({ token: a, to: alice.address, amount: E("0.001") }));
    await expect(batch.batchSend(legs)).to.be.revertedWith("PBBatchSend: batch too large");
  });

  it("requires msg.value to equal the ETH-leg total exactly", async function () {
    const { batch, alice, E } = await deployFixture();
    const leg = [{ token: ETH_LEG, to: alice.address, amount: E("0.5") }];
    await expect(batch.batchSend(leg, { value: E("0.4") })).to.be.revertedWith(
      "PBBatchSend: ETH total mismatch",
    );
    await expect(batch.batchSend(leg, { value: E("0.6") })).to.be.revertedWith(
      "PBBatchSend: ETH total mismatch",
    );
    // ETH attached with no ETH legs at all also reverts — nothing can stick.
    const { batch: batch2, tokenA, E: E2 } = await deployFixture();
    await expect(
      batch2.batchSend([{ token: await tokenA.getAddress(), to: alice.address, amount: E2("1") }], {
        value: E2("0.1"),
      }),
    ).to.be.revertedWith("PBBatchSend: ETH total mismatch");
  });

  it("reverts the whole batch when an ETH leg's recipient refuses ETH", async function () {
    const { batch, tokenA, alice, E } = await deployFixture();
    const noReceive = await tokenA.getAddress(); // a contract with no receive()
    await expect(
      batch.batchSend(
        [
          { token: await tokenA.getAddress(), to: alice.address, amount: E("10") },
          { token: ETH_LEG, to: noReceive, amount: E("0.1") },
        ],
        { value: E("0.1") },
      ),
    ).to.be.revertedWith("PBBatchSend: ETH leg failed");
    expect(await tokenA.balanceOf(alice.address)).to.equal(0n);
  });

  it("blocks reentrancy: a token that reenters mid-batch fails the whole batch", async function () {
    const { batch, batchAddr, tokenA, sender, alice, E } = await deployFixture();
    const rent = await ethers.deployContract("MockReentrantToken");
    await rent.waitForDeployment();
    const rentAddr = await rent.getAddress();
    await rent.setTarget(batchAddr);
    await rent.setAccomplice(await tokenA.getAddress());
    // Fund the reentrant token's inner batch: it holds accomplice tokens
    // and approves the batch contract to spend them.
    await tokenA.mint(rentAddr, E("10"));
    await rent.approveAccomplice(batchAddr, E("10"));
    // The outer batch's funds.
    await rent.mint(sender.address, E("100"));
    await rent.connect(sender).approve(batchAddr, ethers.MaxUint256);

    await expect(
      batch.batchSend([{ token: rentAddr, to: alice.address, amount: E("10") }]),
    ).to.be.revertedWith("PBBatchSend: transfer failed");
    expect(await rent.balanceOf(alice.address)).to.equal(0n);
    expect(await tokenA.balanceOf(sender.address)).to.equal(E("1000")); // inner batch never moved funds
  });

  it("holds nothing after a successful batch (no custody)", async function () {
    const { batch, batchAddr, tokenA, tokenB, alice, E } = await deployFixture();
    await batch.batchSend(
      [
        { token: await tokenA.getAddress(), to: alice.address, amount: E("10") },
        { token: await tokenB.getAddress(), to: alice.address, amount: E("10") },
        { token: ETH_LEG, to: alice.address, amount: E("0.25") },
      ],
      { value: E("0.25") },
    );
    expect(await tokenA.balanceOf(batchAddr)).to.equal(0n);
    expect(await tokenB.balanceOf(batchAddr)).to.equal(0n);
    expect(await ethers.provider.getBalance(batchAddr)).to.equal(0n);
  });
});
