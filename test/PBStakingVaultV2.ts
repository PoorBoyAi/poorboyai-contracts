import { expect } from "chai";
import { ethers } from "hardhat";
import { time, mine } from "@nomicfoundation/hardhat-toolbox/network-helpers";

const E = (n: string) => ethers.parseEther(n);
const U = (n: number) => BigInt(n) * 1_000_000n; // USDC-style 6-dec raw units
const LOCK = 1000; // seconds, test lock (mainnet uses 30 days)

describe("PBStakingVaultV2", function () {
  async function deployFixture() {
    const [owner, alice, bob, carol] = await ethers.getSigners();
    const stake = await ethers.deployContract("MockBatchToken", ["Stake Token", "STK"]);
    await stake.waitForDeployment();
    const reward = await ethers.deployContract("MockRewardUSD", ["Mock USD", "mUSD"]);
    await reward.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(),
      await reward.getAddress(),
      LOCK,
      E("10000"), // per-wallet cap
      E("100000"), // total cap
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();

    for (const u of [alice, bob, carol]) {
      await stake.mint(u.address, E("5000"));
      await stake.connect(u).approve(vaultAddr, ethers.MaxUint256);
    }
    await reward.mint(owner.address, U(1_000_000));
    await reward.connect(owner).approve(vaultAddr, ethers.MaxUint256);

    return { vault, vaultAddr, stake, reward, owner, alice, bob, carol };
  }

  async function blockTs(tx: any): Promise<number> {
    const receipt = await tx.wait();
    const block = await ethers.provider.getBlock(receipt.blockNumber);
    return Number(block!.timestamp);
  }

  // ─── Constructor ──────────────────────────────────────────────────────

  it("rejects bad constructor arguments", async function () {
    const { stake, reward } = await deployFixture();
    const s = await stake.getAddress();
    const r = await reward.getAddress();
    await expect(ethers.deployContract("PBStakingVaultV2", [ethers.ZeroAddress, r, LOCK, E("10"), E("100")]))
      .to.be.revertedWith("PBStakingVaultV2: zero stake token");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, ethers.ZeroAddress, LOCK, E("10"), E("100")]))
      .to.be.revertedWith("PBStakingVaultV2: zero reward token");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, s, LOCK, E("10"), E("100")]))
      .to.be.revertedWith("PBStakingVaultV2: tokens identical");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, r, 0, E("10"), E("100")]))
      .to.be.revertedWith("PBStakingVaultV2: zero lock duration");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, r, LOCK, 0, E("100")]))
      .to.be.revertedWith("PBStakingVaultV2: zero per-wallet cap");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, r, LOCK, E("100"), E("10")]))
      .to.be.revertedWith("PBStakingVaultV2: total cap below per-wallet cap");
    await expect(ethers.deployContract("PBStakingVaultV2", [s, r, LOCK, E("10000001"), E("20000000")]))
      .to.be.revertedWith("PBStakingVaultV2: per-wallet cap above hard max");
  });

  // ─── Staking basics ───────────────────────────────────────────────────

  it("stakes, records the lot and its unlock time, and holds the principal", async function () {
    const { vault, vaultAddr, stake, alice } = await deployFixture();
    const tx = await vault.connect(alice).stake(E("1000"));
    const ts = await blockTs(tx);
    await expect(tx).to.emit(vault, "Staked").withArgs(alice.address, E("1000"), ts + LOCK);
    expect(await vault.stakedBalance(alice.address)).to.equal(E("1000"));
    expect(await vault.totalStaked()).to.equal(E("1000"));
    expect(await stake.balanceOf(vaultAddr)).to.equal(E("1000"));
    expect(await stake.balanceOf(alice.address)).to.equal(E("4000"));
    const lot = await vault.lots(alice.address, 0);
    expect(lot.amount).to.equal(E("1000"));
    expect(lot.unlockTime).to.equal(ts + LOCK);
    expect(await vault.unlockedBalance(alice.address)).to.equal(0);
  });

  it("rejects zero stake and cap overflows", async function () {
    const { vault, alice, bob } = await deployFixture();
    await expect(vault.connect(alice).stake(0)).to.be.revertedWith("PBStakingVaultV2: zero stake");
    await expect(vault.connect(alice).stake(E("10001")))
      .to.be.revertedWith("PBStakingVaultV2: per-wallet cap exceeded");

    // Total cap: a small-cap vault fills up and refuses the overflow.
    const { stake, reward } = await deployFixture();
    const small = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(), await reward.getAddress(), LOCK, E("100"), E("150"),
    ]);
    await small.waitForDeployment();
    const smallAddr = await small.getAddress();
    await stake.connect(alice).approve(smallAddr, ethers.MaxUint256);
    await stake.connect(bob).approve(smallAddr, ethers.MaxUint256);
    await small.connect(alice).stake(E("100"));
    await expect(small.connect(bob).stake(E("100")))
      .to.be.revertedWith("PBStakingVaultV2: total cap exceeded");
    await small.connect(bob).stake(E("50"));
    expect(await small.totalStaked()).to.equal(E("150"));
  });

  it("rejects a stake when the token returns false", async function () {
    const { vault, stake, alice } = await deployFixture();
    await stake.setTransferFromMode(1);
    await expect(vault.connect(alice).stake(E("10")))
      .to.be.revertedWith("PBStakingVaultV2: transferFrom failed");
    expect(await vault.totalStaked()).to.equal(0);
  });

  // ─── Reward deposits ──────────────────────────────────────────────────

  it("guards reward deposits: owner only, no stakers, zero and dust deposits fail loud", async function () {
    const { vault, alice, bob } = await deployFixture();
    await expect(vault.connect(bob).depositRewards(U(100), 1000))
      .to.be.revertedWith("PBStakingVaultV2: not owner");
    await expect(vault.depositRewards(U(100), 1000))
      .to.be.revertedWith("PBStakingVaultV2: no stakers");
    await vault.connect(alice).stake(E("100"));
    await expect(vault.depositRewards(0, 1000)).to.be.revertedWith("PBStakingVaultV2: zero deposit");
    await expect(vault.depositRewards(U(100), 0)).to.be.revertedWith("PBStakingVaultV2: zero duration");
    // 999 raw units over 1000 seconds streams at rate 0 — refused.
    await expect(vault.depositRewards(999, 1000))
      .to.be.revertedWith("PBStakingVaultV2: deposit too small for duration");
  });

  // ─── Exact accrual math (18-dec stake vs 6-dec reward) ───────────────

  it("accrues and claims exactly across the 18/6 decimals split", async function () {
    const { vault, vaultAddr, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    const depTx = await vault.connect(owner).depositRewards(U(1000), 1000);
    const depTs = await blockTs(depTx);
    expect(await vault.rewardRate()).to.equal(1_000_000n); // 1000 USDC / 1000 s
    expect(await vault.periodFinish()).to.equal(depTs + 1000);
    expect(await vault.undistributed()).to.equal(0);

    await time.increaseTo(depTs + 500);
    expect(await vault.earned(alice.address)).to.equal(U(500));

    await time.increaseTo(depTs + 1000);
    expect(await vault.earned(alice.address)).to.equal(U(1000));

    // Past the end of the stream nothing more accrues.
    await time.increaseTo(depTs + 5000);
    expect(await vault.earned(alice.address)).to.equal(U(1000));

    const before = await reward.balanceOf(alice.address);
    await vault.connect(alice).claim();
    expect((await reward.balanceOf(alice.address)) - before).to.equal(U(1000));
    expect(await reward.balanceOf(vaultAddr)).to.equal(0);
    expect(await vault.totalUnclaimed()).to.equal(0);
    await expect(vault.connect(alice).claim())
      .to.be.revertedWith("PBStakingVaultV2: nothing to claim");
  });

  it("splits a stream fairly when a second staker joins mid-stream", async function () {
    const { vault, owner, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    const depTx = await vault.connect(owner).depositRewards(U(1000), 1000);
    const depTs = await blockTs(depTx);

    // Bob joins exactly halfway: Alice was alone for 500 s (500 USDC),
    // then they split the second 500 s evenly (250 each). (A tx sent
    // after increaseTo(T) executes at T+1 in this harness, hence +499.)
    await time.increaseTo(depTs + 499);
    await vault.connect(bob).stake(E("1000"));
    await time.increaseTo(depTs + 1000);
    expect(await vault.earned(alice.address)).to.equal(U(750));
    expect(await vault.earned(bob.address)).to.equal(U(250));
  });

  it("pays the mid-stream split exactly to both wallets", async function () {
    const { vault, reward, owner, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    const depTx = await vault.connect(owner).depositRewards(U(1000), 1000);
    const depTs = await blockTs(depTx);
    await time.increaseTo(depTs + 499);
    await vault.connect(bob).stake(E("1000"));
    await time.increaseTo(depTs + 1000);
    await vault.connect(alice).claim();
    await vault.connect(bob).claim();
    expect(await reward.balanceOf(alice.address)).to.equal(U(750));
    expect(await reward.balanceOf(bob.address)).to.equal(U(250));
  });

  it("rolls the leftover of an active stream into the next deposit, conserving every unit", async function () {
    const { vault, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    const dep1 = await vault.connect(owner).depositRewards(U(1000), 1000);
    const dep1Ts = await blockTs(dep1);

    // At +400 s: 600 USDC still streaming. Deposit 600 more over 600 s:
    // total stream = 600 (leftover) + 600 (new) = 1200 over 600 s.
    await time.increaseTo(dep1Ts + 399);
    const dep2 = await vault.connect(owner).depositRewards(U(600), 600);
    const dep2Ts = await blockTs(dep2);
    expect(dep2Ts).to.equal(dep1Ts + 400);
    expect(await vault.rewardRate()).to.equal(2_000_000n);
    expect(await vault.undistributed()).to.equal(0);

    await time.increaseTo(dep2Ts + 600);
    // 400 s alone at rate 1 USDC/s + 600 s at 2 USDC/s = 400 + 1200.
    expect(await vault.earned(alice.address)).to.equal(U(1600));
    await vault.connect(alice).claim();
    expect(await reward.balanceOf(alice.address)).to.equal(U(1600));
  });

  it("carries the division remainder into the next deposit instead of losing it", async function () {
    const { vault, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    // 1001 raw units over 1000 s: rate 1, remainder 1 carried.
    const dep1 = await vault.connect(owner).depositRewards(1001, 1000);
    const dep1Ts = await blockTs(dep1);
    expect(await vault.rewardRate()).to.equal(1);
    expect(await vault.undistributed()).to.equal(1);
    await time.increaseTo(dep1Ts + 1000);
    expect(await vault.earned(alice.address)).to.equal(1000);

    // Second deposit of 999: 999 + 1 carried = 1000 streams at rate 1.
    const dep2 = await vault.connect(owner).depositRewards(999, 1000);
    const dep2Ts = await blockTs(dep2);
    expect(await vault.rewardRate()).to.equal(1);
    expect(await vault.undistributed()).to.equal(0);
    await time.increaseTo(dep2Ts + 1000);
    await vault.connect(alice).claim();
    // Every raw unit deposited (1001 + 999) reached the staker.
    expect(await reward.balanceOf(alice.address)).to.equal(2000);
  });

  it("pauses the stream clock while the pool is empty — rewards are never burned", async function () {
    const [owner, alice, bob] = await ethers.getSigners();
    const stake = await ethers.deployContract("MockBatchToken", ["Stake Token", "STK"]);
    await stake.waitForDeployment();
    const reward = await ethers.deployContract("MockRewardUSD", ["Mock USD", "mUSD"]);
    await reward.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(), await reward.getAddress(), 100, E("10000"), E("100000"),
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    await stake.mint(alice.address, E("5000"));
    await stake.mint(bob.address, E("5000"));
    await stake.connect(alice).approve(vaultAddr, ethers.MaxUint256);
    await stake.connect(bob).approve(vaultAddr, ethers.MaxUint256);
    await reward.mint(owner.address, U(100_000));
    await reward.connect(owner).approve(vaultAddr, ethers.MaxUint256);

    const stakeTx = await vault.connect(alice).stake(E("1000"));
    const t0 = await blockTs(stakeTx);
    const depTx = await vault.connect(owner).depositRewards(U(1000), 1000);
    expect(await blockTs(depTx)).to.equal(t0 + 1);

    // Alice exits the moment her 100 s lock expires (t0+100): she has
    // accrued for 99 stream-seconds (deposit landed at t0+1).
    await time.increaseTo(t0 + 99);
    await vault.connect(alice).unstake(E("1000"));
    expect(await vault.totalStaked()).to.equal(0);
    expect(await vault.earned(alice.address)).to.equal(U(99));

    // The pool sits empty far past the original stream end.
    await time.increaseTo(t0 + 100 + 5000);
    expect(await vault.earned(alice.address)).to.equal(U(99)); // frozen

    // Bob stakes: the stream resumes with its remaining 901 s intact.
    const bobStake = await vault.connect(bob).stake(E("1000"));
    const bobTs = await blockTs(bobStake);
    const finish = await vault.periodFinish();
    expect(finish).to.equal(BigInt(bobTs) + 901n);
    await time.increaseTo(finish);
    expect(await vault.earned(bob.address)).to.equal(U(901));

    await vault.connect(alice).claim();
    await vault.connect(bob).claim();
    expect(await reward.balanceOf(alice.address)).to.equal(U(99));
    expect(await reward.balanceOf(bob.address)).to.equal(U(901));
    // 99 + 901 = the full 1000 USDC deposited. Nothing burned.
    expect(await reward.balanceOf(vaultAddr)).to.equal(0);
  });

  // ─── Audit regression tests (PB-REV-2026-002) ─────────────────────────

  it("M-01 regression: frequent forced settles cannot burn the stream to dust", async function () {
    const [owner, alice] = await ethers.getSigners();
    const stake = await ethers.deployContract("MockBatchToken", ["Stake Token", "STK"]);
    await stake.waitForDeployment();
    const reward = await ethers.deployContract("MockRewardUSD", ["Mock USD", "mUSD"]);
    await reward.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(), await reward.getAddress(), LOCK, E("2000000"), E("100000000"),
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    await stake.mint(alice.address, E("2000000"));
    await stake.connect(alice).approve(vaultAddr, ethers.MaxUint256);
    await reward.mint(owner.address, U(1_000_000));
    await reward.connect(owner).approve(vaultAddr, ethers.MaxUint256);

    // 1,000,000 tokens staked; 100 USDC streamed over 100,000 s
    // (rate exactly 1000 raw/s). One accumulator increment per 5,000 s
    // of stream is 5 scaled units at this pool size — without the
    // remainder carry, ~a tenth of the stream would floor away across
    // the 20 settles below; with it, distribution is conserved.
    await vault.connect(alice).stake(E("1000000"));
    const dep = await vault.connect(owner).depositRewards(U(100), 100_000);
    const depTs = await blockTs(dep);
    expect(await vault.rewardRate()).to.equal(1000);
    expect(await vault.undistributed()).to.equal(0);

    // Force a global settle every ~5,000 s via dust stakes (each stake
    // settles globally first) — the adversarial timing pattern.
    for (let k = 1; k <= 19; k++) {
      await time.increaseTo(depTs + k * 5000 - 1);
      await vault.connect(alice).stake(1);
    }
    await time.increaseTo(depTs + 100_000);
    const earned = await vault.earned(alice.address);
    // Streamed total is exactly U(100) = 100,000,000 raw. The only
    // permitted residue is the final sub-quantum carry (< totalStaked /
    // SCALE, ~1,000,001 raw here) — never a per-settle burn.
    expect(earned).to.be.lte(U(100));
    expect(earned).to.be.gte(U(100) - 1_000_001n);
    await vault.connect(alice).claim();
    expect(await reward.balanceOf(alice.address)).to.equal(earned);
  });

  it("L-01 regression: the lot head advances past consumed lots", async function () {
    const { vault, alice } = await deployFixture();
    const N = 60;
    let firstTs = 0;
    for (let i = 0; i < N; i++) {
      const tx = await vault.connect(alice).stake(E("1"));
      if (i == 0) firstTs = await blockTs(tx);
    }
    expect(await vault.lotCount(alice.address)).to.equal(N);
    expect(await vault.lotHead(alice.address)).to.equal(0);

    await time.increaseTo(firstTs + LOCK + N + 10);
    await vault.connect(alice).unstake(E("25"));
    expect(await vault.lotHead(alice.address)).to.equal(25);
    expect(await vault.unlockedBalance(alice.address)).to.equal(E("35"));
    await vault.connect(alice).unstake(E("35"));
    expect(await vault.lotHead(alice.address)).to.equal(N);
    expect(await vault.stakedBalance(alice.address)).to.equal(0);
  });

  // ─── Locks and unstaking ──────────────────────────────────────────────

  it("blocks unstake before unlock, then releases lots oldest-first", async function () {
    const { vault, stake, alice } = await deployFixture();
    const s1 = await vault.connect(alice).stake(E("100"));
    const t0 = await blockTs(s1);
    await expect(vault.connect(alice).unstake(E("1")))
      .to.be.revertedWith("PBStakingVaultV2: stake still locked");
    await expect(vault.connect(alice).unstake(0))
      .to.be.revertedWith("PBStakingVaultV2: zero unstake");
    await expect(vault.connect(alice).unstake(E("101")))
      .to.be.revertedWith("PBStakingVaultV2: exceeds stake");

    // Second lot 600 s later — unlocks 600 s after the first.
    await time.increaseTo(t0 + 599);
    await vault.connect(alice).stake(E("100"));

    await time.increaseTo(t0 + LOCK);
    expect(await vault.unlockedBalance(alice.address)).to.equal(E("100"));
    await expect(vault.connect(alice).unstake(E("150")))
      .to.be.revertedWith("PBStakingVaultV2: stake still locked");
    await vault.connect(alice).unstake(E("100"));
    expect(await stake.balanceOf(alice.address)).to.equal(E("4900"));
    expect(await vault.stakedBalance(alice.address)).to.equal(E("100"));

    await time.increaseTo(t0 + 600 + LOCK);
    await vault.connect(alice).unstake(E("100"));
    expect(await stake.balanceOf(alice.address)).to.equal(E("5000"));
    expect(await vault.totalStaked()).to.equal(0);
  });

  it("claim with nothing accrued fails loud", async function () {
    const { vault, alice, carol } = await deployFixture();
    await expect(vault.connect(carol).claim())
      .to.be.revertedWith("PBStakingVaultV2: nothing to claim");
    await vault.connect(alice).stake(E("100"));
    await expect(vault.connect(alice).claim())
      .to.be.revertedWith("PBStakingVaultV2: nothing to claim");
  });

  // ─── Pause and caps ───────────────────────────────────────────────────

  it("pause blocks new stakes but never exits", async function () {
    const { vault, stake, owner, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    const dep = await vault.connect(owner).depositRewards(U(100), 1000);
    const depTs = await blockTs(dep);

    await expect(vault.connect(bob).pauseStakes())
      .to.be.revertedWith("PBStakingVaultV2: not owner");
    await vault.connect(owner).pauseStakes();
    await expect(vault.connect(owner).pauseStakes())
      .to.be.revertedWith("PBStakingVaultV2: already paused");
    await expect(vault.connect(bob).stake(E("10")))
      .to.be.revertedWith("PBStakingVaultV2: stakes paused");

    // Claims and unstakes still work while paused.
    await time.increaseTo(depTs + 1000);
    await mine();
    await vault.connect(alice).claim();
    await vault.connect(alice).unstake(E("100"));
    expect(await stake.balanceOf(alice.address)).to.equal(E("5000"));

    await vault.connect(owner).unpauseStakes();
    await vault.connect(bob).stake(E("10"));
    expect(await vault.stakedBalance(bob.address)).to.equal(E("10"));
  });

  it("lowering caps never traps an existing staker", async function () {
    const { vault, stake, owner, alice } = await deployFixture();
    const s = await vault.connect(alice).stake(E("500"));
    const t0 = await blockTs(s);
    await vault.connect(owner).setCaps(E("400"), E("100000"));
    await expect(vault.connect(alice).stake(E("1")))
      .to.be.revertedWith("PBStakingVaultV2: per-wallet cap exceeded");
    await expect(vault.connect(owner).setCaps(E("10000001"), E("20000000")))
      .to.be.revertedWith("PBStakingVaultV2: per-wallet cap above hard max");
    await expect(vault.connect(owner).setCaps(E("500"), E("400")))
      .to.be.revertedWith("PBStakingVaultV2: total cap below per-wallet cap");
    await expect(vault.connect(owner).setCaps(0, E("1000")))
      .to.be.revertedWith("PBStakingVaultV2: zero per-wallet cap");

    await time.increaseTo(t0 + LOCK);
    await mine();
    await vault.connect(alice).unstake(E("500"));
    expect(await stake.balanceOf(alice.address)).to.equal(E("5000"));
  });

  // ─── Owner cannot touch principal or rewards ─────────────────────────

  it("gives the owner no path to principal or rewards; stray tokens are recoverable", async function () {
    const { vault, vaultAddr, stake, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    await vault.connect(owner).depositRewards(U(100), 1000);

    await expect(vault.connect(owner).recoverERC20(await stake.getAddress(), E("1")))
      .to.be.revertedWith("PBStakingVaultV2: stake token protected");
    await expect(vault.connect(owner).recoverERC20(await reward.getAddress(), U(1)))
      .to.be.revertedWith("PBStakingVaultV2: reward token protected");
    await expect(vault.connect(owner).recoverERC20(ethers.ZeroAddress, 1))
      .to.be.revertedWith("PBStakingVaultV2: zero token");
    await expect(vault.connect(alice).recoverERC20(await stake.getAddress(), E("1")))
      .to.be.revertedWith("PBStakingVaultV2: not owner");

    // A third token sent by mistake IS recoverable, exactly.
    const other = await ethers.deployContract("MockBatchToken", ["Other", "OTH"]);
    await other.waitForDeployment();
    await other.mint(vaultAddr, E("42"));
    await vault.connect(owner).recoverERC20(await other.getAddress(), E("42"));
    expect(await other.balanceOf(owner.address)).to.equal(E("42"));
    expect(await other.balanceOf(vaultAddr)).to.equal(0);
    // Vault holdings of the protected tokens are untouched.
    expect(await stake.balanceOf(vaultAddr)).to.equal(E("1000"));
    expect(await reward.balanceOf(vaultAddr)).to.equal(U(100));
  });

  it("holds the solvency invariant: balances always cover what is owed", async function () {
    const { vault, vaultAddr, stake, reward, owner, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    await vault.connect(owner).depositRewards(U(1000), 1000);
    await vault.connect(bob).stake(E("500"));
    await vault.connect(owner).depositRewards(U(500), 500);

    expect(await stake.balanceOf(vaultAddr)).to.equal(await vault.totalStaked());
    const rewardBal = await reward.balanceOf(vaultAddr);
    expect(rewardBal).to.be.gte(await vault.totalUnclaimed());
    // Total deposited (1500 USDC) is still entirely inside the vault:
    // balance == unclaimed + undistributed + still-streaming remainder,
    // and every part is >= 0, so the balance covers all obligations.
    expect(rewardBal).to.equal(U(1500));
  });

  // ─── Ownership ────────────────────────────────────────────────────────

  it("transfers ownership in two steps and moves the powers with it", async function () {
    const { vault, vaultAddr, reward, owner, alice, bob, carol } = await deployFixture();
    await expect(vault.connect(bob).nominateOwner(bob.address))
      .to.be.revertedWith("PBStakingVaultV2: not owner");
    await expect(vault.connect(owner).nominateOwner(ethers.ZeroAddress))
      .to.be.revertedWith("PBStakingVaultV2: zero nominee");
    await vault.connect(owner).nominateOwner(bob.address);
    await expect(vault.connect(carol).acceptOwnership())
      .to.be.revertedWith("PBStakingVaultV2: not nominee");
    await vault.connect(bob).acceptOwnership();
    expect(await vault.owner()).to.equal(bob.address);
    await expect(vault.connect(owner).pauseStakes())
      .to.be.revertedWith("PBStakingVaultV2: not owner");
    await vault.connect(alice).stake(E("10"));
    // The new owner deposits from his OWN wallet: fund + approve first.
    await reward.mint(bob.address, U(1000));
    await reward.connect(bob).approve(vaultAddr, ethers.MaxUint256);
    await vault.connect(bob).depositRewards(U(10), 100);
    expect(await vault.rewardRate()).to.be.gt(0);
  });

  // ─── Bad-token behavior ───────────────────────────────────────────────

  it("a false-returning reward token blocks the claim without eating the rewards", async function () {
    const { vault, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    const dep = await vault.connect(owner).depositRewards(U(100), 1000);
    const depTs = await blockTs(dep);
    await time.increaseTo(depTs + 1000);
    await mine();
    expect(await vault.earned(alice.address)).to.equal(U(100));

    await reward.setTransferMode(1); // transfers return false
    await expect(vault.connect(alice).claim())
      .to.be.revertedWith("PBStakingVaultV2: transfer failed");
    await reward.setTransferMode(0);
    await vault.connect(alice).claim();
    expect(await reward.balanceOf(alice.address)).to.equal(U(100));
  });

  it("a reverting reward token blocks deposits cleanly", async function () {
    const { vault, reward, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    await reward.setTransferMode(2); // transfers revert
    await expect(vault.connect(owner).depositRewards(U(100), 1000))
      .to.be.revertedWith("PBStakingVaultV2: transferFrom failed");
    expect(await vault.rewardRate()).to.equal(0);
  });

  // ─── Reentrancy ───────────────────────────────────────────────────────

  it("blocks reentry through the payout transfer on unstake", async function () {
    const [owner, alice] = await ethers.getSigners();
    const rstk = await ethers.deployContract("MockReentrantStaker");
    await rstk.waitForDeployment();
    const reward = await ethers.deployContract("MockRewardUSD", ["Mock USD", "mUSD"]);
    await reward.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await rstk.getAddress(), await reward.getAddress(), 100, E("10000"), E("100000"),
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    await rstk.setTarget(vaultAddr);
    await rstk.mint(alice.address, E("5000"));
    await rstk.connect(alice).approve(vaultAddr, ethers.MaxUint256);
    await reward.mint(owner.address, U(100_000));
    await reward.connect(owner).approve(vaultAddr, ethers.MaxUint256);

    await vault.connect(alice).stake(E("1000"));
    await vault.connect(owner).depositRewards(U(100), 1000);
    const now = await time.latest();
    await time.increaseTo(now + 200);
    await mine();

    await rstk.setAttackMode(3); // reenter unstake() during the payout
    await expect(vault.connect(alice).unstake(E("1000"))).to.be.reverted;
    expect(await vault.stakedBalance(alice.address)).to.equal(E("1000"));
    expect(await rstk.balanceOf(vaultAddr)).to.equal(E("1000"));

    await rstk.setAttackMode(0);
    await vault.connect(alice).unstake(E("1000"));
    expect(await rstk.balanceOf(alice.address)).to.equal(E("5000"));
  });

  it("blocks reentry through the payout transfer on claim", async function () {
    const [owner, alice] = await ethers.getSigners();
    const stake = await ethers.deployContract("MockBatchToken", ["Stake Token", "STK"]);
    await stake.waitForDeployment();
    const rstk = await ethers.deployContract("MockReentrantStaker");
    await rstk.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(), await rstk.getAddress(), 100, E("10000"), E("100000"),
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    await rstk.setTarget(vaultAddr);
    await stake.mint(alice.address, E("5000"));
    await stake.connect(alice).approve(vaultAddr, ethers.MaxUint256);
    await rstk.mint(owner.address, E("100000"));
    await rstk.connect(owner).approve(vaultAddr, ethers.MaxUint256);

    await vault.connect(alice).stake(E("1000"));
    const dep = await vault.connect(owner).depositRewards(E("100"), 1000);
    const depTs = await blockTs(dep);
    await time.increaseTo(depTs + 1000);
    await mine();
    expect(await vault.earned(alice.address)).to.equal(E("100"));

    await rstk.setAttackMode(2); // reenter claim() during the payout
    await expect(vault.connect(alice).claim()).to.be.reverted;
    expect(await vault.earned(alice.address)).to.equal(E("100"));

    await rstk.setAttackMode(0);
    await vault.connect(alice).claim();
    expect(await rstk.balanceOf(alice.address)).to.equal(E("100"));
  });
});

// ─── V2 receipt token (stPBLP) ─────────────────────────────────────────
// The receipt is the whole V2 delta: minted 1:1 at stake, burned
// exactly at unstake, non-transferable, vault-only mint/burn, and the
// invariant receipt.totalSupply == vault.totalStaked (and per user
// receipt.balanceOf == vault.stakedBalance) after every operation.
describe("PBStakingVaultV2 receipt token", function () {
  async function deployFixture() {
    const [owner, alice, bob] = await ethers.getSigners();
    const stake = await ethers.deployContract("MockBatchToken", ["Stake Token", "STK"]);
    await stake.waitForDeployment();
    const reward = await ethers.deployContract("MockRewardUSD", ["Mock USD", "mUSD"]);
    await reward.waitForDeployment();
    const vault = await ethers.deployContract("PBStakingVaultV2", [
      await stake.getAddress(),
      await reward.getAddress(),
      LOCK,
      E("10000"),
      E("100000"),
    ]);
    await vault.waitForDeployment();
    const vaultAddr = await vault.getAddress();
    const receipt = await ethers.getContractAt("PBStakingReceipt", await vault.receiptToken());
    for (const u of [alice, bob]) {
      await stake.mint(u.address, E("5000"));
      await stake.connect(u).approve(vaultAddr, ethers.MaxUint256);
    }
    await reward.mint(owner.address, U(1_000_000));
    await reward.connect(owner).approve(vaultAddr, ethers.MaxUint256);
    return { vault, vaultAddr, stake, reward, receipt, owner, alice, bob };
  }

  async function expectInvariant(vault: any, receipt: any, users: any[]) {
    expect(await receipt.totalSupply()).to.equal(await vault.totalStaked());
    for (const u of users) {
      expect(await receipt.balanceOf(u.address)).to.equal(await vault.stakedBalance(u.address));
    }
  }

  it("deploys the receipt in the constructor, wired to the vault", async function () {
    const { vault, vaultAddr, receipt } = await deployFixture();
    const receiptAddr = await vault.receiptToken();
    expect(receiptAddr).to.not.equal(ethers.ZeroAddress);
    expect(await receipt.getAddress()).to.equal(receiptAddr);
    expect(await receipt.name()).to.equal("Staked PoorBoyAI");
    expect(await receipt.symbol()).to.equal("stPBLP");
    expect(await receipt.decimals()).to.equal(18);
    expect(await receipt.vault()).to.equal(vaultAddr);
    expect(await receipt.totalSupply()).to.equal(0);
  });

  it("mints 1:1 at stake time, with the standard Transfer event", async function () {
    const { vault, receipt, alice } = await deployFixture();
    const tx = await vault.connect(alice).stake(E("1000"));
    await expect(tx)
      .to.emit(receipt, "Transfer")
      .withArgs(ethers.ZeroAddress, alice.address, E("1000"));
    expect(await receipt.balanceOf(alice.address)).to.equal(E("1000"));
    await expectInvariant(vault, receipt, [alice]);
  });

  it("tracks multiple stakes at different times, per user", async function () {
    const { vault, receipt, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    await time.increase(100);
    await vault.connect(alice).stake(E("50"));
    await vault.connect(bob).stake(E("25"));
    expect(await receipt.balanceOf(alice.address)).to.equal(E("150"));
    expect(await receipt.balanceOf(bob.address)).to.equal(E("25"));
    await expectInvariant(vault, receipt, [alice, bob]);
  });

  it("is non-transferable: transfer, transferFrom and approvals all revert", async function () {
    const { vault, receipt, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    await expect(receipt.connect(alice).transfer(bob.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: non-transferable");
    await expect(receipt.connect(alice).transferFrom(alice.address, bob.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: non-transferable");
    await expect(receipt.connect(alice).approve(bob.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: non-transferable");
    await expect(receipt.connect(alice).increaseAllowance(bob.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: non-transferable");
    await expect(receipt.connect(alice).decreaseAllowance(bob.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: non-transferable");
    expect(await receipt.allowance(alice.address, bob.address)).to.equal(0);
    await expectInvariant(vault, receipt, [alice, bob]);
  });

  it("mint and burn are vault-only", async function () {
    const { receipt, owner, alice } = await deployFixture();
    await expect(receipt.connect(owner).mint(alice.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: not vault");
    await expect(receipt.connect(alice).mint(alice.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: not vault");
    await expect(receipt.connect(owner).burn(alice.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: not vault");
    await expect(receipt.connect(alice).burn(alice.address, E("1")))
      .to.be.revertedWith("PBStakingReceipt: not vault");
    expect(await receipt.totalSupply()).to.equal(0);
  });

  it("claim pays rewards without touching the receipt", async function () {
    const { vault, receipt, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    await vault.connect(owner).depositRewards(U(100), 1000);
    const depTs = await time.latest();
    await time.increaseTo(depTs + 1000);
    const before = await receipt.balanceOf(alice.address);
    await vault.connect(alice).claim();
    expect(await receipt.balanceOf(alice.address)).to.equal(before);
    await expectInvariant(vault, receipt, [alice]);
  });

  it("partial unstake burns exactly the partial amount; full unstake burns the rest", async function () {
    const { vault, receipt, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    const stakeTs = await time.latest();
    await time.increaseTo(stakeTs + LOCK + 1);
    const tx = await vault.connect(alice).unstake(E("400"));
    await expect(tx)
      .to.emit(receipt, "Transfer")
      .withArgs(alice.address, ethers.ZeroAddress, E("400"));
    expect(await receipt.balanceOf(alice.address)).to.equal(E("600"));
    await expectInvariant(vault, receipt, [alice]);
    await vault.connect(alice).unstake(E("600"));
    expect(await receipt.balanceOf(alice.address)).to.equal(0);
    expect(await receipt.totalSupply()).to.equal(0);
    await expectInvariant(vault, receipt, [alice]);
  });

  it("a locked unstake reverts without burning anything", async function () {
    const { vault, receipt, alice } = await deployFixture();
    await vault.connect(alice).stake(E("1000"));
    await expect(vault.connect(alice).unstake(E("1")))
      .to.be.revertedWith("PBStakingVaultV2: stake still locked");
    expect(await receipt.balanceOf(alice.address)).to.equal(E("1000"));
    await expectInvariant(vault, receipt, [alice]);
  });

  it("one user's unstake never burns another user's receipt", async function () {
    const { vault, receipt, alice, bob } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    await vault.connect(bob).stake(E("100"));
    const stakeTs = await time.latest();
    await time.increaseTo(stakeTs + LOCK + 1);
    await vault.connect(bob).unstake(E("100"));
    expect(await receipt.balanceOf(bob.address)).to.equal(0);
    expect(await receipt.balanceOf(alice.address)).to.equal(E("100"));
    await expectInvariant(vault, receipt, [alice, bob]);
  });

  it("the owner cannot recover the receipt token through recoverERC20", async function () {
    const { vault, receipt, owner, alice } = await deployFixture();
    await vault.connect(alice).stake(E("100"));
    await expect(vault.connect(owner).recoverERC20(await receipt.getAddress(), E("1")))
      .to.be.revertedWith("PBStakingVaultV2: receipt token protected");
    await expectInvariant(vault, receipt, [alice]);
  });
});
