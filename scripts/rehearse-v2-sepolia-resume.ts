/**
 * PBTokenFactoryV2 — Base Sepolia rehearsal RESUME / verification pass.
 *
 * The first rehearsal run (rehearse-v2-sepolia.ts) completed deploy →
 * create → buys → stranger graduation → split/LP/pool verification and
 * the creator claim on-chain, then halted on a MEASUREMENT artifact in
 * its own claim check: it demanded balance-delta + gasUsed×gasPrice ==
 * payout exactly, but Base Sepolia (OP Stack) also charges an L1 data
 * fee outside that product (observed shortfall: 94 wei on a
 * 2,990,500,000,000,040-wei payout). The claim itself had succeeded.
 *
 * This pass re-proves EVERYTHING from chain state (nothing trusted from
 * the first run's memory), recovers the buy/claim tx hashes from the
 * factory's own events, runs the terminal-state checks, then executes
 * the guard-coin section that the first run never reached, and writes
 * the complete evidence file. Same safety discipline: chainId asserted,
 * .env Sepolia keys only, no key material printed.
 */
import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

const V3_FACTORY = "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24";
const NPM = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2";
const WETH = "0x4200000000000000000000000000000000000006";
const DEAD = "0x000000000000000000000000000000000000dEaD";

const FACTORY = "0xFd4923f46CFf68AC74f319eF5A4A22141a5622e6";
const TOKEN = "0xC330AdEEc01a5C050B409337ed8B693349E4A028";
const THRESHOLD = 6_932_673_483_776_117n;
const SEED = 4_200_000_000_000_000n;

const KNOWN_TXS = {
  strangerTopUp: "0x0cf76cd24a5bafbb90448e946c438d8173ef745740edef5fba2ddc3242d13794",
  factoryDeploy: "0xb7ff7680300eacf615725e06d054031e21dd527a7dc74762df1664fccb669725",
  createToken: "0xaf945f86c8de9ec3dc4d754f313bd5f3ee0bf295c48028c443b2937a366bb236",
  graduate: "0x780bb23762b902f384577ecee4cff7b1ab2bb334f406cb88f220ad3cef3be7b3",
};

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
];
const ERC20_ABI = ["function balanceOf(address account) view returns (uint256)"];

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`RESUME ASSERT FAILED: ${msg}`);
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

/** Public Base Sepolia RPC caps eth_getLogs at a 200-block range — chunk it. */
async function scanAll(
  factory: any,
  filter: any,
  fromBlock: number,
  toBlock: number,
): Promise<any[]> {
  const out: any[] = [];
  for (let start = fromBlock; start <= toBlock; start += 200) {
    const end = Math.min(start + 199, toBlock);
    out.push(...(await factory.queryFilter(filter, start, end)));
  }
  return out;
}

