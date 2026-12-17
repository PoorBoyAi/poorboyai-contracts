import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-toolbox/network-helpers";

// LaunchPad NFT lane N0 (spec PB-LAUNCHPAD-NFT-SPEC):
//  • ERC-721 drops as EIP-1167 clones of one PBCollection implementation,
//    deployed by PBNFTFactory. Parameters immutable after initialize.
//  • Money is pull-based everywhere: mint payments split into
//    platformFeesOwed (5% default, factory-set, 10% hard cap) and
//    creatorProceedsOwed inside the collection; NOTHING is pushed during
//    a mint, so a non-receiving creator cannot brick their own drop.
//  • Fee + royalty decisions locked by Rowdy 2026-10-22: fee 5% (cap 10%),
//    ERC-2981 royalty default 5%, creator-set 0–10%, immutable.
//  • Admin surface is absence, not policy: no pause / reprice / seize /
//    owner-reveal code paths exist on a live drop (proven by ABI + calls).

const DAY = 86_400n;
const PRICE = ethers.parseEther("0.1");
const AL_PRICE = ethers.parseEther("0.05");

async function deployFixture() {
  const [owner, creator, buyer, buyer2, stranger] = await ethers.getSigners();
  const impl = await ethers.deployContract("PBCollection");
  await impl.waitForDeployment();
  const factory = await ethers.deployContract("PBNFTFactory", [
    await impl.getAddress(),
  ]);
  await factory.waitForDeployment();
  return { impl, factory, owner, creator, buyer, buyer2, stranger };
}

