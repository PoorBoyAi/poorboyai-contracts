import { ethers } from "hardhat";

const FACTORY_ABI = [
  "function createToken(string,string,string,string,string,string,string) returns (address)",
  "function buy(address,uint256) payable",
  "function sell(address,uint256,uint256)",
  "function getBuyQuote(address,uint256) view returns (uint256,uint256)",
  "function getSellQuote(address,uint256) view returns (uint256,uint256)",
  "function tokens(address) view returns (address,address,uint256,uint256,uint256,bool,uint256)",
  "function allTokens(uint256) view returns (address)",
  "function platformFeesAccrued() view returns (uint256)",
  "function totalTokens() view returns (uint256)",
  "event TokenCreated(address indexed,address indexed,string,string,uint256)",
  "event Trade(address indexed,address indexed,bool,uint256,uint256,uint256,uint256)",
];

const TOKEN_ABI = [
  "function balanceOf(address) view returns (uint256)",
];

function parsedEvents(
  factory: ethers.Contract,
  receipt: ethers.TransactionReceipt,
): ethers.LogDescription[] {
  return receipt.logs.flatMap((log) => {
    try {
      const parsed = factory.interface.parseLog(log);
      return parsed ? [parsed] : [];
    } catch {
      return [];
    }
  });
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function expectRevert(action: () => Promise<unknown>, label: string) {
  try {
    await action();
  } catch {
    console.log(`  ✓ ${label}`);
    return;
  }
  throw new Error(`${label} did not revert`);
}

async function waitForPersistedToken(
  factory: ethers.Contract,
  tokenAddress: string,
  minimumTotal: bigint,
) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const [info, total] = await Promise.all([
      factory.tokens(tokenAddress),
      factory.totalTokens(),
    ]);
    if (info[0].toLowerCase() === tokenAddress.toLowerCase() && total >= minimumTotal) {
      return { info, total };
    }
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error("TokenCreated was mined, but token storage did not propagate to latest state.");
}

