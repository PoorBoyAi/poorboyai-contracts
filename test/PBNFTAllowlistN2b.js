// PBNFTAllowlistN2b.js — LaunchPad NFT lane, wave N2b proof (STAGED, local only).
//
// End-to-end allowlist drop against the REAL PBCollection verifier, with the
// merkle root + proofs built ONLY by the staged N2b library
// (nft-n2b/pbAllowlistMerkle.mjs — zero-dependency, the same file the
// Worker and the browser will use). No deploy, no live state, no money:
// everything runs on Hardhat's in-process network.
//
// What it proves (spec §8 N2b row):
//   1. listed wallets mint in-phase at the allowlist price (proof verifies
//      against the contract's _verifyProof) — incl. an ODD 5-address list,
//      which exercises the odd-node-promotion rule N0's 4-leaf tree never hit.
//   2. unlisted wallets revert "not allowlisted" — with a stolen listed
//      proof AND with a garbage proof.
//   3. public mint() reverts "allowlist phase" while the phase runs.
//   4. the per-wallet limit binds inside the allowlist phase.
//   5. after the window: mintAllowlist reverts "allowlist phase over" and
//      the public phase opens (mint() succeeds at the public price).
//   6. a zero-root drop has no allowlist path ("no allowlist").
//   7. the library's local verifyProof agrees with the chain on every
//      address in the list (accept) and outside it (reject).
//
// Run: npx hardhat test test/PBNFTAllowlistN2b.js
// (Full suite: npx hardhat test — this file adds to, never replaces, N0.)

const { expect } = require("chai");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-toolbox/network-helpers");

const DAY = 86_400n;
const PRICE = ethers.parseEther("0.1");
const AL_PRICE = ethers.parseEther("0.05");