async function baseParams(overrides: Record<string, unknown> = {}) {
  const now = BigInt(await time.latest());
  return {
    creator: ethers.ZeroAddress, // factory overwrites with msg.sender
    name: "Probe Drop",
    symbol: "PROBE",
    description: "N0 probe collection",
    baseURI: "https://poorboyai.pages.dev/nft/probe/",
    placeholderURI: "https://poorboyai.pages.dev/nft/probe/unrevealed.json",
    contractURI_: "https://poorboyai.pages.dev/nft/probe/collection.json",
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

async function createDrop(factory: any, creator: any, overrides = {}) {
  const params = await baseParams(overrides);
  const tx = await factory.connect(creator).createCollection(params);
  const receipt = await tx.wait();
  const created = receipt.logs
    .map((log: any) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((event: any) => event?.name === "CollectionCreated");
  const address = created.args.collection as string;
  const drop = await ethers.getContractAt("PBCollection", address);
  return { drop, address, receipt, params };
}

// ─── Merkle helpers (mirror PBCollection._verifyProof: sorted pairs) ────
function leafOf(addr: string): string {
  return ethers.keccak256(ethers.solidityPacked(["address"], [addr]));
}
function hashPair(a: string, b: string): string {
  const [x, y] = BigInt(a) < BigInt(b) ? [a, b] : [b, a];
  return ethers.keccak256(ethers.concat([x, y]));
}
function treeOf(leaves: string[]) {
  // 4-leaf tree: root = H( H(l0,l1), H(l2,l3) )
  const h01 = hashPair(leaves[0], leaves[1]);
  const h23 = hashPair(leaves[2], leaves[3]);
  const root = hashPair(h01, h23);
  const proofs: Record<number, string[]> = {
    0: [leaves[1], h23],
    1: [leaves[0], h23],
    2: [leaves[3], h01],
    3: [leaves[2], h01],
  };
  return { root, proofs };
}

describe("PBNFTFactory", function () {
  it("deploys with the 5% default fee, owner, and implementation", async function () {
    const { factory, impl, owner } = await deployFixture();
    expect(await factory.owner()).to.equal(owner.address);
    expect(await factory.platformFeeBps()).to.equal(500n);
    expect(await factory.MAX_PLATFORM_FEE_BPS()).to.equal(1000n);
    expect(await factory.collectionImplementation()).to.equal(
      await impl.getAddress(),
    );
    expect(await factory.totalCollections()).to.equal(0n);
  });

  it("refuses a zero implementation", async function () {
    await expect(
      ethers.deployContract("PBNFTFactory", [ethers.ZeroAddress]),
    ).to.be.revertedWith("PBNFTFactory: zero implementation");
  });

  it("owner can retune the fee for future drops; the 10% hard cap binds", async function () {
    const { factory, owner, stranger } = await deployFixture();
    await expect(factory.setPlatformFeeBps(800n))
      .to.emit(factory, "PlatformFeeUpdated")
      .withArgs(500n, 800n);
    expect(await factory.platformFeeBps()).to.equal(800n);
    await factory.setPlatformFeeBps(1000n); // exactly at the cap: fine
    await expect(factory.setPlatformFeeBps(1001n)).to.be.revertedWith(
      "PBNFTFactory: fee over hard cap",
    );
    await expect(
      factory.connect(stranger).setPlatformFeeBps(100n),
    ).to.be.revertedWith("PBNFTFactory: not owner");
    expect(owner.address).to.not.equal(stranger.address);
  });

  it("creates a clone: minimal proxy, registered, params locked in", async function () {
    const { factory, impl, creator } = await deployFixture();
    const { drop, address } = await createDrop(factory, creator);
    expect(await factory.isCollection(address)).to.equal(true);
    expect(await factory.totalCollections()).to.equal(1n);
    expect(await factory.allCollections(0)).to.equal(address);

    // The clone is a 45-byte EIP-1167 proxy, not a full redeploy.
    const code = await ethers.provider.getCode(address);
    expect((code.length - 2) / 2).to.equal(45);
    const implCode = await ethers.provider.getCode(await impl.getAddress());
    expect(code.length).to.be.lessThan(implCode.length);

    expect(await drop.factory()).to.equal(await factory.getAddress());
    expect(await drop.creator()).to.equal(creator.address);
    expect(await drop.name()).to.equal("Probe Drop");
    expect(await drop.symbol()).to.equal("PROBE");
    expect(await drop.supplyCap()).to.equal(100n);
    expect(await drop.mintPrice()).to.equal(PRICE);
    expect(await drop.perWalletLimit()).to.equal(5n);
    expect(await drop.reserveAmount()).to.equal(10n);
    expect(await drop.royaltyBps()).to.equal(500n);
    expect(await drop.platformFeeBps()).to.equal(500n); // snapshot
    expect(await drop.initialized()).to.equal(true);
  });

  it("the implementation itself is born locked and cannot be initialized", async function () {
    const { impl, creator } = await deployFixture();
    expect(await impl.initialized()).to.equal(true);
    const params = await baseParams({ creator: creator.address });
    await expect(impl.initialize(params, 500n)).to.be.revertedWith(
      "PBCollection: already initialized",
    );
  });

  it("a live clone cannot be re-initialized", async function () {
    const { factory, creator, stranger } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    const params = await baseParams({ creator: stranger.address });
    await expect(
      drop.connect(stranger).initialize(params, 0n),
    ).to.be.revertedWith("PBCollection: already initialized");
  });

  it("records clone deploy gas (spec §8: recorded, not guessed)", async function () {
    const { factory, creator } = await deployFixture();
    const { receipt } = await createDrop(factory, creator);
    console.log(`    clone createCollection gasUsed: ${receipt.gasUsed}`);
    expect(receipt.gasUsed).to.be.greaterThan(0n);
    // 667,205 measured 2026-10-22 — dominated by first-write storage slots
    // + string params in initialize, not code deposit; a full redeploy of
    // the implementation runs ~3x this. Bound set at 1M with margin.
    expect(receipt.gasUsed).to.be.lessThan(1_000_000n);
  });
});

describe("PBCollection — init validation", function () {
  it("rejects out-of-bounds drop parameters", async function () {
    const { factory, creator } = await deployFixture();
    const now = BigInt(await time.latest());
    const cases: [Record<string, unknown>, string][] = [
      [{ supplyCap: 0n }, "PBCollection: bad supply cap"],
      [{ supplyCap: 50_001n }, "PBCollection: bad supply cap"],
      [{ reserveAmount: 11n }, "PBCollection: reserve over 10%"],
      [
        { startTime: now + 1000n, endTime: now + 1000n },
        "PBCollection: bad window",
      ],
      [
        { startTime: now, endTime: now + 181n * DAY },
        "PBCollection: window over 180 days",
      ],
      [{ perWalletLimit: 0n }, "PBCollection: bad per-wallet limit"],
      [{ royaltyBps: 1001n }, "PBCollection: royalty over 10%"],
      [
        {
          allowlistRoot: ethers.keccak256("0x01"),
          allowlistEndTime: now - 60n, // not after startTime
        },
        "PBCollection: bad allowlist window",
      ],
      [
        {
          allowlistRoot: ethers.keccak256("0x01"),
          allowlistEndTime: now + 8n * DAY, // after endTime
        },
        "PBCollection: bad allowlist window",
      ],
    ];
    for (const [overrides, message] of cases) {
      const params = await baseParams(overrides);
      await expect(
        factory.connect(creator).createCollection(params),
      ).to.be.revertedWith(message);
    }
    expect(await factory.totalCollections()).to.equal(0n);
  });

  it("accepts the boundary values (cap 50,000; reserve exactly 10%; royalty 10%)", async function () {
    const { factory, creator } = await deployFixture();
    const { drop } = await createDrop(factory, creator, {
      supplyCap: 50_000n,
      reserveAmount: 5_000n,
      royaltyBps: 1000n,
    });
    expect(await drop.supplyCap()).to.equal(50_000n);
    expect(await drop.reserveAmount()).to.equal(5_000n);
    expect(await drop.royaltyBps()).to.equal(1000n);
  });
});

describe("PBCollection — mint accounting (pull-based splits)", function () {
  it("splits a mint 95/5 into accrual buckets and transfers nothing", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop, address } = await createDrop(factory, creator);

    const tx = await drop.connect(buyer).mint(3n, { value: PRICE * 3n });
    await expect(tx).to.emit(drop, "Mint").withArgs(buyer.address, 1n, PRICE);
    await expect(tx).to.emit(drop, "Transfer").withArgs(ethers.ZeroAddress, buyer.address, 3n);

    expect(await drop.totalMinted()).to.equal(3n);
    expect(await drop.balanceOf(buyer.address)).to.equal(3n);
    expect(await drop.ownerOf(1n)).to.equal(buyer.address);
    expect(await drop.ownerOf(3n)).to.equal(buyer.address);
    // 0.3 ETH paid: 5% = 0.015 platform, 95% = 0.285 creator. All still
    // sitting in the collection — claimed later, never pushed.
    expect(await drop.platformFeesOwed()).to.equal(ethers.parseEther("0.015"));
    expect(await drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.285"));
    expect(await ethers.provider.getBalance(address)).to.equal(
      ethers.parseEther("0.3"),
    );
  });

  it("is wei-exact on dust: floor fee, remainder (incl. dust) to creator", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator, { mintPrice: 7n });
    // 3 × 7 wei = 21 wei. fee = floor(21 × 500 / 10000) = floor(1.05) = 1.
    await drop.connect(buyer).mint(3n, { value: 21n });
    expect(await drop.platformFeesOwed()).to.equal(1n);
    expect(await drop.creatorProceedsOwed()).to.equal(20n);
  });

  it("requires exact payment — underpay and overpay both revert", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE - 1n }),
    ).to.be.revertedWith("PBCollection: exact payment required");
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE + 1n }),
    ).to.be.revertedWith("PBCollection: exact payment required");
    expect(await drop.totalMinted()).to.equal(0n);
  });

  it("snapshots the fee at creation: later factory changes hit future drops only", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const a = await createDrop(factory, creator);
    await factory.setPlatformFeeBps(800n);
    const b = await createDrop(factory, creator);

    await a.drop.connect(buyer).mint(1n, { value: PRICE });
    expect(await a.drop.platformFeesOwed()).to.equal(ethers.parseEther("0.005"));
    expect(await a.drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.095"));

    await b.drop.connect(buyer).mint(1n, { value: PRICE });
    expect(await b.drop.platformFeeBps()).to.equal(800n);
    expect(await b.drop.platformFeesOwed()).to.equal(ethers.parseEther("0.008"));
    expect(await b.drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.092"));
  });

  it("free mints (price 0) work and leave both buckets at zero", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator, { mintPrice: 0n });
    await drop.connect(buyer).mint(2n, { value: 0n });
    expect(await drop.totalMinted()).to.equal(2n);
    expect(await drop.platformFeesOwed()).to.equal(0n);
    expect(await drop.creatorProceedsOwed()).to.equal(0n);
    await expect(drop.connect(creator).claimCreatorProceeds()).to.be.revertedWith(
      "PBCollection: nothing to claim",
    );
  });
});