async function waitForBalanceDelta(
  provider: ethers.Provider,
  address: string,
  before: bigint,
  expectedDelta: bigint,
) {
  let latest = await provider.getBalance(address);
  for (let attempt = 0; attempt < 15; attempt += 1) {
    latest = await provider.getBalance(address);
    if (latest - before === expectedDelta) return latest;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(
    `Balance did not propagate: before=${before}, latest=${latest}, expectedDelta=${expectedDelta}`,
  );
}

async function waitForTokenBalance(
  token: ethers.Contract,
  holder: string,
  expected: bigint,
) {
  let latest = await token.balanceOf(holder);
  for (let attempt = 0; attempt < 15; attempt += 1) {
    latest = await token.balanceOf(holder);
    if (latest === expected) return latest;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Token balance did not propagate: latest=${latest}, expected=${expected}`);
}

async function waitForPlatformFees(factory: ethers.Contract, expected: bigint) {
  let latest = await factory.platformFeesAccrued();
  for (let attempt = 0; attempt < 15; attempt += 1) {
    latest = await factory.platformFeesAccrued();
    if (latest === expected) return latest;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Platform fee balance did not propagate: latest=${latest}, expected=${expected}`);
}

async function waitForReserveChange(
  factory: ethers.Contract,
  tokenAddress: string,
  previousReserve: bigint,
) {
  let latest = (await factory.tokens(tokenAddress))[2] as bigint;
  for (let attempt = 0; attempt < 15; attempt += 1) {
    latest = (await factory.tokens(tokenAddress))[2] as bigint;
    if (latest < previousReserve) return latest;
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  throw new Error(`Token reserve did not propagate: latest=${latest}, previous=${previousReserve}`);
}

async function main() {
  const expectedFactory = process.env.VITE_BASE_SEPOLIA_FACTORY_ADDRESS;
  if (!expectedFactory || !ethers.isAddress(expectedFactory)) {
    throw new Error("VITE_BASE_SEPOLIA_FACTORY_ADDRESS is required.");
  }

  const network = await ethers.provider.getNetwork();
  assert(Number(network.chainId) === 84532, `Expected Base Sepolia, got chain ${network.chainId}`);

  const [signer] = await ethers.getSigners();
  const signerAddress = await signer.getAddress();
  const factory = new ethers.Contract(expectedFactory, FACTORY_ABI, signer);
  const totalBefore = await factory.totalTokens();
  const feeBefore = await factory.platformFeesAccrued();

  console.log(`Network: Base Sepolia (${network.chainId})`);
  console.log(`Signer: ${signerAddress}`);
  console.log(`Factory: ${expectedFactory}`);

  const createTx = await factory.createToken(
    "Live Sepolia Probe",
    "LSP",
    "Disposable Base Sepolia validation token",
    "",
    "",
    "",
    "",
  );
  const createReceipt = await createTx.wait();
  assert(createReceipt, "Token creation receipt was not returned.");
  const createEvents = parsedEvents(factory, createReceipt);
  const created = createEvents.find((event) => event.name === "TokenCreated");
  assert(created, "TokenCreated event was not emitted.");
  const tokenAddress = created.args[0] as string;
  assert(ethers.isAddress(tokenAddress), "TokenCreated returned an invalid token address.");

  const token = new ethers.Contract(tokenAddress, TOKEN_ABI, signer);
  const { info, total: totalAfter } = await waitForPersistedToken(
    factory,
    tokenAddress,
    totalBefore + 1n,
  );
  console.log(`  event token: ${tokenAddress}`);
  console.log(`  total before/after: ${totalBefore}/${totalAfter}`);
  console.log(`  stored token: ${info[0]}`);
  const indexedTokenAddress = await factory.allTokens(totalBefore);
  console.log(`  indexed token: ${indexedTokenAddress}`);
  assert(
    info[0].toLowerCase() === tokenAddress.toLowerCase(),
    `Factory token persistence failed: event=${tokenAddress}, stored=${info[0]}`,
  );
  assert(info[1].toLowerCase() === signerAddress.toLowerCase(), "Factory creator persistence failed.");
  assert(info[2] === 0n, "New token has a non-zero ETH reserve.");
  assert((await factory.totalTokens()) === totalBefore + 1n, "Factory token count did not increment.");
  console.log(`  ✓ TokenCreated + persistence (${tokenAddress})`);

  const buyValue = ethers.parseEther("0.001");
  const [buyQuote] = await factory.getBuyQuote(tokenAddress, buyValue);
  await expectRevert(
    () => factory.buy(tokenAddress, buyQuote + 1n, { value: buyValue }),
    "buy slippage protection",
  );

  const factoryAddress = await factory.getAddress();
  const factoryBalanceBeforeBuy = await ethers.provider.getBalance(factoryAddress);
  const buyTx = await factory.buy(tokenAddress, buyQuote, { value: buyValue });
  const buyReceipt = await buyTx.wait();
  assert(buyReceipt, "Buy receipt was not returned.");
  const buyEvents = parsedEvents(factory, buyReceipt);
  const buyEvent = buyEvents.find((event) => event.name === "Trade" && event.args[2] === true);
  assert(buyEvent, "Buy Trade event was not emitted.");
  assert(buyEvent.args[3] === buyValue, "Buy Trade event has the wrong ETH amount.");
  const creatorFeeOnBuy = (buyValue * 50n) / 10_000n;
  const factoryBalanceAfterBuy = await waitForBalanceDelta(
    ethers.provider,
    factoryAddress,
    factoryBalanceBeforeBuy,
    buyValue - creatorFeeOnBuy,
  );
  assert(
    factoryBalanceAfterBuy - factoryBalanceBeforeBuy === buyValue - creatorFeeOnBuy,
    "Creator fee accounting on buy is incorrect.",
  );
  const boughtTokens = await token.balanceOf(signerAddress);
  assert(boughtTokens === buyQuote, "Buy token balance does not match the quote.");
  const feeAfterBuy = await factory.platformFeesAccrued();
  assert(feeAfterBuy - feeBefore === (buyValue * 100n) / 10_000n, "Platform buy fee is incorrect.");
  console.log(`  ✓ Buy + Trade event + platform/creator fees (${ethers.formatEther(buyValue)} ETH)`);

  const sellAmount = boughtTokens / 2n;
  const [sellQuote] = await factory.getSellQuote(tokenAddress, sellAmount);
  await expectRevert(
    () => factory.sell(tokenAddress, sellAmount, sellQuote + 1n),
    "sell slippage protection",
  );
  assert((await token.balanceOf(signerAddress)) === boughtTokens, "Failed sell changed token balance.");

  const reserveBeforeSell = (await factory.tokens(tokenAddress))[2] as bigint;
  const factoryBalanceBeforeSell = await ethers.provider.getBalance(factoryAddress);
  const sellTx = await factory.sell(tokenAddress, sellAmount, sellQuote);
  const sellReceipt = await sellTx.wait();
  assert(sellReceipt, "Sell receipt was not returned.");
  const sellEvents = parsedEvents(factory, sellReceipt);
  const sellEvent = sellEvents.find((event) => event.name === "Trade" && event.args[2] === false);
  assert(sellEvent, "Sell Trade event was not emitted.");
  assert(sellEvent.args[3] === sellQuote, "Sell Trade event has the wrong ETH amount.");
  const reserveAfterSell = await waitForReserveChange(factory, tokenAddress, reserveBeforeSell);
  const grossSell = reserveBeforeSell - reserveAfterSell;
  const platformFeeOnSell = (grossSell * 100n) / 10_000n;
  const creatorFeeOnSell = (grossSell * 50n) / 10_000n;
  const factoryBalanceAfterSell = await waitForBalanceDelta(
    ethers.provider,
    factoryAddress,
    factoryBalanceBeforeSell,
    -(grossSell - platformFeeOnSell),
  );
  assert(
    factoryBalanceAfterSell - factoryBalanceBeforeSell === -(grossSell - platformFeeOnSell),
    "Creator fee accounting on sell is incorrect.",
  );
  await waitForTokenBalance(token, signerAddress, boughtTokens - sellAmount);
  const feeAfterSell = await waitForPlatformFees(factory, feeAfterBuy + platformFeeOnSell);
  assert(feeAfterSell - feeAfterBuy === platformFeeOnSell, "Platform sell fee is incorrect.");
  console.log(`  ✓ Sell + Trade event + platform/creator fees (${ethers.formatUnits(sellAmount, 18)} tokens)`);

  console.log("\nTESTNET_VALIDATION_PASSED");
  console.log(`tokenAddress=${tokenAddress}`);
  console.log(`creationTxHash=${createReceipt.hash}`);
  console.log(`buyTxHash=${buyReceipt.hash}`);
  console.log(`sellTxHash=${sellReceipt.hash}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});