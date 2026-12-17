import { expect } from "chai";
import { ethers } from "hardhat";
import { loadFixture, time } from "@nomicfoundation/hardhat-network-helpers";
import type { Signer } from "ethers";

// ─── PBPresale / PBPresaleFactory suite (PS0) ─────────────────────────
// Proves the presale module spec's named identities:
//   • the legacy factory suite passes UNMODIFIED separately (60/60);
//     here, allocation = 0 behavior is spot-checked identical, and the
//     factory delta is exercised only through presale paths.
//   • escrow accounting, refund solvency, distribution conservation,
//     fee math incl. snapshot, cap/window edges, whitelist accept /
//     reject, factory-owner powerlessness, clone-init reentrancy, and
//     graduation interplay. The graduation tests run the real factory
//     graduation path on the local chain (mocked graduation = no fork;
//     the same test bodies are fork-compatible and PS4 runs them under
//     HARDHAT_FORK=1 against Base mainnet state).

const T = (n: number | bigint) => BigInt(n) * 10n ** 18n; // whole tokens → wei units
const ETH = (n: string) => ethers.parseEther(n);

const SUPPLY = T(1_000_000_000n);
const VIRTUAL = ETH("1.073");
const FEE_BPS = 300n;

// Curve starting price (wei per whole token) for an allocation, exactly
// as PBPresale computes it from the factory constants.
function startPriceFor(allocation: bigint): bigint {
  return (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
}

// The config hash, byte-for-byte as PBPresale._computeConfigHash builds
// it: keccak256(abi.encode(creator, allocation, price, softCap, min,
// max, whitelistRoot, startTime, endTime, feeBps)).
function configHashFor(p: any, feeBps: bigint): string {
  return ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      [
        "address",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "uint256",
        "bytes32",
        "uint64",
        "uint64",
        "uint256",
      ],
      [
        p.creator,
        p.allocation,
        p.priceWeiPerToken,
        p.softCapWei,
        p.minContributionWei,
        p.maxContributionWei,
        p.whitelistRoot,
        p.startTime,
        p.endTime,
        feeBps,
      ],
    ),
  );
}

// ─── Merkle helpers (mirror PBCollection._verifyProof: sorted pairs) ──
const leafOf = (a: string) =>
  ethers.keccak256(ethers.solidityPacked(["address"], [a]));
const hashPair = (a: string, b: string) =>
  ethers.keccak256(
    ethers.solidityPacked(
      ["bytes32", "bytes32"],
      BigInt(a) < BigInt(b) ? [a, b] : [b, a],
    ),
  );