describe("PBCollection — window, cap, per-wallet limit, close", function () {
  it("reverts before the window opens and after it ends", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const now = BigInt(await time.latest());
    const { drop, params } = await createDrop(factory, creator, {
      startTime: now + 3600n,
      endTime: now + 3600n + 7n * DAY,
    });
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: not started");

    await time.increaseTo(params.startTime as bigint);
    await drop.connect(buyer).mint(1n, { value: PRICE });

    await time.increaseTo((params.endTime as bigint) + 1n);
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: window ended");
  });

  it("stops at the supply cap — for everyone", async function () {
    const { factory, creator, buyer, buyer2 } = await deployFixture();
    const { drop } = await createDrop(factory, creator, {
      supplyCap: 4n,
      reserveAmount: 0n,
      perWalletLimit: 10n,
    });
    await drop.connect(buyer).mint(3n, { value: PRICE * 3n });
    await drop.connect(buyer2).mint(1n, { value: PRICE });
    expect(await drop.totalMinted()).to.equal(4n);
    expect(await drop.remainingSupply()).to.equal(0n);
    await expect(
      drop.connect(buyer2).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: sold out");
    await expect(
      drop.connect(creator).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: sold out");
  });

  it("counts mints per wallet per phase — transfers never reset it", async function () {
    const { factory, creator, buyer, stranger } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await drop.connect(buyer).mint(5n, { value: PRICE * 5n });
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: per-wallet limit");
    // Hand every token away; the mint count stays.
    for (let id = 1n; id <= 5n; id++) {
      await drop.connect(buyer).transferFrom(buyer.address, stranger.address, id);
    }
    expect(await drop.balanceOf(buyer.address)).to.equal(0n);
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: per-wallet limit");
    // A different wallet is unaffected.
    await drop.connect(stranger).mint(1n, { value: PRICE });
  });

  it("closeMint is a creator-only one-way valve", async function () {
    const { factory, creator, buyer, stranger } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await expect(drop.connect(stranger).closeMint()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(creator).closeMint())
      .to.emit(drop, "MintClosed")
      .withArgs(creator.address);
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: mint closed");
    await expect(
      drop.connect(creator).mintReserve(buyer.address, 1n),
    ).to.be.revertedWith("PBCollection: mint closed");
    await expect(drop.connect(creator).closeMint()).to.be.revertedWith(
      "PBCollection: mint closed",
    );
  });
});

describe("PBCollection — creator reserve", function () {
  it("mints the disclosed reserve free, inside the cap", async function () {
    const { factory, creator, buyer2 } = await deployFixture();
    const { drop, address } = await createDrop(factory, creator, {
      supplyCap: 20n,
      reserveAmount: 2n,
      perWalletLimit: 20n,
    });
    await drop.connect(creator).mintReserve(buyer2.address, 2n);
    expect(await drop.reserveMinted()).to.equal(2n);
    expect(await drop.totalMinted()).to.equal(2n);
    expect(await drop.balanceOf(buyer2.address)).to.equal(2n);
    expect(await ethers.provider.getBalance(address)).to.equal(0n); // free
    await expect(
      drop.connect(creator).mintReserve(buyer2.address, 1n),
    ).to.be.revertedWith("PBCollection: reserve exhausted");
  });

  it("reserve mints are creator-only and count toward the cap", async function () {
    const { factory, creator, buyer, stranger } = await deployFixture();
    const { drop } = await createDrop(factory, creator, {
      supplyCap: 20n,
      reserveAmount: 2n,
      perWalletLimit: 20n,
    });
    await expect(
      drop.connect(stranger).mintReserve(stranger.address, 1n),
    ).to.be.revertedWith("PBCollection: not creator");
    await drop.connect(creator).mintReserve(creator.address, 2n);
    await drop.connect(buyer).mint(18n, { value: PRICE * 18n });
    expect(await drop.totalMinted()).to.equal(20n);
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: sold out");
  });
});

describe("PBCollection — pull claims", function () {
  async function fundedDrop() {
    const fixture = await deployFixture();
    const { drop } = await createDrop(fixture.factory, fixture.creator);
    await drop.connect(fixture.buyer).mint(3n, { value: PRICE * 3n });
    return { ...fixture, drop };
  }

  it("creator claims exactly their 95%, once", async function () {
    const { drop, creator, buyer } = await fundedDrop();
    const owed = ethers.parseEther("0.285");
    await expect(drop.connect(creator).claimCreatorProceeds())
      .to.emit(drop, "CreatorProceedsClaimed")
      .withArgs(creator.address, owed);
    expect(await drop.creatorProceedsOwed()).to.equal(0n);
    // Balance-exactness on a second round (0.095 from one more mint).
    await drop.connect(buyer).mint(1n, { value: PRICE });
    await expect(
      drop.connect(creator).claimCreatorProceeds(),
    ).to.changeEtherBalance(creator, ethers.parseEther("0.095"));
    await expect(drop.connect(creator).claimCreatorProceeds()).to.be.revertedWith(
      "PBCollection: nothing to claim",
    );
  });

  it("only the creator can claim creator proceeds", async function () {
    const { drop, stranger, owner } = await fundedDrop();
    await expect(drop.connect(stranger).claimCreatorProceeds()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(owner).claimCreatorProceeds()).to.be.revertedWith(
      "PBCollection: not creator",
    );
  });

  it("only the factory owner can claim platform fees — and ownership transfer moves that right", async function () {
    const { drop, factory, owner, creator, stranger } = await fundedDrop();
    const owed = ethers.parseEther("0.015");
    await expect(drop.connect(creator).claimPlatformFees()).to.be.revertedWith(
      "PBCollection: not factory owner",
    );
    await expect(drop.connect(owner).claimPlatformFees())
      .to.emit(drop, "PlatformFeesClaimed")
      .withArgs(owner.address, owed);
    expect(await drop.platformFeesOwed()).to.equal(0n);

    // More sales, then hand the factory to a new cold key: the right moves.
    await drop.connect(stranger).mint(1n, { value: PRICE });
    await factory.transferOwnership(stranger.address);
    await expect(drop.connect(owner).claimPlatformFees()).to.be.revertedWith(
      "PBCollection: not factory owner",
    );
    await expect(drop.connect(stranger).claimPlatformFees()).to.changeEtherBalance(
      stranger,
      ethers.parseEther("0.005"),
    );
  });
});

describe("PBCollection — non-receiving creator (the W0 bricking proof)", function () {
  it("mints succeed, claim reverts with accrual intact, claim pays once the creator can receive", async function () {
    const { factory, buyer, buyer2 } = await deployFixture();
    const mock = await ethers.deployContract("ToggleableNFTCreator");
    await mock.waitForDeployment();
    expect(await mock.acceptsEth()).to.equal(false); // rejecting by default

    const params = await baseParams();
    const tx = await mock.createCollection(factory, params);
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log: any) => {
        try {
          return factory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((event: any) => event?.name === "CollectionCreated");
    const drop = await ethers.getContractAt("PBCollection", created.args.collection);
    expect(await drop.creator()).to.equal(await mock.getAddress());

    // The drop trades fine even though its creator cannot receive ETH —
    // under the original push model every one of these mints would revert.
    await drop.connect(buyer).mint(2n, { value: PRICE * 2n });
    await drop.connect(buyer2).mint(1n, { value: PRICE });
    expect(await drop.totalMinted()).to.equal(3n);
    expect(await drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.285"));

    // The claim fails — and the accrual is untouched, not lost.
    await expect(mock.claim(drop)).to.be.revertedWith("PBCollection: claim failed");
    expect(await drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.285"));

    // Once the creator can receive, the same claim pays in full.
    await mock.setAcceptsEth(true);
    await expect(mock.claim(drop)).to.changeEtherBalance(
      mock,
      ethers.parseEther("0.285"),
    );
    expect(await drop.creatorProceedsOwed()).to.equal(0n);
  });
});

describe("PBCollection — reveal and metadata freeze", function () {
  it("serves one placeholder until reveal, then per-token URIs from a frozen base", async function () {
    const { factory, creator, buyer, stranger } = await deployFixture();
    const { drop, params } = await createDrop(factory, creator);
    await drop.connect(buyer).mint(2n, { value: PRICE * 2n });

    expect(await drop.tokenURI(1n)).to.equal(params.placeholderURI);
    expect(await drop.tokenURI(2n)).to.equal(params.placeholderURI);
    await expect(drop.tokenURI(3n)).to.be.revertedWith(
      "PBCollection: nonexistent token",
    );
    expect(await drop.contractURI()).to.equal(params.contractURI_);

    // Pre-reveal the creator may repoint the hidden root (the IPFS exit)…
    await expect(drop.connect(stranger).setBaseURI("ipfs://evil/")).to.be.revertedWith(
      "PBCollection: not creator",
    );
    const ipfsBase = "ipfs://bafyprobe/";
    await expect(drop.connect(creator).setBaseURI(ipfsBase))
      .to.emit(drop, "BaseURIUpdated")
      .withArgs(ipfsBase);
    // …but buyers still see only the placeholder until reveal.
    expect(await drop.tokenURI(1n)).to.equal(params.placeholderURI);

    // Reveal is the creator's door only — not a stranger's, and (proven in
    // the powerlessness suite below) not the factory owner's either.
    await expect(drop.connect(stranger).reveal()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(creator).reveal())
      .to.emit(drop, "Revealed")
      .withArgs(creator.address, ipfsBase);

    expect(await drop.tokenURI(1n)).to.equal(`${ipfsBase}1.json`);
    expect(await drop.tokenURI(2n)).to.equal(`${ipfsBase}2.json`);

    // Frozen forever: no repoint, no second reveal.
    await expect(drop.connect(creator).setBaseURI("ipfs://other/")).to.be.revertedWith(
      "PBCollection: metadata frozen",
    );
    await expect(drop.connect(creator).reveal()).to.be.revertedWith(
      "PBCollection: already revealed",
    );
  });
});

describe("PBCollection — ERC-2981 royalties", function () {
  it("returns the configured royalty and advertises the interface", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await drop.connect(buyer).mint(1n, { value: PRICE });
    const [receiver, amount] = await drop.royaltyInfo(1n, 10_000n);
    expect(receiver).to.equal(creator.address);
    expect(amount).to.equal(500n); // 5% of the sale price
    expect(await drop.supportsInterface("0x2a55205a")).to.equal(true); // 2981
    expect(await drop.supportsInterface("0x80ac58cd")).to.equal(true); // 721
    expect(await drop.supportsInterface("0x5b5e139f")).to.equal(true); // metadata
    expect(await drop.supportsInterface("0x01ffc9a7")).to.equal(true); // 165
    expect(await drop.supportsInterface("0xffffffff")).to.equal(false);
  });

  it("honors creator-set royalty bounds: 0% and 10%", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const zero = await createDrop(factory, creator, { royaltyBps: 0n });
    await zero.drop.connect(buyer).mint(1n, { value: PRICE });
    expect((await zero.drop.royaltyInfo(1n, 10_000n))[1]).to.equal(0n);

    const ten = await createDrop(factory, creator, { royaltyBps: 1000n });
    await ten.drop.connect(buyer).mint(1n, { value: PRICE });
    expect((await ten.drop.royaltyInfo(1n, 10_000n))[1]).to.equal(1000n);
  });
});

describe("PBCollection — allowlist phase", function () {
  async function allowlistDrop() {
    const fixture = await deployFixture();
    const { creator, buyer, buyer2, stranger } = fixture;
    const leaves = [buyer.address, buyer2.address, stranger.address, creator.address]
      .map(leafOf);
    const { root, proofs } = treeOf(leaves);
    const now = BigInt(await time.latest());
    const created = await createDrop(fixture.factory, creator, {
      allowlistRoot: root,
      startTime: now - 60n,
      allowlistEndTime: now + DAY,
      endTime: now + 7n * DAY,
    });
    return { ...fixture, ...created, proofs, leaves };
  }

  it("listed wallets mint at the allowlist price; the public stays locked out", async function () {
    const { drop, buyer, stranger, proofs } = await allowlistDrop();
    await expect(
      drop.connect(buyer).mint(1n, { value: PRICE }),
    ).to.be.revertedWith("PBCollection: allowlist phase");

    const tx = await drop
      .connect(buyer)
      .mintAllowlist(2n, proofs[0], { value: AL_PRICE * 2n });
    await expect(tx).to.emit(drop, "Mint").withArgs(buyer.address, 1n, AL_PRICE);
    // Split applies to the allowlist price actually paid (0.1 ETH total).
    expect(await drop.platformFeesOwed()).to.equal(ethers.parseEther("0.005"));
    expect(await drop.creatorProceedsOwed()).to.equal(ethers.parseEther("0.095"));
    expect(await drop.allowlistMinted(buyer.address)).to.equal(2n);

    // A proof is bound to its leaf: buyer2 cannot spend buyer's proof.
    await expect(
      drop.connect(stranger).mintAllowlist(1n, proofs[0], { value: AL_PRICE }),
    ).to.be.revertedWith("PBCollection: not allowlisted");
    // Garbage proofs revert too.
    await expect(
      drop.connect(stranger).mintAllowlist(1n, [ethers.ZeroHash], { value: AL_PRICE }),
    ).to.be.revertedWith("PBCollection: not allowlisted");
  });

  it("the allowlist per-wallet limit binds inside the phase", async function () {
    const { drop, buyer, proofs } = await allowlistDrop();
    await drop.connect(buyer).mintAllowlist(5n, proofs[0], { value: AL_PRICE * 5n });
    await expect(
      drop.connect(buyer).mintAllowlist(1n, proofs[0], { value: AL_PRICE }),
    ).to.be.revertedWith("PBCollection: per-wallet limit");
  });

  it("after the phase, allowlist mint closes and the public phase opens", async function () {
    const { drop, buyer, proofs, params } = await allowlistDrop();
    await time.increaseTo((params.allowlistEndTime as bigint) + 1n);
    await expect(
      drop.connect(buyer).mintAllowlist(1n, proofs[0], { value: AL_PRICE }),
    ).to.be.revertedWith("PBCollection: allowlist phase over");
    await drop.connect(buyer).mint(1n, { value: PRICE });
    expect(await drop.publicMinted(buyer.address)).to.equal(1n);
  });

  it("a zero-root drop has no allowlist path at all", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await expect(
      drop.connect(buyer).mintAllowlist(1n, [], { value: AL_PRICE }),
    ).to.be.revertedWith("PBCollection: no allowlist");
    await drop.connect(buyer).mint(1n, { value: PRICE }); // public from start
  });
});

describe("PBCollection — factory-owner powerlessness + ABI surface", function () {
  it("the factory owner holds no power over a live drop", async function () {
    const { factory, creator, buyer, owner } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await drop.connect(buyer).mint(1n, { value: PRICE });

    await expect(drop.connect(owner).closeMint()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(owner).reveal()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(owner).setBaseURI("ipfs://owner/")).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(owner).mintReserve(owner.address, 1n)).to.be.revertedWith(
      "PBCollection: not creator",
    );
    await expect(drop.connect(owner).claimCreatorProceeds()).to.be.revertedWith(
      "PBCollection: not creator",
    );
    // …but the owner mints like any member of the public, at full price.
    await drop.connect(owner).mint(1n, { value: PRICE });
    expect(await drop.balanceOf(owner.address)).to.equal(1n);
    void factory;
  });

  it("the forbidden admin functions do not exist in the ABI at all", async function () {
    const artifact = await ethers.getContractFactory("PBCollection");
    const names = new Set(
      artifact.interface.fragments
        .filter((f: any) => f.type === "function")
        .map((f: any) => (f as any).name),
    );
    const forbidden = [
      "pause", "unpause", "setMintPrice", "setPrice", "setSupplyCap",
      "setRoyalty", "setRoyaltyBps", "setEndTime", "setStartTime",
      "setPerWalletLimit", "setAllowlistRoot", "seize", "sweep",
      "withdraw", "ownerMint", "adminMint", "owner", "transferOwnership",
    ];
    for (const name of forbidden) {
      expect(names.has(name), `ABI must not expose ${name}`).to.equal(false);
    }
    // And the setters that do exist are exactly the creator's one-way doors.
    for (const allowed of ["closeMint", "reveal", "setBaseURI", "mintReserve"]) {
      expect(names.has(allowed), `ABI should expose ${allowed}`).to.equal(true);
    }
  });
});

