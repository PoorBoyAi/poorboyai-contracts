import { expect } from "chai";
import { ethers } from "hardhat";

/**
 * PBFoundingHolder — soulbound badge proofs.
 * Minting is owner-only and sequential; EVERY transfer/approval path
 * reverts, including for the token's own owner; the cap is permanent.
 */
describe("PBFoundingHolder (soulbound)", function () {
  const NAME = "PoorBoyAI Founding Holder";
  const SYMBOL = "PBFH";
  const BASE = "https://poorboyai.com/nft/founding-holder/";
  const CAP = 298;

  async function deploy() {
    const [owner, alice, bob, carol] = await ethers.getSigners();
    const c = await ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE, CAP]);
    await c.waitForDeployment();
    return { c, owner, alice, bob, carol };
  }

  it("deploys with immutable params and zero minted", async function () {
    const { c, owner } = await deploy();
    expect(await c.owner()).to.equal(owner.address);
    expect(await c.name()).to.equal(NAME);
    expect(await c.symbol()).to.equal(SYMBOL);
    expect(await c.baseURI()).to.equal(BASE);
    expect(await c.supplyCap()).to.equal(CAP);
    expect(await c.totalMinted()).to.equal(0);
    expect(await c.totalSupply()).to.equal(0);
  });

  it("rejects a bad supply cap", async function () {
    await expect(
      ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE, 0]),
    ).to.be.revertedWith("PBFoundingHolder: bad supply cap");
    await expect(
      ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE, 50_001]),
    ).to.be.revertedWith("PBFoundingHolder: bad supply cap");
  });

  it("mints sequentially numbered badges, 1-based, in order", async function () {
    const { c, alice, bob } = await deploy();
    await c.mint(alice.address);
    await c.mint(bob.address);
    expect(await c.totalMinted()).to.equal(2);
    expect(await c.ownerOf(1)).to.equal(alice.address);
    expect(await c.ownerOf(2)).to.equal(bob.address);
    expect(await c.balanceOf(alice.address)).to.equal(1);
    expect(await c.balanceOf(bob.address)).to.equal(1);
  });

  it("mintBatch mints the next slice in order and resumes numbering", async function () {
    const { c, alice, bob, carol } = await deploy();
    await c.mintBatch([alice.address, bob.address]);
    await c.mintBatch([carol.address]);
    expect(await c.ownerOf(1)).to.equal(alice.address);
    expect(await c.ownerOf(2)).to.equal(bob.address);
    expect(await c.ownerOf(3)).to.equal(carol.address);
    expect(await c.totalMinted()).to.equal(3);
  });

  it("non-owner cannot mint (single or batch)", async function () {
    const { c, alice, bob } = await deploy();
    await expect(c.connect(alice).mint(bob.address)).to.be.revertedWith(
      "PBFoundingHolder: not owner",
    );
    await expect(c.connect(alice).mintBatch([bob.address])).to.be.revertedWith(
      "PBFoundingHolder: not owner",
    );
  });

  it("refuses a zero-address mint and an empty batch", async function () {
    const { c } = await deploy();
    await expect(c.mint(ethers.ZeroAddress)).to.be.revertedWith(
      "PBFoundingHolder: zero recipient",
    );
    await expect(c.mintBatch([])).to.be.revertedWith("PBFoundingHolder: empty batch");
  });

  it("tokenURI is baseURI + id + .json and reverts for unminted ids", async function () {
    const { c, alice } = await deploy();
    await c.mint(alice.address);
    expect(await c.tokenURI(1)).to.equal(`${BASE}1.json`);
    await expect(c.tokenURI(2)).to.be.revertedWith("PBFoundingHolder: nonexistent token");
    await expect(c.ownerOf(99)).to.be.revertedWith("PBFoundingHolder: nonexistent token");
  });

  it("SOULBOUND: the token's own owner cannot transfer it", async function () {
    const { c, alice, bob } = await deploy();
    await c.mint(alice.address);
    await expect(
      c.connect(alice).transferFrom(alice.address, bob.address, 1),
    ).to.be.revertedWith("PBFoundingHolder: soulbound");
    await expect(
      c.connect(alice)["safeTransferFrom(address,address,uint256)"](alice.address, bob.address, 1),
    ).to.be.revertedWith("PBFoundingHolder: soulbound");
    await expect(
      c
        .connect(alice)
        ["safeTransferFrom(address,address,uint256,bytes)"](alice.address, bob.address, 1, "0x"),
    ).to.be.revertedWith("PBFoundingHolder: soulbound");
    // ownership is untouched after every failed attempt
    expect(await c.ownerOf(1)).to.equal(alice.address);
    expect(await c.balanceOf(bob.address)).to.equal(0);
  });

  it("SOULBOUND: approvals revert and never exist", async function () {
    const { c, alice, bob } = await deploy();
    await c.mint(alice.address);
    await expect(c.connect(alice).approve(bob.address, 1)).to.be.revertedWith(
      "PBFoundingHolder: soulbound",
    );
    await expect(c.connect(alice).setApprovalForAll(bob.address, true)).to.be.revertedWith(
      "PBFoundingHolder: soulbound",
    );
    expect(await c.getApproved(1)).to.equal(ethers.ZeroAddress);
    expect(await c.isApprovedForAll(alice.address, bob.address)).to.equal(false);
  });

  it("SOULBOUND: even the contract owner cannot move a badge", async function () {
    const { c, owner, alice, bob } = await deploy();
    await c.mint(alice.address);
    await expect(c.connect(owner).transferFrom(alice.address, bob.address, 1)).to.be.revertedWith(
      "PBFoundingHolder: soulbound",
    );
  });

  it("the supply cap is permanent — owner minting stops at the cap", async function () {
    const [owner, alice] = await ethers.getSigners();
    const small = await ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE, 2]);
    await small.waitForDeployment();
    await small.mint(alice.address);
    await small.mintBatch([alice.address]);
    await expect(small.mint(alice.address)).to.be.revertedWith("PBFoundingHolder: sold out");
    await expect(small.mintBatch([alice.address])).to.be.revertedWith(
      "PBFoundingHolder: sold out",
    );
    expect(await small.totalMinted()).to.equal(2);
    expect(owner.address).to.not.equal("");
  });

  it("advertises ERC-165 / ERC-721 / ERC-721-metadata interfaces", async function () {
    const { c } = await deploy();
    expect(await c.supportsInterface("0x01ffc9a7")).to.equal(true);
    expect(await c.supportsInterface("0x80ac58cd")).to.equal(true);
    expect(await c.supportsInterface("0x5b5e139f")).to.equal(true);
    expect(await c.supportsInterface("0x2a55205a")).to.equal(false);
    expect(await c.supportsInterface("0xffffffff")).to.equal(false);
  });
});