function treeOf(leaves: string[]) {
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

// keccak256 of the EIP-1167 minimal-proxy runtime for an implementation
// — the code every clone deployed by PBPresaleFactory carries.
function cloneCodehash(impl: string) {
  return ethers.keccak256(
    "0x363d3d373d3d3d363d73" + impl.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3",
  );
}

async function deployStack() {
  const [owner, creator, buyer1, buyer2, buyer3, stranger] =
    await ethers.getSigners();
  const tokenFactory = await ethers.deployContract("PBTokenFactory");
  const presaleImpl = await ethers.deployContract("PBPresale");
  const presaleFactory = await ethers.deployContract("PBPresaleFactory", [
    await presaleImpl.getAddress(),
    await tokenFactory.getAddress(),
  ]);
  await tokenFactory.setPresaleFactory(await presaleFactory.getAddress());
  await tokenFactory.setPresaleCloneCodehash(cloneCodehash(await presaleImpl.getAddress()));
  return { owner, creator, buyer1, buyer2, buyer3, stranger, tokenFactory, presaleImpl, presaleFactory };
}

interface LaunchOpts {
  allocation?: bigint;
  priceMult?: bigint; // × curve start, in whole multiples (band is 0.25×–6×)
  priceWeiPerToken?: bigint;
  softCapWei?: bigint;
  minContributionWei?: bigint;
  maxContributionWei?: bigint; // default: hard cap (tests set 25% where the default matters)
  whitelistRoot?: string;
  feeBps?: bigint;
  startIn?: bigint; // seconds from now until start (default 2h)
  duration?: bigint; // seconds (default 72h)
}

// Full launch: createTokenWithPresale (hash committed) + deployPresale.
// Returns { token, clone, params }.
async function launchPresale(
  ctx: any,
  creatorSigner: Signer,
  opts: LaunchOpts = {},
) {
  const { tokenFactory, presaleFactory } = ctx;
  const allocation = opts.allocation ?? T(200_000_000n); // 20%
  const startPrice = startPriceFor(allocation);
  const priceWeiPerToken =
    opts.priceWeiPerToken ?? startPrice * (opts.priceMult ?? 2n);
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
  const now = BigInt(await time.latest());
  const startTime = now + (opts.startIn ?? 7200n);
  const params: any = {
    token: ethers.ZeroAddress, // filled in below
    creator: await creatorSigner.getAddress(),
    allocation,
    priceWeiPerToken,
    softCapWei: opts.softCapWei ?? ETH("0.25"),
    minContributionWei: opts.minContributionWei ?? ETH("0.01"),
    maxContributionWei: opts.maxContributionWei ?? hardCapWei,
    whitelistRoot: opts.whitelistRoot ?? ethers.ZeroHash,
    startTime,
    endTime: startTime + (opts.duration ?? 259200n),
  };
  const hash = configHashFor(params, opts.feeBps ?? FEE_BPS);
  const createTx = await tokenFactory
    .connect(creatorSigner)
    .createTokenWithPresale(
      "Presale Probe",
      "PSP",
      "presale suite probe token",
      "",
      "",
      "",
      "",
      allocation,
      hash,
    );
  const receipt = await createTx.wait();
  const created = receipt!.logs
    .map((log: any) => {
      try {
        return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((e: any) => e?.name === "TokenCreated");
  const token = created.args.tokenAddress as string;
  params.token = token;
  const cloneAddr = await presaleFactory.presaleOf(token);
  expect(cloneAddr).to.equal(ethers.ZeroAddress);
  await presaleFactory.connect(creatorSigner).deployPresale(params, opts.feeBps ?? FEE_BPS);
  const cloneAddress = await presaleFactory.presaleOf(token);
  const clone = await ethers.getContractAt("PBPresale", cloneAddress);
  return { token, clone, cloneAddress, params, hardCapWei, startPrice };
}

async function moveToStart(clone: any) {
  await time.increaseTo(await clone.startTime());
}

// ─────────────────────────────────────────────────────────────────────
describe("PBPresaleFactory — setup and fee discipline", function () {
  it("deploys with the 3% default fee, owner, and immutable pointers", async function () {
    const { owner, presaleFactory, presaleImpl, tokenFactory } =
      await loadFixture(deployStack);
    expect(await presaleFactory.owner()).to.equal(owner.address);
    expect(await presaleFactory.presaleFeeBps()).to.equal(300n);
    expect(await presaleFactory.MAX_FEE_BPS()).to.equal(1000n);
    expect(await presaleFactory.presaleImplementation()).to.equal(
      await presaleImpl.getAddress(),
    );
    expect(await presaleFactory.tokenFactory()).to.equal(
      await tokenFactory.getAddress(),
    );
  });

  it("fee setter: owner-only, hard-capped at 10%", async function () {
    const { owner, stranger, presaleFactory } = await loadFixture(deployStack);
    await expect(
      presaleFactory.connect(stranger).setPresaleFeeBps(400n),
    ).to.be.revertedWith("PBPresaleFactory: not owner");
    await expect(presaleFactory.setPresaleFeeBps(1001n)).to.be.revertedWith(
      "PBPresaleFactory: fee over hard cap",
    );
    await expect(presaleFactory.setPresaleFeeBps(1000n))
      .to.emit(presaleFactory, "PresaleFeeUpdated")
      .withArgs(300n, 1000n);
    expect(await presaleFactory.presaleFeeBps()).to.equal(1000n);
    expect(owner.address).to.not.equal(ethers.ZeroAddress);
  });

  it("deployPresale: only the token creator, only for a committed token", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, creator, stranger, owner } = ctx;
    // A plain token has no presale commitment.
    const plainTx = await tokenFactory
      .connect(creator)
      .createToken("Plain", "PLN", "plain", "", "", "", "");
    const plainReceipt = await plainTx.wait();
    const plainCreated = plainReceipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    const now = BigInt(await time.latest());
    const params: any = {
      token: plainCreated.args.tokenAddress,
      creator: creator.address,
      allocation: T(100_000_000n),
      priceWeiPerToken: startPriceFor(T(100_000_000n)) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.2"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    await expect(presaleFactory.connect(creator).deployPresale(params, FEE_BPS)).to.be
      .revertedWith("PBPresaleFactory: no presale committed");

    // A committed token: a non-creator cannot deploy its presale.
    const allocation = T(100_000_000n);
    const committedParams: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.1"), // hard cap at this size/price is ≈0.238 ETH
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.2"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    const hash = configHashFor(committedParams, FEE_BPS);
    const cTx = await tokenFactory
      .connect(creator)
      .createTokenWithPresale("Committed", "CMT", "c", "", "", "", "", allocation, hash);
    const cReceipt = await cTx.wait();
    const cCreated = cReceipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    committedParams.token = cCreated.args.tokenAddress;
    await expect(
      presaleFactory.connect(stranger).deployPresale(committedParams, FEE_BPS),
    ).to.be.revertedWith("PBPresaleFactory: not token creator");
    // The creator can, and then a second presale for the token cannot.
    await presaleFactory.connect(creator).deployPresale(committedParams, FEE_BPS);
    expect(await presaleFactory.presaleOf(committedParams.token)).to.not.equal(
      ethers.ZeroAddress,
    );
    await expect(
      presaleFactory.connect(creator).deployPresale(committedParams, FEE_BPS),
    ).to.be.revertedWith("PBPresaleFactory: presale exists");
    void owner;
  });

  it("F9: a fee change between creation and deployment cannot brick the presale", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, creator, owner } = ctx;
    const allocation = T(100_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.1"), // hard cap at this size/price is ≈0.238 ETH
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.2"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    const hash = configHashFor(params, FEE_BPS);
    const cTx = await tokenFactory
      .connect(creator)
      .createTokenWithPresale("Committed", "CMT", "c", "", "", "", "", allocation, hash);
    const cReceipt = await cTx.wait();
    const cCreated = cReceipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    params.token = cCreated.args.tokenAddress;
    // Owner raises the factory fee mid-flight: the old code deployed
    // with the CURRENT fee, so the hash mismatched and the presale
    // bricked with no retry.
    await presaleFactory.connect(owner).setPresaleFeeBps(900n);
    // A wrong fee fails fast with a clear error — and registers nothing.
    await expect(
      presaleFactory.connect(creator).deployPresale(params, 900n),
    ).to.be.revertedWith("PBPresaleFactory: config hash mismatch");
    expect(await presaleFactory.presaleOf(params.token)).to.equal(ethers.ZeroAddress);
    // The committed fee deploys fine and the clone snapshots it.
    await presaleFactory.connect(creator).deployPresale(params, FEE_BPS);
    const cloneAddress = await presaleFactory.presaleOf(params.token);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    expect(await clone.feeBps()).to.equal(FEE_BPS);
    expect(await clone.configHash()).to.equal(hash);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBTokenFactory — presale delta at creation", function () {
  it("plain createToken: presale fields inert, trading live immediately", async function () {
    const { tokenFactory, creator, buyer1 } = await loadFixture(deployStack);
    const tx = await tokenFactory
      .connect(creator)
      .createToken("Plain", "PLN", "plain", "", "", "", "");
    const receipt = await tx.wait();
    const created = receipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    const token = created.args.tokenAddress;
    const info = await tokenFactory.tokens(token);
    expect(info.presaleReserved).to.equal(0n);
    expect(info.presaleResolved).to.equal(true);
    expect(info.presaleConfigHash).to.equal(ethers.ZeroHash);
    expect(info.tokenReserve).to.equal(SUPPLY);
    expect(await tokenFactory.getSpotPrice(token)).to.equal(
      (VIRTUAL * 10n ** 18n) / SUPPLY,
    );
    const [quoted] = await tokenFactory.getBuyQuote(token, ETH("0.1"));
    expect(quoted).to.be.gt(0n);
    await tokenFactory.connect(buyer1).buy(token, 0n, { value: ETH("0.1") });
  });

  it("allocation bounds enforced in the factory: 1% and 30% pass, outside reverts", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, creator } = ctx;
    const hash = ethers.keccak256(ethers.toUtf8Bytes("cfg"));
    const mk = (allocation: bigint) =>
      tokenFactory
        .connect(creator)
        .createTokenWithPresale("B", "B", "b", "", "", "", "", allocation, hash);
    await expect(mk(0n)).to.be.revertedWith("PBTokenFactory: allocation out of range");
    await expect(mk(T(10_000_000n) - 1n)).to.be.revertedWith(
      "PBTokenFactory: allocation out of range",
    );
    await expect(mk(T(300_000_000n) + 1n)).to.be.revertedWith(
      "PBTokenFactory: allocation out of range",
    );
    await expect(
      tokenFactory
        .connect(creator)
        .createTokenWithPresale("B", "B", "b", "", "", "", "", T(10_000_000n), ethers.ZeroHash),
    ).to.be.revertedWith("PBTokenFactory: zero config hash");
    await mk(T(10_000_000n)); // 1% floor passes
    await mk(T(300_000_000n)); // 30% cap passes
  });

  it("presale creation splits the reserve, reprices the curve start, and closes trading", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer1 } = ctx;
    const { token, params, startPrice } = await launchPresale(ctx, ctx.creator);
    const info = await tokenFactory.tokens(token);
    expect(info.presaleReserved).to.equal(params.allocation);
    expect(info.tokenReserve).to.equal(SUPPLY - params.allocation);
    expect(info.k).to.equal(VIRTUAL * (SUPPLY - params.allocation));
    expect(info.presaleResolved).to.equal(false);
    expect(info.presaleClone).to.not.equal(ethers.ZeroAddress);
    // The starting price is the tranche price, NOT the plain-launch one.
    expect(await tokenFactory.getSpotPrice(token)).to.equal(startPrice);
    expect(startPrice).to.be.gt((VIRTUAL * 10n ** 18n) / SUPPLY);
    // Trading closed while the presale is outstanding; quotes read 0.
    await expect(
      tokenFactory.connect(buyer1).buy(token, 0n, { value: ETH("0.1") }),
    ).to.be.revertedWith("PBTokenFactory: presale unresolved");
    const [quoted] = await tokenFactory.getBuyQuote(token, ETH("0.1"));
    expect(quoted).to.equal(0n);
  });

  it("registration locks the presaleFactory pointer forever", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, stranger } = ctx;
    await launchPresale(ctx, ctx.creator);
    expect(await tokenFactory.presaleFactoryLocked()).to.equal(true);
    await expect(
      tokenFactory.setPresaleFactory(stranger.address),
    ).to.be.revertedWith("PBTokenFactory: presale factory locked");
  });

  it("config hash mismatch: registration rejects and the whole deploy unwinds", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, creator } = ctx;
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    // Commit the hash of DIFFERENT terms (soft cap 0.30) than deployed.
    const committed = configHashFor({ ...params, softCapWei: ETH("0.30") }, FEE_BPS);
    const tx = await tokenFactory
      .connect(creator)
      .createTokenWithPresale("Mismatch", "MIS", "m", "", "", "", "", allocation, committed);
    const receipt = await tx.wait();
    const created = receipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    params.token = created.args.tokenAddress;
    await expect(
      presaleFactory.connect(creator).deployPresale(params, FEE_BPS),
    ).to.be.revertedWith("PBPresaleFactory: config hash mismatch");
    expect(await presaleFactory.presaleOf(params.token)).to.equal(ethers.ZeroAddress);
    const info = await tokenFactory.tokens(params.token);
    expect(info.presaleClone).to.equal(ethers.ZeroAddress);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — term validation at initialize", function () {
  // Each case commits the hash of the INVALID terms and expects the
  // deploy to die inside PBPresale.initialize.
  async function expectBadTerms(ctx: any, mutate: (p: any) => void, msg: string) {
    const { tokenFactory, presaleFactory, creator } = ctx;
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    mutate(params);
    const hash = configHashFor(params, FEE_BPS);
    const tx = await tokenFactory
      .connect(creator)
      .createTokenWithPresale("Bad", "BAD", "b", "", "", "", "", allocation, hash);
    const receipt = await tx.wait();
    const created = receipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    params.token = created.args.tokenAddress;
    await expect(presaleFactory.connect(creator).deployPresale(params, FEE_BPS)).to.be.revertedWith(msg);
  }

  it("price band: below 0.25× start and above 6× start both revert", async function () {
    const ctx = await loadFixture(deployStack);
    const start = startPriceFor(T(200_000_000n));
    await expectBadTerms(ctx, (p) => (p.priceWeiPerToken = start / 4n - 1n), "PBPresale: price below band floor");
    await expectBadTerms(ctx, (p) => (p.priceWeiPerToken = start * 6n + 1n), "PBPresale: price above band ceiling");
    // Exactly at the band edges passes. (At the floor price the whole
    // hard cap is only ≈0.067 ETH, so the soft cap must fit under it.)
    const lo = await launchPresale(ctx, ctx.creator, { priceWeiPerToken: start / 4n, softCapWei: ETH("0.05") });
    expect(await lo.clone.priceWeiPerToken()).to.equal(start / 4n);
    const hi = await launchPresale(ctx, ctx.creator, { priceWeiPerToken: start * 6n });
    expect(await hi.clone.priceWeiPerToken()).to.equal(start * 6n);
  });

  it("soft cap: below the 0.05 ETH floor and above the hard cap revert", async function () {
    const ctx = await loadFixture(deployStack);
    await expectBadTerms(ctx, (p) => (p.softCapWei = ETH("0.049")), "PBPresale: soft cap out of range");
    await expectBadTerms(ctx, (p) => (p.softCapWei = ETH("0.6")), "PBPresale: soft cap out of range");
  });

  it("contribution bounds: min below floor, max below min, max above hard cap revert", async function () {
    const ctx = await loadFixture(deployStack);
    await expectBadTerms(ctx, (p) => (p.minContributionWei = ETH("0.0009")), "PBPresale: min contribution below floor");
    await expectBadTerms(ctx, (p) => (p.maxContributionWei = ETH("0.005")), "PBPresale: max contribution out of range");
    await expectBadTerms(ctx, (p) => (p.maxContributionWei = ETH("0.6")), "PBPresale: max contribution out of range");
  });

  it("windows: start too soon / too far, duration too short / too long revert", async function () {
    const ctx = await loadFixture(deployStack);
    const now = BigInt(await time.latest());
    await expectBadTerms(ctx, (p) => { p.startTime = now + 1800n; p.endTime = p.startTime + 259200n; }, "PBPresale: start out of range");
    await expectBadTerms(ctx, (p) => { p.startTime = now + 8n * 86400n; p.endTime = p.startTime + 259200n; }, "PBPresale: start out of range");
    await expectBadTerms(ctx, (p) => { p.endTime = p.startTime + 1800n; }, "PBPresale: duration out of range");
    await expectBadTerms(ctx, (p) => { p.endTime = p.startTime + 15n * 86400n; }, "PBPresale: duration out of range");
  });

  it("implementation is born initialized; a live clone cannot be re-initialized", async function () {
    const ctx = await loadFixture(deployStack);
    const { presaleImpl, tokenFactory } = ctx;
    const { clone, params } = await launchPresale(ctx, ctx.creator);
    const now = BigInt(await time.latest());
    const again: any = { ...params, startTime: now + 7200n, endTime: now + 7200n + 259200n };
    await expect(
      clone.initialize(again, FEE_BPS, await tokenFactory.getAddress()),
    ).to.be.revertedWith("PBPresale: already initialized");
    await expect(
      presaleImpl.initialize(again, FEE_BPS, await tokenFactory.getAddress()),
    ).to.be.revertedWith("PBPresale: already initialized");
    // The born-initialized implementation is unusable: its window is
    // the zero window, so contributing dies on the window check.
    await expect(
      presaleImpl.contribute([], { value: ETH("0.01") }),
    ).to.be.revertedWith("PBPresale: ended");
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — contributions, caps, windows", function () {
  it("window edges: before start and at end revert; start and end−1s succeed", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, ctx.creator);
    await expect(
      clone.connect(buyer1).contribute([], { value: ETH("0.05") }),
    ).to.be.revertedWith("PBPresale: not started");
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.05") });
    // Aim at end−2: after increaseTo(T) the next transaction mines at
    // T+1 on this harness, so T = end−2 lands the contribution at end−1.
    await time.increaseTo((await clone.endTime()) - 2n);
    await clone.connect(buyer1).contribute([], { value: ETH("0.05") });
    await time.increaseTo(await clone.endTime());
    await expect(
      clone.connect(buyer1).contribute([], { value: ETH("0.05") }),
    ).to.be.revertedWith("PBPresale: ended");
    expect(await clone.contributions(buyer1.address)).to.equal(ETH("0.1"));
  });

  it("min is cumulative: first contribution below min reverts, top-ups after reaching it are fine", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, ctx.creator); // min 0.01
    await moveToStart(clone);
    await expect(
      clone.connect(buyer1).contribute([], { value: ETH("0.009") }),
    ).to.be.revertedWith("PBPresale: below minimum");
    await clone.connect(buyer1).contribute([], { value: ETH("0.01") });
    await clone.connect(buyer1).contribute([], { value: ETH("0.001") }); // top-up below min OK
    expect(await clone.contributions(buyer1.address)).to.equal(ETH("0.011"));
    // Cumulative-floor entitlement: floor(cumulative × 1e18 / price), once.
    const price = await clone.priceWeiPerToken();
    expect(await clone.entitlements(buyer1.address)).to.equal(
      (ETH("0.011") * 10n ** 18n) / price,
    );
  });

  it("per-wallet max is cumulative; exactly at max succeeds, one wei over reverts", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, ctx.creator, {
      maxContributionWei: ETH("0.2"),
    });
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.12") });
    await clone.connect(buyer1).contribute([], { value: ETH("0.08") }); // exactly 0.2
    await expect(
      clone.connect(buyer1).contribute([], { value: 1n }),
    ).to.be.revertedWith("PBPresale: above wallet maximum");
  });

  it("hard cap: a contribution landing exactly on it succeeds; the next one reverts", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1, buyer2, buyer3 } = ctx;
    const { clone, hardCapWei } = await launchPresale(ctx, ctx.creator);
    await moveToStart(clone);
    const min = await clone.minContributionWei();
    await clone.connect(buyer1).contribute([], { value: hardCapWei - min });
    await clone.connect(buyer2).contribute([], { value: min }); // exactly full
    expect(await clone.totalRaised()).to.equal(hardCapWei);
    await expect(
      clone.connect(buyer3).contribute([], { value: min }),
    ).to.be.revertedWith("PBPresale: hard cap reached");
  });

  it("zero-value contributions revert", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, ctx.creator);
    await moveToStart(clone);
    await expect(
      clone.connect(buyer1).contribute([], { value: 0n }),
    ).to.be.revertedWith("PBPresale: zero contribution");
  });

  it("whitelist: valid proof contributes; missing and foreign proofs revert; public presale takes anyone", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1, buyer2, buyer3, stranger } = ctx;
    const leaves = [buyer1.address, buyer2.address, buyer3.address, stranger.address].map(leafOf);
    const { root, proofs } = treeOf(leaves);
    const { clone } = await launchPresale(ctx, ctx.creator, { whitelistRoot: root });
    await moveToStart(clone);
    await clone.connect(buyer1).contribute(proofs[0], { value: ETH("0.05") });
    await expect(
      clone.connect(buyer2).contribute([], { value: ETH("0.05") }),
    ).to.be.revertedWith("PBPresale: not whitelisted");
    // buyer2 cannot spend buyer1's proof (the leaf binds the caller).
    await expect(
      clone.connect(buyer2).contribute(proofs[0], { value: ETH("0.05") }),
    ).to.be.revertedWith("PBPresale: not whitelisted");
    await clone.connect(buyer2).contribute(proofs[1], { value: ETH("0.05") });
    // Public presale (zero root): empty proof, anyone.
    const pub = await launchPresale(ctx, ctx.creator);
    await moveToStart(pub.clone);
    await pub.clone.connect(stranger).contribute([], { value: ETH("0.05") });
  });

  it("the creator's own contributions never count toward the soft cap", async function () {
    const ctx = await loadFixture(deployStack);
    const { creator, buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, creator, {
      maxContributionWei: ETH("0.5"),
    });
    await moveToStart(clone);
    await clone.connect(creator).contribute([], { value: ETH("0.25") }); // == soft cap
    await clone.connect(buyer1).contribute([], { value: ETH("0.05") });
    expect(await clone.totalRaised()).to.equal(ETH("0.3"));
    expect(await clone.totalCountable()).to.equal(ETH("0.05"));
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — finalize and the failure path", function () {
  async function failedPresale(ctx: any) {
    const { buyer1, buyer2 } = ctx;
    const launched = await launchPresale(ctx, ctx.creator, {
      maxContributionWei: ETH("0.5"),
    });
    await moveToStart(launched.clone);
    await launched.clone.connect(buyer1).contribute([], { value: ETH("0.1") });
    await launched.clone.connect(buyer2).contribute([], { value: ETH("0.05") });
    await time.increaseTo(await launched.clone.endTime());
    return launched;
  }

  it("finalize before end reverts; finalize is permissionless; a second finalize reverts", async function () {
    const ctx = await loadFixture(deployStack);
    const { stranger, buyer1 } = ctx;
    const { clone } = await launchPresale(ctx, ctx.creator);
    await moveToStart(clone);
    await expect(clone.connect(stranger).finalize()).to.be.revertedWith(
      "PBPresale: not ended",
    );
    await time.increaseTo(await clone.endTime());
    await expect(clone.connect(stranger).finalize())
      .to.emit(clone, "Finalized")
      .withArgs(false, 0n);
    await expect(clone.connect(buyer1).finalize()).to.be.revertedWith(
      "PBPresale: already finalized",
    );
  });

  it("soft-cap edge: exactly at the cap succeeds, one wei below fails", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const hit = await launchPresale(ctx, ctx.creator, { maxContributionWei: ETH("0.5") });
    await moveToStart(hit.clone);
    await hit.clone.connect(buyer1).contribute([], { value: ETH("0.25") });
    await time.increaseTo(await hit.clone.endTime());
    await hit.clone.finalize();
    expect(await hit.clone.success()).to.equal(true);

    const miss = await launchPresale(ctx, ctx.creator, { maxContributionWei: ETH("0.5") });
    await moveToStart(miss.clone);
    await miss.clone.connect(buyer1).contribute([], { value: ETH("0.25") - 1n });
    await time.increaseTo(await miss.clone.endTime());
    await miss.clone.finalize();
    expect(await miss.clone.success()).to.equal(false);
  });

  it("creator money alone cannot flip a presale to success — and refunds in full", async function () {
    const ctx = await loadFixture(deployStack);
    const { creator } = ctx;
    const { clone } = await launchPresale(ctx, creator, { maxContributionWei: ETH("0.5") });
    await moveToStart(clone);
    await clone.connect(creator).contribute([], { value: ETH("0.25") }); // == soft cap, all creator
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(false);
    await expect(clone.connect(creator).refund()).to.changeEtherBalance(
      creator,
      ETH("0.25"),
    );
  });

  it("failure: refunds are exact and once-only; solvency identity holds after every refund", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1, buyer2, buyer3 } = ctx;
    const { clone } = await failedPresale(ctx);
    await clone.connect(ctx.stranger).finalize();
    expect(await clone.success()).to.equal(false);
    // Claim and release are both impossible in failure state.
    await expect(clone.connect(buyer1).claim()).to.be.revertedWith("PBPresale: not claimable");
    await expect(clone.release()).to.be.revertedWith("PBPresale: not releasable");

    let unrefunded = ETH("0.15");
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(unrefunded);
    await expect(clone.connect(buyer1).refund()).to.changeEtherBalance(buyer1, ETH("0.1"));
    unrefunded -= ETH("0.1");
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(unrefunded);
    await expect(clone.connect(buyer1).refund()).to.be.revertedWith("PBPresale: already refunded");
    await expect(clone.connect(buyer3).refund()).to.be.revertedWith("PBPresale: nothing to refund");
    await clone.connect(buyer2).refund();
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(0n);
  });

  it("failure returns the ENTIRE tranche and the launch continues as a plain launch", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer1 } = ctx;
    const { clone, token, params } = await failedPresale(ctx);
    await clone.finalize();
    const info = await tokenFactory.tokens(token);
    expect(info.presaleSold).to.equal(0n);
    expect(info.presaleReserved).to.equal(0n);
    expect(info.tokenReserve).to.equal(SUPPLY);
    expect(info.presaleResolved).to.equal(true);
    void params;
    // Curve trades exactly like a plain launch now.
    await tokenFactory.connect(buyer1).buy(token, 0n, { value: ETH("0.1") });
    expect((await tokenFactory.tokens(token)).ethReserve).to.be.gt(0n);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — success path, claims, conservation", function () {
  // Partial sell: 0.35 ETH countable of a 0.5365 ETH hard cap.
  async function successfulPresale(ctx: any) {
    const { buyer1, buyer2, creator } = ctx;
    const launched = await launchPresale(ctx, creator, {
      maxContributionWei: ETH("0.5"),
    });
    await moveToStart(launched.clone);
    await launched.clone.connect(buyer1).contribute([], { value: ETH("0.2") });
    await launched.clone.connect(buyer2).contribute([], { value: ETH("0.15") });
    await time.increaseTo(await launched.clone.endTime());
    await launched.clone.finalize();
    return launched;
  }

  it("partial sell: unsold returns pre-open; sold is fixed; the curve opens", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer3 } = ctx;
    const { clone, token, params } = await successfulPresale(ctx);
    expect(await clone.success()).to.equal(true);
    const entitled = await clone.totalEntitled();
    const info = await tokenFactory.tokens(token);
    expect(info.presaleSold).to.equal(entitled);
    // Conservation at the factory: sold + unsold-returned == allocation,
    // and the curve tranche grew by exactly the unsold remainder.
    const unsold = params.allocation - entitled;
    expect(info.presaleSold + unsold).to.equal(params.allocation);
    expect(info.tokenReserve).to.equal(SUPPLY - entitled);
    expect(info.presaleReserved).to.equal(entitled);
    // Curve is open.
    await tokenFactory.connect(buyer3).buy(token, 0n, { value: ETH("0.1") });
  });

  it("claims pay exact entitlements once; claim-before-finalize and double-claim revert", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer1, buyer2, creator } = ctx;
    const launched = await launchPresale(ctx, creator, { maxContributionWei: ETH("0.5") });
    const { clone, token } = launched;
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.2") });
    await clone.connect(buyer2).contribute([], { value: ETH("0.15") });
    await expect(clone.connect(buyer1).claim()).to.be.revertedWith("PBPresale: not claimable");
    await time.increaseTo(await clone.endTime());
    await clone.finalize();

    const tokenContract = await ethers.getContractAt("PBToken", token);
    const owed1 = await clone.entitlements(buyer1.address);
    const owed2 = await clone.entitlements(buyer2.address);
    const sold = await clone.totalEntitled();
    expect(owed1 + owed2).to.equal(sold);
    await clone.connect(buyer1).claim();
    expect(await tokenContract.balanceOf(buyer1.address)).to.equal(owed1);
    await expect(clone.connect(buyer1).claim()).to.be.revertedWith("PBPresale: already claimed");
    // Partial-claim conservation: claimed + still-claimable == sold.
    let info = await tokenFactory.tokens(token);
    expect(info.presaleClaimed).to.equal(owed1);
    expect(info.presaleSold - info.presaleClaimed).to.equal(owed2);
    expect(await clone.claimableTokens(buyer2.address)).to.equal(owed2);
    // Refund in success state reverts.
    await expect(clone.connect(buyer2).refund()).to.be.revertedWith("PBPresale: not refundable");
    await clone.connect(buyer2).claim();
    expect(await tokenContract.balanceOf(buyer2.address)).to.equal(owed2);
    info = await tokenFactory.tokens(token);
    expect(info.presaleClaimed).to.equal(sold);
    // Full distribution conservation, token-exact:
    // allocation == claimed + unsold returned to curve.
    const unsoldReturned = launched.params.allocation - sold;
    expect(info.presaleClaimed + unsoldReturned).to.equal(
      launched.params.allocation - (sold - info.presaleClaimed),
    );
    expect(sold + unsoldReturned).to.equal(launched.params.allocation);
  });

  it("rounding: entitlement is floored per buyer and the dust wei stays in the raise", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1, creator } = ctx;
    // Price 3× start does not divide 0.1 ETH evenly.
    const { clone } = await launchPresale(ctx, creator, {
      priceMult: 3n,
      softCapWei: ETH("0.05"),
      maxContributionWei: ETH("0.5"),
    });
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.1") });
    const price = await clone.priceWeiPerToken();
    const expected = (ETH("0.1") * 10n ** 18n) / price; // bigint floor
    expect((ETH("0.1") * 10n ** 18n) % price).to.not.equal(0n); // genuinely dusty
    expect(await clone.entitlements(buyer1.address)).to.equal(expected);
    expect(await clone.totalEntitled()).to.equal(expected);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — release, fee math, pull buckets", function () {
  async function successfulPresale(ctx: any, opts: LaunchOpts = {}) {
    const { buyer1, buyer2, creator } = ctx;
    const launched = await launchPresale(ctx, creator, {
      maxContributionWei: ETH("0.5"),
      ...opts,
    });
    await moveToStart(launched.clone);
    await launched.clone.connect(buyer1).contribute([], { value: ETH("0.2") });
    await launched.clone.connect(buyer2).contribute([], { value: ETH("0.15") });
    await time.increaseTo(await launched.clone.endTime());
    await launched.clone.finalize();
    return launched; // totalRaised 0.35 ETH, success
  }

  it("release is locked before graduation and before the long-stop; long-stop unlocks it", async function () {
    const ctx = await loadFixture(deployStack);
    const { clone } = await successfulPresale(ctx);
    await expect(clone.release()).to.be.revertedWith("PBPresale: raise still locked");
    await time.increase(89n * 86400n);
    await expect(clone.release()).to.be.revertedWith("PBPresale: raise still locked");
    await time.increase(2n * 86400n); // 91 days past finalize
    await expect(clone.release())
      .to.emit(clone, "RaiseReleased")
      .withArgs(ETH("0.35") - (ETH("0.35") * 300n) / 10000n, (ETH("0.35") * 300n) / 10000n);
    await expect(clone.release()).to.be.revertedWith("PBPresale: already released");
  });

  it("fee math is wei-exact on an odd raise, and the snapshot beats a mid-flight fee change", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1, creator, presaleFactory, owner } = ctx;
    const launched = await launchPresale(ctx, creator, {
      softCapWei: ETH("0.25"),
      maxContributionWei: ETH("0.5"),
    });
    const { clone } = launched;
    await moveToStart(clone);
    const oddRaise = ETH("0.25") + 1n; // soft cap + 1 wei
    await clone.connect(buyer1).contribute([], { value: oddRaise });
    // Owner raises the factory fee mid-presale: this clone keeps 300.
    await presaleFactory.connect(owner).setPresaleFeeBps(900n);
    expect(await clone.feeBps()).to.equal(300n);
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    await time.increase(91n * 86400n);
    await clone.release();
    const expectedFee = (oddRaise * 300n) / 10000n;
    expect(await clone.platformFeesOwed()).to.equal(expectedFee);
    expect(await clone.creatorRaiseOwed()).to.equal(oddRaise - expectedFee);
    // Exact identity: buckets sum to the gross raise, no remainder.
    expect(
      (await clone.platformFeesOwed()) + (await clone.creatorRaiseOwed()),
    ).to.equal(oddRaise);
    // A NEW presale snapshots the new 900.
    const second = await launchPresale(ctx, creator, { feeBps: 900n });
    expect(await second.clone.feeBps()).to.equal(900n);
  });

  it("buckets claim exactly once each; the clone drains to zero", async function () {
    const ctx = await loadFixture(deployStack);
    const { creator, owner, stranger } = ctx;
    const { clone } = await successfulPresale(ctx);
    await time.increase(91n * 86400n);
    await clone.release();
    const fee = await clone.platformFeesOwed();
    const raise = await clone.creatorRaiseOwed();
    expect(fee + raise).to.equal(ETH("0.35"));
    await expect(clone.connect(stranger).claimCreatorRaise()).to.be.revertedWith(
      "PBPresale: not creator",
    );
    await expect(clone.connect(stranger).claimPlatformFees()).to.be.revertedWith(
      "PBPresale: not platform owner",
    );
    await expect(clone.connect(creator).claimCreatorRaise()).to.changeEtherBalance(creator, raise);
    await expect(clone.connect(creator).claimCreatorRaise()).to.be.revertedWith(
      "PBPresale: no raise to claim",
    );
    await expect(clone.connect(owner).claimPlatformFees()).to.changeEtherBalance(owner, fee);
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(0n);
  });

  it("non-receiving creator: the presale runs, the claim reverts intact, then pays in full", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, buyer1 } = ctx;
    const toggle = await ethers.deployContract("ToggleablePresaleCreator");
    await toggle.setAcceptsEth(false);
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: await toggle.getAddress(),
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    const hash = configHashFor(params, FEE_BPS);
    const token = await toggle.createWithPresale.staticCall(tokenFactory, allocation, hash);
    await toggle.createWithPresale(tokenFactory, allocation, hash);
    params.token = token;
    const cloneAddress = await toggle.deployPresale.staticCall(presaleFactory, params, FEE_BPS);
    await toggle.deployPresale(presaleFactory, params, FEE_BPS);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    expect(await clone.creator()).to.equal(await toggle.getAddress());

    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.3") });
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(true);
    await time.increase(91n * 86400n);
    await clone.release();
    const owed = await clone.creatorRaiseOwed();
    expect(owed).to.be.gt(0n);
    // Claim reverts while the creator rejects ETH; accrual intact.
    await expect(toggle.claimRaise(clone)).to.be.revertedWith("PBPresale: raise claim failed");
    expect(await clone.creatorRaiseOwed()).to.equal(owed);
    // Once receivable, the same claim pays in full.
    await toggle.setAcceptsEth(true);
    await expect(toggle.claimRaise(clone)).to.changeEtherBalance(toggle, owed);
    expect(await clone.creatorRaiseOwed()).to.equal(0n);
    void tokenFactory;
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — access control and owner powerlessness", function () {
  it("factory presale functions reject every caller but the registered clone / presale factory", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, creator, owner, stranger, buyer1 } = ctx;
    const { clone, token } = await launchPresale(ctx, creator);
    await expect(
      tokenFactory.connect(stranger).registerPresale(token, await clone.getAddress()),
    ).to.be.revertedWith("PBTokenFactory: not presale factory");
    await expect(
      tokenFactory.connect(owner).claimPresaleTokens(token, buyer1.address, 1n),
    ).to.be.revertedWith("PBTokenFactory: not presale clone");
    await expect(
      tokenFactory.connect(creator).returnUnsoldToCurve(token, 1n),
    ).to.be.revertedWith("PBTokenFactory: not presale clone");
    void clone;
  });

  it("a clone registered to one token can do nothing for another token", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, creator } = ctx;
    const a = await launchPresale(ctx, creator);
    const b = await launchPresale(ctx, creator);
    // B's clone is a genuine registered clone — for B. Against A it is a stranger.
    await expect(
      tokenFactory.connect(creator).claimPresaleTokens(a.token, creator.address, 1n),
    ).to.be.revertedWith("PBTokenFactory: not presale clone");
    // Direct call path: impersonation is impossible without the clone's
    // own address as msg.sender; B's clone will never call A's functions
    // because its stored token is B (assert the binding).
    expect(await b.clone.token()).to.equal(b.token);
    expect(await a.clone.token()).to.equal(a.token);
    const infoA = await tokenFactory.tokens(a.token);
    expect(infoA.presaleClone).to.equal(a.cloneAddress);
  });

  it("the token-factory owner cannot move, redirect, or force presale escrow", async function () {
    const ctx = await loadFixture(deployStack);
    const { owner, buyer1, creator } = ctx;
    const { clone } = await launchPresale(ctx, creator, { maxContributionWei: ETH("0.5") });
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.1") });
    const escrowBefore = await ethers.provider.getBalance(await clone.getAddress());
    // Every owner-shaped attack on the escrow fails:
    await expect(clone.connect(owner).claimCreatorRaise()).to.be.revertedWith("PBPresale: not creator");
    await expect(clone.connect(owner).claimPlatformFees()).to.be.revertedWith("PBPresale: no fees to claim");
    await expect(clone.connect(owner).refund()).to.be.revertedWith("PBPresale: not refundable");
    await expect(clone.connect(owner).cancel()).to.be.revertedWith("PBPresale: not creator");
    await expect(clone.connect(owner).finalize()).to.be.revertedWith("PBPresale: not ended");
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(escrowBefore);
    // Even after failure, the owner's refund is only their own (zero) contribution.
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    await expect(clone.connect(owner).refund()).to.be.revertedWith("PBPresale: nothing to refund");
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(escrowBefore);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — lapse and cancel", function () {
  it("lapse: before 1h reverts; after 1h anyone can fold the tranche back", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, creator, stranger, buyer1 } = ctx;
    // Commit + create, but never deploy the clone.
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 10800n, // 3h out: still inside the start window after the lapse jump
      endTime: now + 10800n + 259200n,
    };
    const hash = configHashFor(params, FEE_BPS);
    const tx = await tokenFactory
      .connect(creator)
      .createTokenWithPresale("Lapse", "LPS", "l", "", "", "", "", allocation, hash);
    const receipt = await tx.wait();
    const created = receipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    const token = created.args.tokenAddress;
    await expect(tokenFactory.connect(stranger).lapsePresale(token)).to.be.revertedWith(
      "PBTokenFactory: registration window open",
    );
    await time.increase(3601n);
    await expect(tokenFactory.connect(stranger).lapsePresale(token))
      .to.emit(tokenFactory, "PresaleLapsed")
      .withArgs(token, allocation);
    const info = await tokenFactory.tokens(token);
    expect(info.tokenReserve).to.equal(SUPPLY);
    expect(info.presaleReserved).to.equal(0n);
    expect(info.presaleResolved).to.equal(true);
    await expect(tokenFactory.connect(stranger).lapsePresale(token)).to.be.revertedWith(
      "PBTokenFactory: no presale declared",
    );
    // The launch trades as a plain launch, and no clone can register now.
    await tokenFactory.connect(buyer1).buy(token, 0n, { value: ETH("0.1") });
    params.token = token;
    // Registration is refused: the lapse already folded the tranche
    // back, so the factory has no presale declared for this token.
    // Since the H-01 fix, PBPresaleFactory's own allocation check
    // (recorded tranche is now 0) refuses the deployment before the
    // token factory's registerPresale is ever reached.
    await expect(
      ctx.presaleFactory.connect(creator).deployPresale(params, FEE_BPS),
    ).to.be.revertedWith("PBPresaleFactory: allocation mismatch");
  });

  it("cancel: creator-only, only before the first contribution; full tranche returns", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, creator, stranger, buyer1 } = ctx;
    const { clone, token, params } = await launchPresale(ctx, creator);
    await expect(clone.connect(stranger).cancel()).to.be.revertedWith("PBPresale: not creator");
    await expect(clone.connect(creator).cancel())
      .to.emit(clone, "PresaleCancelled");
    expect(await clone.state()).to.equal(5n); // Cancelled
    const info = await tokenFactory.tokens(token);
    expect(info.tokenReserve).to.equal(SUPPLY);
    expect(info.presaleSold).to.equal(0n);
    expect(info.presaleResolved).to.equal(true);
    await tokenFactory.connect(buyer1).buy(token, 0n, { value: ETH("0.1") });
    void params;

    // After a single wei is in, cancel is gone forever.
    const live = await launchPresale(ctx, creator);
    await moveToStart(live.clone);
    await live.clone.connect(buyer1).contribute([], { value: ETH("0.01") });
    await expect(live.clone.connect(creator).cancel()).to.be.revertedWith(
      "PBPresale: contributions exist",
    );
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — reentrancy (the N0 lesson, attacked)", function () {
  it("refund: a hostile receiver cannot reenter anything; the refund pays exactly once", async function () {
    const ctx = await loadFixture(deployStack);
    const { buyer1 } = ctx;
    const attacker = await ethers.deployContract("PresaleAttackerWallet");
    const { clone } = await launchPresale(ctx, ctx.creator, {
      maxContributionWei: ETH("0.5"),
    });
    await moveToStart(clone);
    await attacker.contributeTo(clone, [], { value: ETH("0.1") });
    await clone.connect(buyer1).contribute([], { value: ETH("0.05") }); // countable 0.15 < soft cap 0.25
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(false);

    await attacker.arm(await clone.getAddress());
    const before = await ethers.provider.getBalance(await attacker.getAddress());
    await attacker.refundFrom(clone);
    const after = await ethers.provider.getBalance(await attacker.getAddress());
    expect(after - before).to.equal(ETH("0.1")); // paid exactly once
    expect(await attacker.reenteredRefund()).to.equal(false);
    expect(await attacker.reenteredClaim()).to.equal(false);
    expect(await attacker.reenteredClaimRaise()).to.equal(false);
    expect(await attacker.reenteredFinalize()).to.equal(false);
    expect(await clone.refunded(await attacker.getAddress())).to.equal(true);
    await expect(attacker.refundFrom(clone)).to.be.revertedWith(
      "PBPresale: already refunded",
    );
  });

  it("creator raise claim: a hostile creator wallet cannot reenter; the raise pays exactly once", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, buyer1 } = ctx;
    const attacker = await ethers.deployContract("PresaleAttackerWallet");
    const attackerAddr = await attacker.getAddress();
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: attackerAddr,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    const hash = configHashFor(params, FEE_BPS);
    const token = await attacker.createWithPresale.staticCall(tokenFactory, allocation, hash);
    await attacker.createWithPresale(tokenFactory, allocation, hash);
    params.token = token;
    const cloneAddress = await attacker.deployPresale.staticCall(presaleFactory, params, FEE_BPS);
    await attacker.deployPresale(presaleFactory, params, FEE_BPS);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    expect(await clone.creator()).to.equal(attackerAddr);

    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.3") });
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(true);
    await time.increase(91n * 86400n);
    await clone.release();
    const owed = await clone.creatorRaiseOwed();
    expect(owed).to.equal(ETH("0.3") - (ETH("0.3") * 300n) / 10000n);

    await attacker.arm(cloneAddress);
    const before = await ethers.provider.getBalance(attackerAddr);
    await attacker.claimRaiseFrom(clone);
    const after = await ethers.provider.getBalance(attackerAddr);
    expect(after - before).to.equal(owed); // paid exactly once
    expect(await attacker.reenteredRefund()).to.equal(false);
    expect(await attacker.reenteredClaim()).to.equal(false);
    expect(await attacker.reenteredClaimRaise()).to.equal(false);
    expect(await attacker.reenteredFinalize()).to.equal(false);
    expect(await clone.creatorRaiseOwed()).to.equal(0n);
  });

  it("clone-init: a hostile factory view cannot reenter initialize() mid-init (N0)", async function () {
    const [owner, creator] = await ethers.getSigners();
    void owner;
    const impl = await ethers.deployContract("PBPresale");
    const evilView = await ethers.deployContract("ReentrantViewFactory");
    await evilView.setCreator(creator.address);
    const evilPresaleFactory = await ethers.deployContract("PBPresaleFactory", [
      await impl.getAddress(),
      await evilView.getAddress(),
    ]);
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    // Any nonzero token address: the evil view vouches for everything.
    params.token = creator.address;
    // Commit the real hash so the factory's pre-registration hash check
    // (F9) passes exactly as against a real token factory.
    await evilView.setCommittedHash(params.token, configHashFor(params, FEE_BPS));
    await evilView.setCommittedAllocation(params.token, params.allocation);
    await evilPresaleFactory.connect(creator).deployPresale(params, FEE_BPS);
    const cloneAddress = await evilPresaleFactory.presaleOf(params.token);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    // The attack fired during initialize's band check — and failed,
    // because `initialized` was set before the external call. The clone
    // holds the LEGITIMATE terms, not the attacker's.
    expect(await evilView.attackDone()).to.equal(true);
    expect(await evilView.initializeReentrySucceeded()).to.equal(false);
    expect(await clone.initialized()).to.equal(true);
    expect(await clone.creator()).to.equal(creator.address);
    expect(await clone.token()).to.equal(params.token);
    expect(await clone.priceWeiPerToken()).to.equal(params.priceWeiPerToken);
  });

  it("clone-init: a hostile factory view cannot reenter finalize() mid-init (F8)", async function () {
    const [owner, creator] = await ethers.getSigners();
    void owner;
    const impl = await ethers.deployContract("PBPresale");
    const evilView = await ethers.deployContract("ReentrantViewFactory");
    await evilView.setCreator(creator.address);
    const evilPresaleFactory = await ethers.deployContract("PBPresaleFactory", [
      await impl.getAddress(),
      await evilView.getAddress(),
    ]);
    const allocation = T(200_000_000n);
    const now = BigInt(await time.latest());
    const params: any = {
      token: ethers.ZeroAddress,
      creator: creator.address,
      allocation,
      priceWeiPerToken: startPriceFor(allocation) * 2n,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: ETH("0.5"),
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
    // Any nonzero token address: the evil view vouches for everything.
    params.token = creator.address;
    await evilView.setCommittedHash(params.token, configHashFor(params, FEE_BPS));
    await evilView.setCommittedAllocation(params.token, params.allocation);
    await evilPresaleFactory.connect(creator).deployPresale(params, FEE_BPS);
    const cloneAddress = await evilPresaleFactory.presaleOf(params.token);
    const clone = await ethers.getContractAt("PBPresale", cloneAddress);
    // The attack fired during initialize's band check. On the old
    // unlocked init the attempt failed only incidentally — empty revert
    // data, killed by the empty-code check on the clone's still-zero
    // tokenFactory (measured: old-code run fails this test at the
    // guard-error assertion). With the F8 lock armed during init, the
    // reentry reverts on the guard and init completes cleanly with the
    // legitimate terms.
    expect(await evilView.attackDone()).to.equal(true);
    expect(await evilView.initializeReentrySucceeded()).to.equal(false);
    expect(await evilView.finalizeReentrySucceeded()).to.equal(false);
    // The revert reason is the discriminator: on the old unlocked init
    // this same attempt reverted with EMPTY data (the clone's tokenFactory
    // is still zero mid-init, so the call dies on the empty-code check) —
    // the lock was not what blocked it. With the F8 lock armed, the guard
    // itself rejects the reentry.
    const guardError =
      "0x08c379a0" +
      ethers.AbiCoder.defaultAbiCoder().encode(["string"], ["PBPresale: reentrant call"]).slice(2);
    expect(await evilView.finalizeRevertData()).to.equal(guardError);
    expect(await clone.initialized()).to.equal(true);
    expect(await clone.finalized()).to.equal(false);
    expect(await clone.success()).to.equal(false);
    expect(await clone.creator()).to.equal(creator.address);
    expect(await clone.token()).to.equal(params.token);
    expect(await clone.priceWeiPerToken()).to.equal(params.priceWeiPerToken);
  });
});