describe("PBCollection — ERC-721 transfers", function () {
  it("transfers, approvals, and operator approvals work", async function () {
    const { factory, creator, buyer, buyer2, stranger } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    await drop.connect(buyer).mint(2n, { value: PRICE * 2n });

    await drop.connect(buyer).transferFrom(buyer.address, buyer2.address, 1n);
    expect(await drop.ownerOf(1n)).to.equal(buyer2.address);

    await drop.connect(buyer).approve(stranger.address, 2n);
    expect(await drop.getApproved(2n)).to.equal(stranger.address);
    await drop.connect(stranger).transferFrom(buyer.address, stranger.address, 2n);
    expect(await drop.ownerOf(2n)).to.equal(stranger.address);
    expect(await drop.getApproved(2n)).to.equal(ethers.ZeroAddress); // cleared

    await drop.connect(buyer2).setApprovalForAll(stranger.address, true);
    expect(await drop.isApprovedForAll(buyer2.address, stranger.address)).to.equal(true);
    await drop.connect(stranger).transferFrom(buyer2.address, buyer.address, 1n);
    expect(await drop.ownerOf(1n)).to.equal(buyer.address);

    await expect(
      drop.connect(stranger).transferFrom(buyer.address, stranger.address, 1n),
    ).to.be.revertedWith("PBCollection: not authorized");
  });

  it("safeTransferFrom rejects a contract that cannot receive ERC-721", async function () {
    const { factory, creator, buyer } = await deployFixture();
    const { drop } = await createDrop(factory, creator);
    const mock = await ethers.deployContract("ToggleableNFTCreator");
    await mock.waitForDeployment();
    await drop.connect(buyer).mint(1n, { value: PRICE });
    await expect(
      drop.connect(buyer).safeTransferFrom(buyer.address, await mock.getAddress(), 1n),
    ).to.be.revertedWith("PBCollection: receiver rejected");
    // Plain transferFrom (no receiver check) is the caller's choice.
    await drop.connect(buyer).transferFrom(buyer.address, await mock.getAddress(), 1n);
    expect(await drop.ownerOf(1n)).to.equal(await mock.getAddress());
  });
});
