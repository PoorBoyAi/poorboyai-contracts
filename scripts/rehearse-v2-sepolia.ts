/**
 * PBTokenFactoryV2 — Base Sepolia rehearsal (FACTORY-V2-BUILD-PLAN-2026-11-16).
 *
 * Deploys the v2 factory at 1:1000 scale (the house variant pattern),
 * creates a coin, drives it to graduation with two buyers, lets a
 * ROLE-LESS third key call the permissionless graduate(), and verifies
 * the whole spec on-chain: fixed 4.2-equivalent pool seed, remainder to
 * the creator (pull-based, then claimed), LP position NFT burned to
 * 0x…dEaD, pool live on the real Base Sepolia Uniswap V3. A second coin
 * proves the anti-swarm guards live (cooldown + wallet-cap reverts).
 *
 * SAFETY: asserts chainId 84532 before any transaction and refuses to
 * run anywhere else. Keys come from contracts/.env only (the Sepolia
 * role keys); .env.launch (cold-wallet mnemonic) is never loaded.
 * No key material is ever printed — addresses and balances only.
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// Base Sepolia Uniswap V3 (house rehearsal profile, graduation-production-config.ts)
const V3_FACTORY = "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24";
const NPM = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2";
const WETH = "0x4200000000000000000000000000000000000006";
const DEAD = "0x000000000000000000000000000000000000dEaD";

// Rehearsal scale = production terms ÷ 1000 (production: threshold
// 6.932673483776117526 ETH, seed 4.2 ETH, virtual 1.073 ETH).
const THRESHOLD = 6_932_673_483_776_117n;
const SEED = 4_200_000_000_000_000n;
const VIRTUAL = 1_073_000_000_000_000n;

const NPM_ABI = [
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function positions(uint256 tokenId) view returns (uint96 nonce, address operator, address token0, address token1, uint24 fee, int24 tickLower, int24 tickUpper, uint128 liquidity, uint256 feeGrowthInside0LastX128, uint256 feeGrowthInside1LastX128, uint128 tokensOwed0, uint128 tokensOwed1)",
];
const V3_FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
];
const POOL_ABI = [
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)",
  "function token0() view returns (address)",
  "function token1() view returns (address)",
];
const ERC20_ABI = [
  "function balanceOf(address account) view returns (uint256)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`REHEARSAL ASSERT FAILED: ${msg}`);
}

function isqrt(n: bigint): bigint {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  let y = (x + n / x) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const provider = ethers.provider;
  const network = await provider.getNetwork();
  assert(network.chainId === 84532n, `chainId is ${network.chainId}, not Base Sepolia 84532`);
  console.log(`[v2-rehearsal] network base-sepolia chainId=${network.chainId}`);

  // ── Roles (addresses only; keys stay in-process) ──────────────────────
  const [deployer] = await ethers.getSigners();
  const creator = new ethers.Wallet(process.env.LP_OWNER_PRIVATE_KEY!, provider);
  const buyer2 = new ethers.Wallet(process.env.LP_RECIPIENT_PRIVATE_KEY!, provider);
  const stranger = new ethers.Wallet(process.env.LP_GRADUATOR_PRIVATE_KEY!, provider);
  const roles = { deployer, creator, buyer2, stranger };
  for (const [name, w] of Object.entries(roles)) {
    const bal = await provider.getBalance(w.address);
    console.log(`[v2-rehearsal] ${name} ${w.address} balance ${ethers.formatEther(bal)} ETH`);
  }
  assert(
    deployer.address === "0xAD7A299803a78c02360D04ca15F184d47CC390F1",
    "deployer is not the known Sepolia deployer",
  );
  assert((await provider.getBalance(deployer.address)) > ethers.parseEther("0.012"), "deployer underfunded");
  assert((await provider.getBalance(buyer2.address)) > ethers.parseEther("0.005"), "buyer2 underfunded");
  assert((await provider.getBalance(creator.address)) > ethers.parseEther("0.0005"), "creator underfunded for gas");

  // Top up the stranger (graduate caller) if it cannot cover gas.
  let topUpTx: string | null = null;
  if ((await provider.getBalance(stranger.address)) < ethers.parseEther("0.001")) {
    const tx = await deployer.sendTransaction({
      to: stranger.address,
      value: ethers.parseEther("0.0015"),
    });
    await tx.wait();
    topUpTx = tx.hash;
    console.log(`[v2-rehearsal] stranger topped up: ${tx.hash}`);
  }

  const evidence: Record<string, unknown> = {
    kind: "pb-token-factory-v2-sepolia-rehearsal",
    network: "base-sepolia",
    chainId: 84532,
    scale: "production terms / 1000",
    terms: {
      graduationThresholdWei: THRESHOLD.toString(),
      poolSeedWei: SEED.toString(),
      virtualEthWei: VIRTUAL.toString(),
    },
    roles: {
      deployer: deployer.address,
      creator: creator.address,
      buyer1: deployer.address,
      buyer2: buyer2.address,
      graduateCaller: stranger.address,
      strangerTopUpTx: topUpTx,
    },
    txs: {} as Record<string, string>,
  };
  const txs = evidence.txs as Record<string, string>;

  // ── 1. Deploy the v2 factory ──────────────────────────────────────────
  const factory = await ethers.deployContract(
    "PBTokenFactoryV2",
    [WETH, NPM, THRESHOLD, SEED, VIRTUAL],
    deployer,
  );
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  txs.factoryDeploy = factory.deploymentTransaction()!.hash;
  evidence.factory = factoryAddress;
  console.log(`[v2-rehearsal] factory deployed ${factoryAddress} tx ${txs.factoryDeploy}`);
  assert((await factory.GRADUATION_THRESHOLD()) === THRESHOLD, "on-chain threshold mismatch");
  assert((await factory.POOL_SEED_ETH()) === SEED, "on-chain seed mismatch");
  assert((await factory.VIRTUAL_ETH()) === VIRTUAL, "on-chain virtual mismatch");
  assert((await factory.POSITION_MANAGER()) === NPM, "on-chain NPM mismatch");
  assert((await factory.WETH()) === WETH, "on-chain WETH mismatch");

  // ── 2. Create the rehearsal coin (creator = LP_OWNER key) ────────────
  {
    const tx = await factory
      .connect(creator)
      .createToken("V2 Rehearsal Coin", "V2R", "factory v2 sepolia rehearsal", "", "", "", "");
    const receipt = await tx.wait();
    txs.createToken = tx.hash;
    const created = receipt!.logs
      .map((log) => {
        try {
          return factory.interface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "TokenCreated");
    assert(created, "TokenCreated not found");
    evidence.token = created.args.tokenAddress;
    console.log(`[v2-rehearsal] token created ${evidence.token} tx ${tx.hash}`);
  }
  const token = evidence.token as string;
  const tokenC = new ethers.Contract(token, ERC20_ABI, provider);

  // ── 3. Drive the curve to graduation (two buyers) ────────────────────
  {
    const buy1 = await factory.connect(deployer).buy(token, 0, { value: ethers.parseEther("0.0042") });
    await buy1.wait();
    txs.buy1 = buy1.hash;
    const buy2 = await factory.connect(buyer2).buy(token, 0, { value: ethers.parseEther("0.0031") });
    await buy2.wait();
    txs.buy2 = buy2.hash;
    const info = await factory.tokens(token);
    console.log(
      `[v2-rehearsal] buys done: reserve=${info.ethReserve} tokenReserve=${info.tokenReserve} ready=${info.graduationReady}`,
    );
    assert(info.graduationReady === true, "token not graduation-ready after buys");
    evidence.reserveAtReadyWei = info.ethReserve.toString();
    evidence.tokenReserveAtReadyWei = info.tokenReserve.toString();
  }
  const reserve = BigInt(evidence.reserveAtReadyWei as string);
  const tokenReserve = BigInt(evidence.tokenReserveAtReadyWei as string);

  // ── 4. Permissionless graduation by the role-less stranger ───────────
  let gradArgs: any;
  {
    const tx = await factory.connect(stranger).graduate(token);
    const receipt = await tx.wait();
    txs.graduate = tx.hash;
    const grad = receipt!.logs
      .map((log) => {
        try {
          return factory.interface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "Graduated");
    assert(grad, "Graduated event not found");
    gradArgs = grad.args;
    console.log(
      `[v2-rehearsal] graduated by stranger ${stranger.address} tx ${tx.hash}\n` +
        `  pool=${gradArgs.pool} positionId=${gradArgs.positionId} reserve=${gradArgs.ethReserve}\n` +
        `  seedDesired=${gradArgs.seedDesired} seedUsed=${gradArgs.seedUsed} creatorShare=${gradArgs.creatorShare}`,
    );
  }
  const seedUsed: bigint = gradArgs.seedUsed;
  const creatorShare: bigint = gradArgs.creatorShare;
  const positionId: bigint = gradArgs.positionId;
  const pool: string = gradArgs.pool;

  // ── 5. On-chain verification of the whole spec ───────────────────────
  const checks: Record<string, unknown> = {};
  {
    const info = await factory.tokens(token);
    assert(info.graduated === true, "factory does not show graduated");
    assert(info.graduatedPool === pool, "factory pool record mismatch");
    assert(BigInt(info.graduatedPositionId) === positionId, "factory position record mismatch");
    checks.factoryState = "graduated, pool + position recorded";

    // Split accounting: pool seed side + creator share == reserve, exactly.
    assert(gradArgs.seedDesired === SEED, "seedDesired != fixed seed");
    assert(seedUsed >= (SEED * 99n) / 100n, `seedUsed ${seedUsed} below 99% of seed ${SEED}`);
    assert(seedUsed <= SEED, "seedUsed exceeds the fixed seed");
    assert(seedUsed + creatorShare === reserve, "seedUsed + creatorShare != reserve");
    assert(creatorShare === reserve - seedUsed, "creator share accounting mismatch");
    checks.split = {
      reserveWei: reserve.toString(),
      seedDesiredWei: SEED.toString(),
      seedUsedWei: seedUsed.toString(),
      creatorShareWei: creatorShare.toString(),
      identity: "seedUsed + creatorShare == reserve (exact)",
    };
    console.log(`[v2-rehearsal] split verified: seedUsed=${seedUsed} creatorShare=${creatorShare} reserve=${reserve}`);

    // LP permanence: the position NFT belongs to the burn address.
    const npm = new ethers.Contract(NPM, NPM_ABI, provider);
    const lpOwner = await npm.ownerOf(positionId);
    assert(lpOwner === DEAD, `LP owner is ${lpOwner}, not the burn address`);
    const pos = await npm.positions(positionId);
    assert(pos.liquidity > 0n, "position has no liquidity");
    checks.lpBurn = { ownerOf: lpOwner, liquidity: pos.liquidity.toString(), fee: Number(pos.fee) };
    console.log(`[v2-rehearsal] LP burned: ownerOf(${positionId}) = ${lpOwner}, liquidity=${pos.liquidity}`);

    // Pool is the canonical V3 pool and holds the seeded assets.
    const v3f = new ethers.Contract(V3_FACTORY, V3_FACTORY_ABI, provider);
    const canonical = await v3f.getPool(token, WETH, 10_000);
    assert(canonical === pool, `pool ${pool} != canonical getPool ${canonical}`);
    const poolC = new ethers.Contract(pool, POOL_ABI, provider);
    const poolLiq: bigint = await poolC.liquidity();
    assert(poolLiq > 0n, "pool liquidity is zero");
    const wethC = new ethers.Contract(WETH, ERC20_ABI, provider);
    const poolWeth: bigint = await wethC.balanceOf(pool);
    const poolTokens: bigint = await tokenC.balanceOf(pool);
    assert(poolWeth === seedUsed, `pool WETH ${poolWeth} != seedUsed ${seedUsed}`);
    assert(poolTokens > 0n, "pool holds no tokens");
    // Pool price == the price the factory initialized (no trades since).
    const slot0 = await poolC.slot0();
    const tokenIsToken0 = token.toLowerCase() < WETH.toLowerCase();
    const a = tokenIsToken0 ? SEED : tokenReserve;
    const b = tokenIsToken0 ? tokenReserve : SEED;
    const expectedSqrt = isqrt((a << 192n) / b);
    const actualSqrt: bigint = slot0.sqrtPriceX96;
    const diff = actualSqrt > expectedSqrt ? actualSqrt - expectedSqrt : expectedSqrt - actualSqrt;
    assert(diff <= expectedSqrt / 1_000_000n + 2n, `pool sqrtPrice drifted: expected ~${expectedSqrt}, got ${actualSqrt}`);
    checks.pool = {
      address: pool,
      liquidity: poolLiq.toString(),
      wethBalanceWei: poolWeth.toString(),
      tokenBalanceWei: poolTokens.toString(),
      sqrtPriceX96: actualSqrt.toString(),
    };
    console.log(`[v2-rehearsal] pool verified ${pool}: WETH=${poolWeth} tokens=${poolTokens} liq=${poolLiq}`);

    // Creator payout: accrued exactly, then claimed in full.
    const owed: bigint = await factory.creatorGraduationOwed(token);
    assert(owed === creatorShare, `owed ${owed} != creatorShare ${creatorShare}`);
    const before = await provider.getBalance(creator.address);
    const claimTx = await factory.connect(creator).claimGraduationPayout(token);
    const claimReceipt = await claimTx.wait();
    txs.claimGraduationPayout = claimTx.hash;
    // Exact proof = the payout event amount. The balance delta is only
    // corroboration: Base Sepolia (OP Stack) also charges an L1 data fee
    // that gasUsed × gasPrice does not capture (observed: 94 wei).
    const claimEvent = claimReceipt!.logs
      .map((log) => {
        try {
          return factory.interface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "GraduationPayoutClaimed");
    assert(claimEvent, "GraduationPayoutClaimed event not found");
    assert(claimEvent.args.amount === owed, `claim event ${claimEvent.args.amount} != owed ${owed}`);
    const gasCost = claimReceipt!.gasUsed * claimReceipt!.gasPrice;
    const after = await provider.getBalance(creator.address);
    const deltaPlusGas = after - before + gasCost;
    assert(
      deltaPlusGas <= owed && deltaPlusGas >= owed - 100_000n,
      `claim delta ${deltaPlusGas} not within L1-fee tolerance of owed ${owed}`,
    );
    assert((await factory.creatorGraduationOwed(token)) === 0n, "owed not zero after claim");
    checks.creatorClaim = { owedWei: owed.toString(), claimedExactly: true, tx: claimTx.hash };
    console.log(`[v2-rehearsal] creator claimed exactly ${owed} wei (tx ${claimTx.hash})`);

    // Terminal state: trading halted, second graduation impossible.
    let buyReverted = false;
    try {
      await factory.connect(deployer).buy.staticCall(token, 0, { value: ethers.parseEther("0.001") });
    } catch {
      buyReverted = true;
    }
    assert(buyReverted, "buy after graduation did not revert");
    let secondReverted = false;
    try {
      await factory.connect(stranger).graduate.staticCall(token);
    } catch {
      secondReverted = true;
    }
    assert(secondReverted, "second graduate() did not revert");
    checks.terminalState = "buys revert, second graduation reverts";
  }
  evidence.checks = checks;

  // ── 6. Anti-swarm guards, live on a second coin ──────────────────────
  {
    const tx = await factory
      .connect(creator)
      .createTokenWithGuards("V2 Guard Probe", "V2G", "guard rehearsal", "", "", "", "", 1000, 45, 0);
    const receipt = await tx.wait();
    txs.createGuardedToken = tx.hash;
    const created = receipt!.logs
      .map((log) => {
        try {
          return factory.interface.parseLog({ topics: [...log.topics], data: log.data });
        } catch {
          return null;
        }
      })
      .find((e) => e?.name === "TokenCreated");
    assert(created, "guarded TokenCreated not found");
    const gToken = created.args.tokenAddress as string;
    evidence.guardedToken = gToken;

    const small = ethers.parseEther("0.00005");
    const b1 = await factory.connect(deployer).buy(gToken, 0, { value: small });
    await b1.wait();
    txs.guardBuy1 = b1.hash;
    const bought1: bigint = await factory.guardBought(gToken, deployer.address);
    assert(bought1 > 0n, "guard accounting empty after first buy");
    console.log(`[v2-rehearsal] guard coin ${gToken}: first buy ok (${bought1} tokens, cap 10%)`);

    let cooldownReverted = false;
    try {
      const bad = await factory.connect(deployer).buy(gToken, 0, { value: small });
      await bad.wait();
    } catch {
      cooldownReverted = true;
    }
    assert(cooldownReverted, "immediate second buy did not revert (cooldown)");
    console.log("[v2-rehearsal] guard cooldown revert proven");

    console.log("[v2-rehearsal] waiting 50s for the guard cooldown…");
    await sleep(50_000);
    const b3 = await factory.connect(deployer).buy(gToken, 0, { value: small });
    await b3.wait();
    txs.guardBuyAfterCooldown = b3.hash;
    const boughtTotal: bigint = await factory.guardBought(gToken, deployer.address);
    console.log(`[v2-rehearsal] post-cooldown buy ok; cumulative guarded ${boughtTotal}`);

    await sleep(50_000);
    let capReverted = false;
    try {
      const bad = await factory.connect(deployer).buy(gToken, 0, { value: ethers.parseEther("0.0002") });
      await bad.wait();
    } catch {
      capReverted = true;
    }
    assert(capReverted, "cap-crossing buy did not revert (wallet cap)");
    console.log("[v2-rehearsal] guard wallet-cap revert proven");
    evidence.guards = {
      token: gToken,
      maxWalletBps: 1000,
      cooldownSeconds: 45,
      firstBuyTokensWei: bought1.toString(),
      cumulativeGuardedTokensWei: boughtTotal.toString(),
      cooldownRevert: true,
      capRevert: true,
    };
  }

  evidence.completedAt = new Date().toISOString();
  const outPath = path.join(__dirname, "..", "deployments", "base-sepolia-v2-rehearsal.json");
  fs.writeFileSync(outPath, JSON.stringify(evidence, null, 2));
  console.log(`[v2-rehearsal] COMPLETE — evidence written to ${outPath}`);
}

main().catch((e) => {
  console.error("[v2-rehearsal] FAILED:", e);
  process.exit(1);
});