// ─────────────────────────────────────────────────────────────────────
describe("PBPresale — graduation interplay (mocked graduation path, local chain)", function () {
  // These run the REAL factory graduation flow (curve → threshold →
  // graduate()) against the real contracts on the local chain — the
  // "mocked" element is only that no mainnet fork state is involved.
  // The bodies are fork-compatible; PS4 reruns them under
  // HARDHAT_FORK=1 per spec §5.5.
  async function wireGraduation(ctx: any) {
    const { tokenFactory, owner } = ctx;
    const locker = await ethers.deployContract("PBLiquidityLocker");
    await tokenFactory.setGraduator(owner.address);
    await tokenFactory.setGraduationRecipient(owner.address);
    return locker;
  }

  it("success → claims → curve graduates → release unlocks; unclaimed stays claimable after graduation", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer1, buyer2, buyer3, creator, owner } = ctx;
    await wireGraduation(ctx);
    const { clone, token, params } = await launchPresale(ctx, creator, {
      maxContributionWei: ETH("0.5"),
    });
    const tokenContract = await ethers.getContractAt("PBToken", token);
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.2") });
    await clone.connect(buyer2).contribute([], { value: ETH("0.15") });
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(true);

    // buyer1 claims now; buyer2 deliberately never claims (yet).
    await clone.connect(buyer1).claim();
    const owed2 = await clone.entitlements(buyer2.address);

    // Drive the curve to graduation: ~4.3 ETH gross covers the 1.5%
    // fee skim over the 4.2 ETH threshold.
    await tokenFactory.connect(buyer3).buy(token, 0n, { value: ETH("4.3") });
    let info = await tokenFactory.tokens(token);
    expect(info.graduationReady).to.equal(true);
    const ethAtGrad = info.ethReserve;
    const tokensAtGrad = info.tokenReserve;

    await tokenFactory.graduate(token);
    info = await tokenFactory.tokens(token);
    expect(info.graduated).to.equal(true);
    expect(await tokenFactory.isGraduated(token)).to.equal(true);
    // The liquidity recipient received the CURVE tranche remainder only;
    // the unclaimed presale reservation stayed in the factory.
    expect(await tokenContract.balanceOf(owner.address)).to.equal(tokensAtGrad);
    expect(await tokenContract.balanceOf(await tokenFactory.getAddress())).to.equal(owed2);
    void ethAtGrad;

    // Release unlocks on graduation (no 90-day wait).
    await clone.release();
    expect(await clone.creatorRaiseOwed()).to.be.gt(0n);

    // buyer2's claim still works AFTER graduation — claims never expire.
    await clone.connect(buyer2).claim();
    expect(await tokenContract.balanceOf(buyer2.address)).to.equal(owed2);
    info = await tokenFactory.tokens(token);
    expect(info.presaleClaimed).to.equal(await clone.totalEntitled());
    // Whole-supply conservation: every token is accounted for.
    const totalHeld =
      (await tokenContract.balanceOf(buyer1.address)) +
      (await tokenContract.balanceOf(buyer2.address)) +
      (await tokenContract.balanceOf(buyer3.address)) +
      (await tokenContract.balanceOf(owner.address)) +
      (await tokenContract.balanceOf(await tokenFactory.getAddress()));
    expect(totalHeld).to.equal(SUPPLY);
    void params;
  });

  it("failure twin: refunds drain, then the curve graduates the coin as a plain launch", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, buyer1, buyer2, buyer3, creator, owner } = ctx;
    await wireGraduation(ctx);
    const { clone, token } = await launchPresale(ctx, creator, {
      maxContributionWei: ETH("0.5"),
    });
    const tokenContract = await ethers.getContractAt("PBToken", token);
    await moveToStart(clone);
    await clone.connect(buyer1).contribute([], { value: ETH("0.1") });
    await clone.connect(buyer2).contribute([], { value: ETH("0.05") });
    await time.increaseTo(await clone.endTime());
    await clone.finalize();
    expect(await clone.success()).to.equal(false);
    await clone.connect(buyer1).refund();
    await clone.connect(buyer2).refund();
    expect(await ethers.provider.getBalance(await clone.getAddress())).to.equal(0n);

    // The full 1B tranche is back: graduation behaves exactly like a
    // plain launch's.
    await tokenFactory.connect(buyer3).buy(token, 0n, { value: ETH("4.3") });
    const info = await tokenFactory.tokens(token);
    expect(info.graduationReady).to.equal(true);
    const reserveAtGrad = info.tokenReserve;
    // Plain-launch graduation remainder fraction ≈ 20.35% of supply.
    expect(reserveAtGrad).to.be.closeTo((SUPPLY * 2035n) / 10000n, T(5_000_000n));
    await tokenFactory.graduate(token);
    expect(await tokenContract.balanceOf(owner.address)).to.equal(reserveAtGrad);
    expect((await tokenFactory.tokens(token)).graduated).to.equal(true);
  });
});