async function main() {
  const provider = ethers.provider;
  const network = await provider.getNetwork();
  assert(network.chainId === 84532n, `chainId is ${network.chainId}, not 84532`);

  const [deployer] = await ethers.getSigners();
  const creator = new ethers.Wallet(process.env.LP_OWNER_PRIVATE_KEY!, provider);
  const buyer2 = new ethers.Wallet(process.env.LP_RECIPIENT_PRIVATE_KEY!, provider);
  const stranger = new ethers.Wallet(process.env.LP_GRADUATOR_PRIVATE_KEY!, provider);

  const factory = await ethers.getContractAt("PBTokenFactoryV2", FACTORY, deployer);
  const tokenC = new ethers.Contract(TOKEN, ERC20_ABI, provider);
  const wethC = new ethers.Contract(WETH, ERC20_ABI, provider);

  const evidence: Record<string, unknown> = {
    kind: "pb-token-factory-v2-sepolia-rehearsal",
    network: "base-sepolia",
    chainId: 84532,
    scale: "production terms / 1000",
    terms: {
      graduationThresholdWei: THRESHOLD.toString(),
      poolSeedWei: SEED.toString(),
      virtualEthWei: "1073000000000000",
      productionThresholdWei: "6932673483776117526",
      productionSeedWei: "4200000000000000000",
      productionVirtualWei: "1073000000000000000",
    },
    factory: FACTORY,
    token: TOKEN,
    roles: {
      deployer: deployer.address,
      creator: creator.address,
      buyer1: deployer.address,
      buyer2: buyer2.address,
      graduateCaller: stranger.address,
    },
    firstRunNote:
      "First run completed every on-chain step through the creator claim, then halted on a claim-accounting assert that ignored the OP-Stack L1 data fee (94 wei). This resume pass re-proved all state from chain and finished the remaining checks.",
  };
  const txs: Record<string, string> = { ...KNOWN_TXS };
  evidence.txs = txs;

  // ── Recover the run's own history from factory events ────────────────
  const deployReceipt = await provider.getTransactionReceipt(KNOWN_TXS.factoryDeploy);
  assert(deployReceipt, "factory deploy receipt missing");
  const fromBlock = deployReceipt.blockNumber;
  const head = await provider.getBlockNumber();
  console.log(`[v2-resume] scanning factory events blocks ${fromBlock}..${head}`);

  const trades = await scanAll(factory, factory.filters.Trade(TOKEN), fromBlock, head);
  const buyEvents = trades.filter((e: any) => e.args.isBuy);
  assert(buyEvents.length === 2, `expected 2 buys, found ${buyEvents.length}`);
  txs.buy1 = buyEvents[0].transactionHash;
  txs.buy2 = buyEvents[1].transactionHash;

  const gradEvents = await scanAll(factory, factory.filters.Graduated(TOKEN), fromBlock, head);
  assert(gradEvents.length === 1, `expected 1 Graduated event, found ${gradEvents.length}`);
  const grad: any = gradEvents[0];
  assert(grad.transactionHash === KNOWN_TXS.graduate, "Graduated event tx != known graduate tx");
  const reserve: bigint = grad.args.ethReserve;
  const tokenReserve: bigint = grad.args.tokenAmount;
  const seedUsed: bigint = grad.args.seedUsed;
  const creatorShare: bigint = grad.args.creatorShare;
  const positionId: bigint = grad.args.positionId;
  const pool: string = grad.args.pool;
  console.log(
    `[v2-resume] recovered: reserve=${reserve} seedUsed=${seedUsed} creatorShare=${creatorShare} pool=${pool} positionId=${positionId}`,
  );

  const claimEvents = await scanAll(
    factory,
    factory.filters.GraduationPayoutClaimed(TOKEN),
    fromBlock,
    head,
  );
  assert(claimEvents.length === 1, `expected 1 payout claim, found ${claimEvents.length}`);
  const claimEv: any = claimEvents[0];
  txs.claimGraduationPayout = claimEv.transactionHash;
  assert(claimEv.args.amount === creatorShare, "claim event amount != creatorShare");
  assert(claimEv.args.creator === creator.address, "claim event creator mismatch");
  console.log(`[v2-resume] claim recovered: ${claimEv.args.amount} wei to ${claimEv.args.creator} tx ${claimEv.transactionHash}`);

  // ── Re-verify the full spec from current chain state ─────────────────
  const checks: Record<string, unknown> = {};
  {
    assert((await factory.GRADUATION_THRESHOLD()) === THRESHOLD, "threshold mismatch");
    assert((await factory.POOL_SEED_ETH()) === SEED, "seed mismatch");
    const info = await factory.tokens(TOKEN);
    assert(info.graduated === true, "not graduated");
    assert(info.creator === creator.address, "creator mismatch");
    assert(info.graduatedPool === pool, "pool record mismatch");
    assert(BigInt(info.graduatedPositionId) === positionId, "position record mismatch");
    assert(info.ethReserve === 0n && info.tokenReserve === 0n, "reserves not zeroed");
    checks.factoryState = "graduated; reserves zeroed; pool + position recorded";

    assert(grad.args.seedDesired === SEED, "seedDesired != fixed seed");
    assert(seedUsed >= (SEED * 99n) / 100n && seedUsed <= SEED, "seedUsed outside [99%, 100%] of seed");
    assert(seedUsed + creatorShare === reserve, "split identity broken");
    checks.split = {
      reserveWei: reserve.toString(),
      seedDesiredWei: SEED.toString(),
      seedUsedWei: seedUsed.toString(),
      seedDustWei: (SEED - seedUsed).toString(),
      creatorShareWei: creatorShare.toString(),
      identity: "seedUsed + creatorShare == reserve (exact)",
    };

    const npm = new ethers.Contract(NPM, NPM_ABI, provider);
    const lpOwner = await npm.ownerOf(positionId);
    assert(lpOwner === DEAD, `LP owner ${lpOwner} != burn address`);
    const pos = await npm.positions(positionId);
    assert(pos.liquidity > 0n, "position liquidity zero");
    checks.lpBurn = { ownerOf: lpOwner, liquidity: pos.liquidity.toString(), fee: Number(pos.fee) };

    const v3f = new ethers.Contract(V3_FACTORY, V3_FACTORY_ABI, provider);
    assert((await v3f.getPool(TOKEN, WETH, 10_000)) === pool, "pool != canonical getPool");
    const poolC = new ethers.Contract(pool, POOL_ABI, provider);
    const poolWeth: bigint = await wethC.balanceOf(pool);
    const poolTokens: bigint = await tokenC.balanceOf(pool);
    assert(poolWeth === seedUsed, `pool WETH ${poolWeth} != seedUsed ${seedUsed}`);
    assert(poolTokens > 0n, "pool holds no tokens");
    const slot0 = await poolC.slot0();
    const tokenIsToken0 = TOKEN.toLowerCase() < WETH.toLowerCase();
    const a = tokenIsToken0 ? SEED : tokenReserve;
    const b = tokenIsToken0 ? tokenReserve : SEED;
    const expectedSqrt = isqrt((a << 192n) / b);
    const actualSqrt: bigint = slot0.sqrtPriceX96;
    const diff = actualSqrt > expectedSqrt ? actualSqrt - expectedSqrt : expectedSqrt - actualSqrt;
    assert(diff <= expectedSqrt / 1_000_000n + 2n, "pool sqrtPrice drifted from init ratio");
    checks.pool = {
      address: pool,
      liquidity: (await poolC.liquidity()).toString(),
      wethBalanceWei: poolWeth.toString(),
      tokenBalanceWei: poolTokens.toString(),
      tokenDustLeftInFactoryWei: (tokenReserve - poolTokens).toString(),
      sqrtPriceX96: actualSqrt.toString(),
    };

    assert((await factory.creatorGraduationOwed(TOKEN)) === 0n, "payout still owed after claim");
    checks.creatorClaim = {
      amountWei: creatorShare.toString(),
      to: creator.address,
      tx: claimEv.transactionHash,
      owedAfter: "0",
    };

    let buyReverted = false;
    try {
      await factory.connect(deployer).buy.staticCall(TOKEN, 0, { value: ethers.parseEther("0.001") });
    } catch {
      buyReverted = true;
    }
    assert(buyReverted, "buy after graduation did not revert");
    let secondReverted = false;
    try {
      await factory.connect(stranger).graduate.staticCall(TOKEN);
    } catch {
      secondReverted = true;
    }
    assert(secondReverted, "second graduate() did not revert");
    checks.terminalState = "buys revert; second graduation reverts";
    console.log("[v2-resume] all graduation checks re-verified from chain state");
  }
  evidence.checks = checks;

  // ── Guard coin (the section the first run never reached) ─────────────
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
    assert(bought1 > 0n, "guard accounting empty");
    console.log(`[v2-resume] guard coin ${gToken}: first buy ok (${bought1} tokens vs 10% cap)`);

    let cooldownReverted = false;
    try {
      const bad = await factory.connect(deployer).buy(gToken, 0, { value: small });
      await bad.wait();
    } catch {
      cooldownReverted = true;
    }
    assert(cooldownReverted, "cooldown did not revert");
    console.log("[v2-resume] guard cooldown revert proven");

    console.log("[v2-resume] waiting 50s for the guard cooldown…");
    await sleep(50_000);
    const b3 = await factory.connect(deployer).buy(gToken, 0, { value: small });
    await b3.wait();
    txs.guardBuyAfterCooldown = b3.hash;
    const boughtTotal: bigint = await factory.guardBought(gToken, deployer.address);
    console.log(`[v2-resume] post-cooldown buy ok; cumulative guarded ${boughtTotal}`);

    await sleep(50_000);
    let capReverted = false;
    try {
      const bad = await factory.connect(deployer).buy(gToken, 0, { value: ethers.parseEther("0.0002") });
      await bad.wait();
    } catch {
      capReverted = true;
    }
    assert(capReverted, "wallet cap did not revert");
    console.log("[v2-resume] guard wallet-cap revert proven");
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
  console.log(`[v2-resume] COMPLETE — evidence written to ${outPath}`);
}

main().catch((e) => {
  console.error("[v2-resume] FAILED:", e);
  process.exit(1);
});
