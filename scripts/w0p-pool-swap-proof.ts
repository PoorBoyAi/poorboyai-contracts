/**
 * W0P pool buy/sell proof — ONE-OFF verification for the W0P graduation.
 * One small buy (0.001 ETH of WETH -> W0P) and one sell back (all received
 * W0P -> WETH) through the Base Sepolia Uniswap V3 SwapRouter02 against
 * the graduated W0P/WETH 1% pool. Testnet only. Deployer signer only,
 * address-verified before any transaction.
 */
import { ethers, network } from "hardhat";

const DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const W0P = "0x87aA2fC56AE766199338A1a0d1666A991E2774Ef";
const WETH = "0x4200000000000000000000000000000000000006";
const ROUTER = "0x94cC0AaC535CCDB3C01d6787D6413C739ae12bc4";
const QUOTER = "0xC5290058841028F1614F3A6F0F5816cAd0df5E27";
const FEE = 10000;
const BUY_WEI = ethers.parseEther("0.001");

const ERC20 = [
  "function approve(address,uint256) returns (bool)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
];
const WETH_ABI = [...ERC20, "function deposit() payable"];
const QUOTER_ABI = [
  "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)",
];
const ROUTER_ABI = [
  "function exactInputSingle((address tokenIn,address tokenOut,uint24 fee,address recipient,uint256 amountIn,uint256 amountOutMinimum,uint160 sqrtPriceLimitX96)) payable returns (uint256 amountOut)",
];

async function main(): Promise<void> {
  if (network.name !== "base-sepolia") throw new Error(`Refusing: network "${network.name}"`);
  const [signer] = await ethers.getSigners();
  const addr = await signer.getAddress();
  if (addr.toLowerCase() !== DEPLOYER.toLowerCase()) throw new Error(`Refusing: signer ${addr} != deployer`);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 1200);

  const weth = new ethers.Contract(WETH, WETH_ABI, signer);
  const w0p = new ethers.Contract(W0P, ERC20, signer);
  const quoter = new ethers.Contract(QUOTER, QUOTER_ABI, signer);
  const router = new ethers.Contract(ROUTER, ROUTER_ABI, signer);

  // BUY: wrap, approve, quote, swap WETH -> W0P
  const wrapTx = await weth.deposit({ value: BUY_WEI });
  await wrapTx.wait();
  console.log(`wrapTx=${wrapTx.hash}`);
  const apTx = await weth.approve(ROUTER, BUY_WEI);
  await apTx.wait();
  const quoteBuy = await quoter.quoteExactInputSingle.staticCall({
    tokenIn: WETH, tokenOut: W0P, amountIn: BUY_WEI, fee: FEE, sqrtPriceLimitX96: 0,
  });
  const quotedOut: bigint = quoteBuy[0];
  const minOut = (quotedOut * 9900n) / 10000n;
  const w0pBefore: bigint = await w0p.balanceOf(addr);
  const buyTx = await router.exactInputSingle({
    tokenIn: WETH, tokenOut: W0P, fee: FEE, recipient: addr,
    amountIn: BUY_WEI, amountOutMinimum: minOut, sqrtPriceLimitX96: 0,
  });
  const buyRc = await buyTx.wait();
  const w0pAfter: bigint = await w0p.balanceOf(addr);
  const received = w0pAfter - w0pBefore;
  console.log(`buyTx=${buyTx.hash} block=${buyRc.blockNumber} status=${buyRc.status}`);
  console.log(`buyQuoted=${quotedOut} buyReceived=${received}`);

  // SELL: approve, quote, swap all received W0P -> WETH
  const ap2Tx = await w0p.approve(ROUTER, received);
  await ap2Tx.wait();
  const quoteSell = await quoter.quoteExactInputSingle.staticCall({
    tokenIn: W0P, tokenOut: WETH, amountIn: received, fee: FEE, sqrtPriceLimitX96: 0,
  });
  const quotedBack: bigint = quoteSell[0];
  const minBack = (quotedBack * 9900n) / 10000n;
  const wethBefore: bigint = await weth.balanceOf(addr);
  const sellTx = await router.exactInputSingle({
    tokenIn: W0P, tokenOut: WETH, fee: FEE, recipient: addr,
    amountIn: received, amountOutMinimum: minBack, sqrtPriceLimitX96: 0,
  });
  const sellRc = await sellTx.wait();
  const wethAfter: bigint = await weth.balanceOf(addr);
  console.log(`sellTx=${sellTx.hash} block=${sellRc.blockNumber} status=${sellRc.status}`);
  console.log(`sellQuoted=${quotedBack} sellReceivedWeth=${wethAfter - wethBefore}`);
  console.log(`deadlineUsed=${deadline}`);
  console.log("W0P_POOL_SWAP_PROOF_DONE");
}

main().catch((e) => { console.error(e); process.exit(1); });