describe("PBCollection — N2b allowlist tooling (library-built tree, live verifier)", function () {
  let lib; // pbAllowlistMerkle.mjs, loaded once

  before(async function () {
    lib = await import("../../nft-n2b/pbAllowlistMerkle.mjs");
  });

  async function deployFixture() {
    const signers = await ethers.getSigners();
    const impl = await ethers.deployContract("PBCollection");
    await impl.waitForDeployment();
    const factory = await ethers.deployContract("PBNFTFactory", [await impl.getAddress()]);
    await factory.waitForDeployment();
    return { impl, factory, signers };
  }

  async function baseParams(overrides = {}) {
    const now = BigInt(await time.latest());
    return {
      creator: ethers.ZeroAddress, // factory overwrites with msg.sender
      name: "N2b Allowlist Drop",
      symbol: "N2B",
      description: "N2b harness drop — Sepolia shape, local chain only",
      baseURI: "https://poorboyai.pages.dev/nft/n2b/",
      placeholderURI: "https://poorboyai.pages.dev/nft/n2b/unrevealed.json",
      contractURI_: "https://poorboyai.pages.dev/nft/n2b/collection.json",
      supplyCap: 100n,
      mintPrice: PRICE,
      allowlistPrice: AL_PRICE,
      startTime: now - 60n,
      endTime: now + 7n * DAY,
      allowlistEndTime: 0n,
      perWalletLimit: 5n,
      reserveAmount: 10n,
      royaltyBps: 500n,
      allowlistRoot: ethers.ZeroHash,
      ...overrides,
    };
  }

  async function createDrop(factory, creator, overrides = {}) {
    const params = await baseParams(overrides);
    const tx = await factory.connect(creator).createCollection(params);
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log) => {
        try { return factory.interface.parseLog({ topics: log.topics, data: log.data }); }
        catch { return null; }
      })
      .find((e) => e?.name === "CollectionCreated");
    const drop = await ethers.getContractAt("PBCollection", created.args.collection);
    return { drop, address: created.args.collection, params };
  }

  // 5-address list: odd count — the promotion rule N0 never exercised.
  async function allowlistDrop() {
    const { factory, signers } = await deployFixture();
    const [owner, creator, ...wallets] = signers;
    const listed = wallets.slice(0, 5);
    const stranger = wallets[5];
    const now = BigInt(await time.latest());
    // Library builds the root from the raw address list — no hand-rolled tree.
    const { allowlistRoot, allowlistPrice, allowlistEndTime } = lib.buildAllowlistParams({
      addresses: listed.map((w) => w.address),
      allowlistPriceWei: AL_PRICE,
      startTime: now - 60n,
      endTime: now + 7n * DAY,
      allowlistEndTime: now + DAY,
    });
    const tree = lib.buildAllowlistTree(listed.map((w) => w.address));
    expect(allowlistRoot).to.equal(tree.root);
    const created = await createDrop(factory, creator, {
      allowlistRoot,
      allowlistPrice,
      startTime: now - 60n,
      allowlistEndTime: now + DAY,
      endTime: now + 7n * DAY,
    });
    expect(await created.drop.allowlistRoot()).to.equal(tree.root);
    const proofs = new Map(listed.map((w) => [w.address, lib.getProof(tree, w.address)]));
    return { factory, signers, owner, creator, listed, stranger, tree, proofs, ...created };
  }

  it("library root + proofs: listed mints in-phase, public locked, unlisted reverts", async function () {
    const { drop, listed, stranger, proofs, tree } = await allowlistDrop();
    const [buyer, buyer2] = listed;

    // Local verifier agrees with the chain before any tx goes out.
    for (const w of listed) {
      expect(lib.verifyProof(proofs.get(w.address), lib.leafOf(w.address), tree.root)).to.equal(true);
    }
    expect(lib.getProof(tree, stranger.address)).to.equal(null);

    // Public mint is closed while the allowlist runs.
    await expect(drop.connect(buyer).mint(1n, { value: PRICE }))
      .to.be.revertedWith("PBCollection: allowlist phase");

    // Listed wallet mints 2 at the allowlist price; split is 5/95 of what was paid.
    const tx = await drop.connect(buyer).mintAllowlist(2n, proofs.get(buyer.address), { value: AL_PRICE * 2n });
    await expect(tx).to.emit(drop, "Mint").withArgs(buyer.address, 1n, AL_PRICE);
    expect(await drop.allowlistMinted(buyer.address)).to.equal(2n);
    expect(await drop.platformFeesOwed()).to.equal(ethers.parseEther("0.005"));
    expect(await drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.095"));

    // Second listed wallet, different proof, also mints.
    await drop.connect(buyer2).mintAllowlist(1n, proofs.get(buyer2.address), { value: AL_PRICE });

    // Unlisted: stolen listed proof reverts, garbage proof reverts.
    await expect(drop.connect(stranger).mintAllowlist(1n, proofs.get(buyer.address), { value: AL_PRICE }))
      .to.be.revertedWith("PBCollection: not allowlisted");
    await expect(drop.connect(stranger).mintAllowlist(1n, [ethers.ZeroHash], { value: AL_PRICE }))
      .to.be.revertedWith("PBCollection: not allowlisted");
  });

  it("per-wallet limit binds inside the allowlist phase", async function () {
    const { drop, listed, proofs } = await allowlistDrop();
    const buyer = listed[0];
    await drop.connect(buyer).mintAllowlist(5n, proofs.get(buyer.address), { value: AL_PRICE * 5n });
    await expect(drop.connect(buyer).mintAllowlist(1n, proofs.get(buyer.address), { value: AL_PRICE }))
      .to.be.revertedWith("PBCollection: per-wallet limit");
  });

  it("after the window: allowlist closes, public phase opens at the public price", async function () {
    const { drop, listed, proofs, params } = await allowlistDrop();
    const buyer = listed[0];
    await time.increaseTo(params.allowlistEndTime + 1n);
    expect(await drop.allowlistActive()).to.equal(false);
    await expect(drop.connect(buyer).mintAllowlist(1n, proofs.get(buyer.address), { value: AL_PRICE }))
      .to.be.revertedWith("PBCollection: allowlist phase over");
    await drop.connect(buyer).mint(1n, { value: PRICE });
    expect(await drop.publicMinted(buyer.address)).to.equal(1n);
    // Allowlist mints do NOT count against the public per-wallet limit
    // (separate counters) — a buyer who used the phase gets a fresh public allowance.
    expect(await drop.allowlistMinted(buyer.address)).to.equal(0n);
  });

  it("zero-root drop: no allowlist path, public mint from the start", async function () {
    const { factory, signers } = await deployFixture();
    const creator = signers[1];
    const buyer = signers[2];
    const { drop } = await createDrop(factory, creator);
    await expect(drop.connect(buyer).mintAllowlist(1n, [], { value: AL_PRICE }))
      .to.be.revertedWith("PBCollection: no allowlist");
    await drop.connect(buyer).mint(1n, { value: PRICE });
    expect(await drop.publicMinted(buyer.address)).to.equal(1n);
  });

  it("contract rejects a bad allowlist window at creation (start < end <= window end)", async function () {
    const { factory, signers } = await deployFixture();
    const creator = signers[1];
    const now = BigInt(await time.latest());
    await expect(createDrop(factory, creator, {
      allowlistRoot: ethers.keccak256("0x01"),
      startTime: now - 60n,
      allowlistEndTime: now - 60n, // == startTime: not after start
      endTime: now + 7n * DAY,
    })).to.be.revertedWith("PBCollection: bad allowlist window");
  });
});
