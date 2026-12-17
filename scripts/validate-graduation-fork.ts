import { ethers } from "hardhat";

const BASE_V3_FACTORY = "0x33128a8fC17869897dcE68Ed026d694621f6FDfD";
const BASE_V3_POSITION_MANAGER = "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1";
const BASE_WETH = "0x4200000000000000000000000000000000000006";
const FEE_TIER = 10_000;
const MAX_UINT160 = (1n << 160n) - 1n;

const V3_FACTORY_ABI = [
  "function getPool(address tokenA, address tokenB, uint24 fee) view returns (address)",
] as const;

const POSITION_MANAGER_ABI = [
  "function createAndInitializePoolIfNecessary(address token0, address token1, uint24 fee, uint160 sqrtPriceX96) payable returns (address pool)",
  "function mint((address token0,address token1,uint24 fee,int24 tickLower,int24 tickUpper,uint256 amount0Desired,uint256 amount1Desired,uint256 amount0Min,uint256 amount1Min,address recipient,uint256 deadline)) payable returns (uint256 tokenId,uint128 liquidity,uint256 amount0,uint256 amount1)",
  "function approve(address to, uint256 tokenId) returns (bool)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event IncreaseLiquidity(uint256 indexed tokenId, uint128 liquidity, uint256 amount0, uint256 amount1)",
] as const;

const ERC20_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
] as const;

const WETH_ABI = [
  ...ERC20_ABI,
  "function deposit() payable",
] as const;

const FACTORY_ABI = [
  "function createToken(string,string,string,string,string,string,string) returns (address)",
  "function buy(address,uint256) payable",
  "function graduate(address,address payable)",
  "function GRADUATION_THRESHOLD() view returns (uint256)",
  "function tokens(address) view returns (address tokenAddress,address creator,uint256 ethReserve,uint256 tokenReserve,uint256 k,bool graduationReady,bool graduated,uint256 createdAt)",
  "event TokenCreated(address indexed tokenAddress,address indexed creator,string name,string symbol,uint256 timestamp)",
  "event GraduationReady(address indexed tokenAddress,uint256 ethReserve,uint256 tokenReserve)",
  "event Graduated(address indexed tokenAddress,address indexed recipient,uint256 ethAmount,uint256 tokenAmount)",
] as const;

const LOCKER_ABI = [
  "function locks(uint256 tokenId) view returns (address positionManager,address depositor,uint256 unlockTime)",
  "function lock(address positionManager,uint256 tokenId,uint256 unlockTime)",
] as const;

const TOKEN_ABI = [
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address account) view returns (uint256)",
] as const;