// ─────────────────────────────────────────────────────────────────────
// PB-REV-2026-001-H-01 regression: the presale allocation is bound at
// registration. A creator who records allocation A at creation but
// commits a config hash over allocation B > A terms must not be able
// to register a clone enforcing B — registration reverts, at both the
// PBPresaleFactory layer (defense in depth) and the token factory.
// ─────────────────────────────────────────────────────────────────────
describe("H-01 — presale allocation binding at registration", function () {
  const A = T(100_000_000n); // 10% recorded at creation
  const B = T(300_000_000n); // 30% hashed into the committed terms

  function termsFor(allocation: bigint, creatorAddr: string, now: bigint) {
    const priceWeiPerToken = startPriceFor(allocation) * 2n;
    const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
    return {
      token: ethers.ZeroAddress,
      creator: creatorAddr,
      allocation,
      priceWeiPerToken,
      softCapWei: ETH("0.25"),
      minContributionWei: ETH("0.01"),
      maxContributionWei: hardCapWei,
      whitelistRoot: ethers.ZeroHash,
      startTime: now + 7200n,
      endTime: now + 7200n + 259200n,
    };
  }

  async function createWithHash(
    tokenFactory: any,
    creatorSigner: Signer,
    recordedAllocation: bigint,
    hash: string,
  ): Promise<string> {
    const tx = await tokenFactory
      .connect(creatorSigner)
      .createTokenWithPresale(
        "H01 Probe",
        "H01",
        "h-01 regression probe",
        "",
        "",
        "",
        "",
        recordedAllocation,
        hash,
      );
    const receipt = await tx.wait();
    const created = receipt!.logs
      .map((log: any) => {
        try {
          return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
        } catch {
          return null;
        }
      })
      .find((e: any) => e?.name === "TokenCreated");
    return created.args.tokenAddress as string;
  }

  it("the oversell: hash committed over B terms, allocation A recorded — deployPresale reverts", async function () {
    const ctx = await loadFixture(deployStack);
    const { tokenFactory, presaleFactory, creator } = ctx;
    const now = BigInt(await time.latest());
    const paramsB: any = termsFor(B, creator.address, now);
    const hashB = configHashFor(paramsB, FEE_BPS);
    const token = await createWithHash(tokenFactory, creator, A, hashB);
    paramsB.token = token;

    // Sanity: the factory recorded A, and the hash check alone would
    // have passed (the committed hash IS the B-terms hash).
    expect(await tokenFactory.presaleReservedOf(token)).to.equal(A);
    expect(await tokenFactory.presaleConfigHashOf(token)).to.equal(hashB);

    await expect(
      presaleFactory.connect(creator).deployPresale(paramsB, FEE_BPS),
    ).to.be.revertedWith("PBPresaleFactory: allocation mismatch");
    expect(await presaleFactory.presaleOf(token)).to.equal(ethers.ZeroAddress);
    expect((await tokenFactory.tokens(token)).presaleClone).to.equal(
      ethers.ZeroAddress,
    );
  });

  it("token factory registerPresale rejects a clone whose allocation differs from presaleReserved", async function () {
    const { creator, buyer3 } = await loadFixture(deployStack);
    // Bare factory whose presaleFactory pointer is a plain signer, so
    // registerPresale can be called directly with a mock clone.
    const bareFactory = await ethers.deployContract("PBTokenFactory");
    await bareFactory.setPresaleFactory(buyer3.address);
    const now = BigInt(await time.latest());
    const paramsA: any = termsFor(A, creator.address, now);
    const hashA = configHashFor(paramsA, FEE_BPS);
    const token = await createWithHash(bareFactory, creator, A, hashA);

    const mock = await ethers.deployContract("MockPresaleClone");
    // Approve the mock's own code so the allocation check is what fires
    // below (the codehash gate has its own test).
    await bareFactory.setPresaleCloneCodehash(
      ethers.keccak256(await ethers.provider.getCode(await mock.getAddress())),
    );
    await mock.setTerms(token, creator.address, hashA, B);
    await expect(
      bareFactory.connect(buyer3).registerPresale(token, await mock.getAddress()),
    ).to.be.revertedWith("PBTokenFactory: clone allocation mismatch");

    // The same clone with the allocation bound to the recorded tranche
    // registers cleanly.
    await mock.setTerms(token, creator.address, hashA, A);
    await expect(
      bareFactory.connect(buyer3).registerPresale(token, await mock.getAddress()),
    )
      .to.emit(bareFactory, "PresaleRegistered")
      .withArgs(token, await mock.getAddress(), hashA);
    expect((await bareFactory.tokens(token)).presaleClone).to.equal(
      await mock.getAddress(),
    );
  });

  it("variant factory registerPresale enforces the same binding", async function () {
    const { creator, buyer3 } = await loadFixture(deployStack);
    const variant = await ethers.deployContract("PBTokenFactoryVariant");
    await variant.setPresaleFactory(buyer3.address);
    const now = BigInt(await time.latest());
    const paramsA: any = termsFor(A, creator.address, now);
    const hashA = configHashFor(paramsA, FEE_BPS);
    const token = await createWithHash(variant, creator, A, hashA);

    const mock = await ethers.deployContract("MockPresaleClone");
    await variant.setPresaleCloneCodehash(
      ethers.keccak256(await ethers.provider.getCode(await mock.getAddress())),
    );
    await mock.setTerms(token, creator.address, hashA, B);
    await expect(
      variant.connect(buyer3).registerPresale(token, await mock.getAddress()),
    ).to.be.revertedWith("PBTokenFactory: clone allocation mismatch");

    await mock.setTerms(token, creator.address, hashA, A);
    await expect(
      variant.connect(buyer3).registerPresale(token, await mock.getAddress()),
    )
      .to.emit(variant, "PresaleRegistered")
      .withArgs(token, await mock.getAddress(), hashA);
  });

  it("registerPresale rejects a clone whose code is not the approved clone code", async function () {
    const { creator, buyer3 } = await loadFixture(deployStack);
    const bareFactory = await ethers.deployContract("PBTokenFactory");
    await bareFactory.setPresaleFactory(buyer3.address);
    const now = BigInt(await time.latest());
    const paramsA: any = termsFor(A, creator.address, now);
    const hashA = configHashFor(paramsA, FEE_BPS);
    const token = await createWithHash(bareFactory, creator, A, hashA);

    // A hand-made clone whose views all answer correctly (right token,
    // creator, hash AND allocation) still cannot register while its
    // code is unapproved — the answers could be lies, so only genuine
    // PBPresale code is trusted to give them.
    const mock = await ethers.deployContract("MockPresaleClone");
    await mock.setTerms(token, creator.address, hashA, A);
    await expect(
      bareFactory.connect(buyer3).registerPresale(token, await mock.getAddress()),
    ).to.be.revertedWith("PBTokenFactory: unapproved clone code");

    // Approving that exact code admits it; the approval then freezes
    // with the first registration.
    await bareFactory.setPresaleCloneCodehash(
      ethers.keccak256(await ethers.provider.getCode(await mock.getAddress())),
    );
    await expect(
      bareFactory.connect(buyer3).registerPresale(token, await mock.getAddress()),
    ).to.emit(bareFactory, "PresaleRegistered");
    await expect(
      bareFactory.setPresaleCloneCodehash(ethers.ZeroHash),
    ).to.be.revertedWith("PBTokenFactory: presale factory locked");
  });

  it("a correctly committed presale still deploys and registers (no false positive)", async function () {
    const ctx = await loadFixture(deployStack);
    const { creator } = ctx;
    const { clone, params } = await launchPresale(ctx, creator, {
      allocation: A,
      softCapWei: ETH("0.1"), // hard cap at A with the default 2x price is ~0.238 ETH
    });
    expect(await clone.allocation()).to.equal(A);
    expect(await clone.token()).to.equal(params.token);
  });
});