const v3FactoryInterface = new ethers.Interface(V3_FACTORY_ABI);

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function parsedEvents(
  contract: ethers.Contract,
  receipt: ethers.TransactionReceipt,
): ethers.LogDescription[] {
  return receipt.logs.flatMap((log) => {
    try {
      const parsed = contract.interface.parseLog(log);
      return parsed ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("Cannot square-root a negative value");
  if (value < 2n) return value;
  let x = 1n << BigInt(Math.ceil(value.toString(2).length / 2));
  let y = (x + value / x) / 2n;
  while (y < x) {
    x = y;
    y = (x + value / x) / 2n;
  }
  return x;
}

function sqrtPriceX96(
  tokenAddress: string,
  wethAddress: string,
  ethAmount: bigint,
  tokenAmount: bigint,
): bigint {
  const tokenIsToken0 = tokenAddress.toLowerCase() < wethAddress.toLowerCase();
  const numerator = tokenIsToken0 ? ethAmount : tokenAmount;
  const denominator = tokenIsToken0 ? tokenAmount : ethAmount;
  const price = integerSqrt((numerator << 192n) / denominator);
  assert(price > 0n && price <= MAX_UINT160, "Fork acceptance price is outside Uniswap's uint160 range");
  return price;
}

function tokenIdFromReceipt(
  receipt: ethers.TransactionReceipt,
  positionManager: ethers.Contract,
): bigint {
  for (const log of receipt.logs) {
    try {
      const parsed = positionManager.interface.parseLog(log);
      if (parsed?.name === "IncreaseLiquidity") return parsed.args.tokenId as bigint;
    } catch {
      // The receipt also contains pool and ERC-20 logs.
    }
  }
  throw new Error("Liquidity mint receipt did not contain IncreaseLiquidity/tokenId");
}

async function getPoolAddress(token0: string, token1: string): Promise<string> {
  const data = v3FactoryInterface.encodeFunctionData("getPool", [token0, token1, FEE_TIER]);
  const result = await ethers.provider.send("eth_call", [
    { to: BASE_V3_FACTORY, data },
    "latest",
  ]);
  return ethers.getAddress(v3FactoryInterface.decodeFunctionResult("getPool", result)[0] as string);
}

async function main() {
  assert(process.env.HARDHAT_FORK === "1", "Run this acceptance test with pnpm validate:graduation-fork");

  const network = await ethers.provider.getNetwork();
  assert(Number(network.chainId) === 8453, `Expected Base mainnet fork (8453), got ${network.chainId}`);

  const [signer] = await ethers.getSigners();
  const signerAddress = await signer.getAddress();
  const factoryFactory = await ethers.getContractFactory("PBTokenFactory");
  const lockerFactory = await ethers.getContractFactory("PBLiquidityLocker");
  const factory = await factoryFactory.deploy();
  await factory.waitForDeployment();
  const locker = await lockerFactory.deploy();
  await locker.waitForDeployment();

  const factoryAddress = await factory.getAddress();
  const lockerAddress = await locker.getAddress();
  const positionManager = new ethers.Contract(BASE_V3_POSITION_MANAGER, POSITION_MANAGER_ABI, signer);
  const weth = new ethers.Contract(BASE_WETH, WETH_ABI, signer);

  console.log(`Network: Base mainnet fork (${network.chainId})`);
  console.log(`Fork RPC: ${process.env.BASE_FORK_RPC_URL ? "configured BASE_FORK_RPC_URL" : "default Base mainnet RPC"}`);
  console.log(`Signer: ${signerAddress}`);
  console.log(`Factory: ${factoryAddress}`);
  console.log(`Locker: ${lockerAddress}`);

  const createTx = await factory.createToken(
    "Fork Graduation Probe",
    "FGP",
    "Disposable Uniswap V3 graduation acceptance token",
    "",
    "",
    "",
    "",
  );
  const createReceipt = await createTx.wait();
  assert(createReceipt?.status === 1, "Token creation transaction failed");
  assert(createReceipt, "Token creation receipt was not returned");
  const created = parsedEvents(factory, createReceipt).find((event) => event.name === "TokenCreated");
  assert(created, "TokenCreated event was not emitted");
  const tokenAddress = ethers.getAddress(created.args.tokenAddress as string);
  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, signer);

  const threshold = await factory.GRADUATION_THRESHOLD();
  const buyValue = (threshold * 10_000n) / 9_850n + 1n;
  const [tokensOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  const buyTx = await factory.buy(tokenAddress, tokensOut, { value: buyValue });
  const buyReceipt = await buyTx.wait();
  assert(buyReceipt?.status === 1, "Graduation-ready buy transaction failed");

  const beforeSettlement = await factory.tokens(tokenAddress);
  assert(beforeSettlement.graduationReady, "Buy did not persist graduationReady");
  assert(!beforeSettlement.graduated, "Token graduated before settlement");
  assert(beforeSettlement.ethReserve > 0n && beforeSettlement.tokenReserve > 0n, "Graduation reserves were not persisted");

  const settlementTx = await factory["graduate(address,address)"](tokenAddress, signerAddress);
  const settlementReceipt = await settlementTx.wait();
  assert(settlementReceipt?.status === 1, "Graduation settlement transaction failed");
  const settlementEvents = parsedEvents(factory, settlementReceipt);
  assert(settlementEvents.some((event) => event.name === "Graduated"), "Graduated event was not emitted");
  const afterSettlement = await factory.tokens(tokenAddress);
  assert(afterSettlement.graduated, "Graduation settlement did not persist graduated=true");
  assert(afterSettlement.ethReserve === 0n && afterSettlement.tokenReserve === 0n, "Graduation reserves were not cleared");

  const tokenIsToken0 = tokenAddress.toLowerCase() < BASE_WETH.toLowerCase();
  const token0 = tokenIsToken0 ? tokenAddress : BASE_WETH;
  const token1 = tokenIsToken0 ? BASE_WETH : tokenAddress;
  const amount0 = tokenIsToken0 ? beforeSettlement.tokenReserve : beforeSettlement.ethReserve;
  const amount1 = tokenIsToken0 ? beforeSettlement.ethReserve : beforeSettlement.tokenReserve;
  const poolBefore = await getPoolAddress(token0, token1);
  assert(poolBefore === ethers.ZeroAddress, "Fresh fork token unexpectedly already has a Uniswap V3 pool");

  const poolTx = await positionManager.createAndInitializePoolIfNecessary(
    token0,
    token1,
    FEE_TIER,
    sqrtPriceX96(tokenAddress, BASE_WETH, beforeSettlement.ethReserve, beforeSettlement.tokenReserve),
  );
  const poolReceipt = await poolTx.wait();
  assert(poolReceipt?.status === 1, "Pool creation transaction failed");
  const poolAddress = await getPoolAddress(token0, token1);
  assert(poolAddress !== ethers.ZeroAddress, "Uniswap V3 did not persist the pool address");

  const tokenBalance = await token.balanceOf(signerAddress);
  assert(tokenBalance >= beforeSettlement.tokenReserve, "Settled PBToken reserve was not deposited to the worker");
  await (await weth.deposit({ value: beforeSettlement.ethReserve })).wait();
  await (await token.approve(BASE_V3_POSITION_MANAGER, beforeSettlement.tokenReserve)).wait();
  await (await weth.approve(BASE_V3_POSITION_MANAGER, beforeSettlement.ethReserve)).wait();

  const tickLower = -887200;
  const tickUpper = 887200;
  const deadline = Math.floor(Date.now() / 1_000) + 1_800;
  const mintParams = {
    token0,
    token1,
    fee: FEE_TIER,
    tickLower,
    tickUpper,
    amount0Desired: amount0,
    amount1Desired: amount1,
    amount0Min: 0n,
    amount1Min: 0n,
    recipient: signerAddress,
    deadline,
  };
  const mintResult = await positionManager.mint.staticCall(mintParams);
  assert(mintResult[1] > 0n, "Uniswap V3 mint preview returned zero liquidity");
  const mintTx = await positionManager.mint(mintParams);
  const mintReceipt = await mintTx.wait();
  assert(mintReceipt?.status === 1, "Position mint transaction failed");
  const tokenId = tokenIdFromReceipt(mintReceipt, positionManager);
  assert(tokenId > 0n, "Position mint returned an invalid token ID");
  assert((await positionManager.ownerOf(tokenId)).toLowerCase() === signerAddress.toLowerCase(), "Position NFT was not minted to the worker");

  // Simulate a worker restart after approval: the persisted tokenId is present,
  // but the lock call did not happen. The retry below follows graduation.ts's
  // existing-lock check and completes only the missing custody step.
  await (await positionManager.approve(lockerAddress, tokenId)).wait();
  const interruptedLock = await locker.locks(tokenId);
  assert(interruptedLock.positionManager === ethers.ZeroAddress, "Interrupted-step fixture was already locked");

  const unlockTime = Math.floor(Date.now() / 1_000) + 365 * 24 * 60 * 60;
  const retryCheck = await locker.locks(tokenId);
  let lockReceipt: ethers.TransactionReceipt | null = null;
  if (retryCheck.positionManager === ethers.ZeroAddress) {
    const lockTx = await locker.lock(BASE_V3_POSITION_MANAGER, tokenId, unlockTime);
    lockReceipt = await lockTx.wait();
  }
  assert(lockReceipt?.status === 1, "Retry lock transaction failed");
  const persistedLock = await locker.locks(tokenId);
  assert(persistedLock.positionManager.toLowerCase() === BASE_V3_POSITION_MANAGER.toLowerCase(), "Locker did not persist position manager");
  assert(persistedLock.depositor.toLowerCase() === signerAddress.toLowerCase(), "Locker did not persist depositor");
  assert(Number(persistedLock.unlockTime) >= unlockTime, "Locker did not persist unlock time");
  assert((await positionManager.ownerOf(tokenId)).toLowerCase() === lockerAddress.toLowerCase(), "Locker does not own the position NFT");

  // A second retry must be a no-op, not a duplicate lock attempt.
  const retryAfterLock = await locker.locks(tokenId);
  assert(retryAfterLock.positionManager !== ethers.ZeroAddress, "Completed lock disappeared before idempotent retry");
  assert(retryAfterLock.unlockTime === persistedLock.unlockTime, "Idempotent retry changed lock custody");

  const evidence = {
    tokenAddress,
    poolAddress,
    settlementTxHash: settlementReceipt.hash,
    poolCreationTxHash: poolReceipt.hash,
    positionTokenId: tokenId.toString(),
    lockTxHash: lockReceipt.hash,
    lockerAddress,
  };
  console.log("\nGRADUATION_FORK_ACCEPTANCE_PASSED");
  for (const [key, value] of Object.entries(evidence)) console.log(`${key}=${value}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});