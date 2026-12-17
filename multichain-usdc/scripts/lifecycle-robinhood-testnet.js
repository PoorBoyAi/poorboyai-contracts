// Robinhood Chain TESTNET (46630) FULL LIFECYCLE rehearsal for
// PBTokenFactoryUSDC — Rowdy's tap 2026-12-16 17:32 PT authorized the
// stand-in route for THIS TESTNET ONLY:
//   - Quote asset: our own MockUSDC deployed as "USDG Stand-In" (USDGS),
//     6 decimals, open mint. It is NOT Paxos USDG and proves NOTHING about
//     real USDG transfer behavior.
//   - DEX stack: third-party Uniswap-v3-compatible deployment already on
//     46630 — NPM 0xBc82a9aA33ff24FCd56D36a0fB0a2105B193A327, whose
//     factory() resolves on-chain to 0xFECCB63CD759d768538458Ea56F47eA8004323c1
//     with fee tier 10000 -> tickSpacing 200 (verified 2026-12-17).
// Wallets: deployer = DEPLOYER_PRIVATE_KEY (../../.env relative to the
// contracts tree: contracts/.env); creator/buyer = DEPLOYER_MNEMONIC
// account 0 (contracts/.env.launch). House test wallets only.
// FUNDING: both wallets need testnet ETH from the official faucet
// (https://faucet.testnet.chain.robinhood.com — browser-only: Turnstile +
// Google Sign-In; 0.01 ETH per address per 24h). This script PREFLIGHTS
// balances and exits with code 2 sending NOTHING if either wallet is dry.
// Terms are production-shaped at stand-in scale (freely mintable):
// VIRTUAL 200 · SEED 750 · THRESHOLD 1,250 (whole USDGS, 6-dec raw below).
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

function envVal(file, key) {
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    const m = line.match(new RegExp("^" + key + "=(.*)$"));
    if (m) return m[1].trim();
  }
  return "";
}
const ROOT = path.join(__dirname, "..", ".."); // contracts/
const pk = envVal(path.join(ROOT, ".env"), "DEPLOYER_PRIVATE_KEY");
const mn = envVal(path.join(ROOT, ".env.launch"), "DEPLOYER_MNEMONIC");

const RPC = process.env.RH_TESTNET_RPC_URL || "https://rpc.testnet.chain.robinhood.com";
const PM = "0xBc82a9aA33ff24FCd56D36a0fB0a2105B193A327"; // third-party v3 NPM on 46630
const VIRTUAL = 200_000_000n; //    200 USDGS
const SEED = 750_000_000n; //       750 USDGS
const THRESHOLD = 1_250_000_000n; // 1,250 USDGS
const MINT_TO_BUYER = 10_000_000_000n; // 10,000 USDGS

const artifact = (sub, n) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", sub, n + ".json"), "utf8"));
const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
];

const out = { chain: "robinhood-testnet", chainId: 46630, rehearsal: "stand-in USDGS + third-party v3 stack", txs: {} };
function rec(k, tx) {
  out.txs[k] = tx.hash;
  console.log(k, tx.hash);
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(pk, provider);
  const buyer = ethers.Wallet.fromPhrase(mn).connect(provider);
  console.log("deployer", deployer.address, "buyer/creator", buyer.address);

  // ── Preflight: refuse to run dry ──────────────────────────────────────
  const dEth = await provider.getBalance(deployer.address);
  const bEth = await provider.getBalance(buyer.address);
  console.log("deployer ETH:", ethers.formatEther(dEth), "| buyer ETH:", ethers.formatEther(bEth));
  if (dEth === 0n || bEth === 0n) {
    console.error("FAUCET_NEEDED: fund BOTH wallets with testnet ETH at https://faucet.testnet.chain.robinhood.com (0.01 ETH each) and re-run. Nothing was sent.");
    process.exit(2);
  }

  // ── Verify the third-party NPM before wiring anything to it ──────────
  const pmProbe = new ethers.Contract(PM, ["function factory() view returns (address)"], provider);
  const v3FactoryAddr = await pmProbe.factory();
  out.v3Factory = v3FactoryAddr;
  const v3fProbe = new ethers.Contract(v3FactoryAddr, ["function feeAmountTickSpacing(uint24) view returns (int24)"], provider);
  const spacing = await v3fProbe.feeAmountTickSpacing(10_000);
  console.log("NPM factory:", v3FactoryAddr, "| fee 10000 tickSpacing:", spacing.toString());
  if (spacing !== 200n) throw new Error("unexpected tick spacing for 1% tier");

  // 1) Deploy the USDG stand-in (our MockUSDC) and mint to the buyer
  const mockA = artifact("mocks/MockUSDC.sol", "MockUSDC");
  const mockF = new ethers.ContractFactory(mockA.abi, mockA.bytecode, deployer);
  const standIn = await mockF.deploy("USDG Stand-In", "USDGS");
  rec("deployStandIn", standIn.deploymentTransaction());
  await standIn.waitForDeployment();
  const standInAddr = await standIn.getAddress();
  out.standInUsdg = standInAddr;
  console.log("stand-in USDGS:", standInAddr, "decimals:", (await standIn.decimals()).toString());
  let tx = await standIn.mint(buyer.address, MINT_TO_BUYER);
  rec("mintStandIn", tx); await tx.wait();
  const quote = new ethers.Contract(standInAddr, ERC20, provider);
  console.log("buyer USDGS raw:", (await quote.balanceOf(buyer.address)).toString());

  // 2) Deploy the factory (stand-in quote + third-party NPM)
  const fa = artifact("PBTokenFactoryUSDC.sol", "PBTokenFactoryUSDC");
  const factoryContract = new ethers.ContractFactory(fa.abi, fa.bytecode, deployer);
  const factory = await factoryContract.deploy(standInAddr, PM, THRESHOLD, SEED, VIRTUAL);
  rec("deployFactory", factory.deploymentTransaction());
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  out.factory = factoryAddr;
  console.log("factory", factoryAddr);
  const fb = factory.connect(buyer); // buyer is also the creator

  // 3) Create the test coin
  tx = await fb.createToken("Robinhood Rehearsal One", "RHR1", "USDC-variant curve rehearsal on Robinhood testnet 46630 (stand-in quote)", "", "https://poorboyai.com/launchpad", "", "");
  rec("createToken", tx);
  let rc = await tx.wait();
  const created = rc.logs
    .map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "TokenCreated");
  const token = created.args.tokenAddress;
  out.token = token;
  console.log("token", token);
  const tokenC = new ethers.Contract(token, ERC20, provider);

  // 4) Small buy: 10 USDGS gross
  tx = await quote.connect(buyer).approve(factoryAddr, 10_000_000n);
  rec("approve1", tx); await tx.wait();
  tx = await fb.buy(token, 10_000_000n, 0n);
  rec("buy1", tx); await tx.wait();
  let held = await tokenC.balanceOf(buyer.address);
  console.log("tokens after buy1:", held.toString());

  // 5) Sell ~10% back (sell-side sanity)
  const sellAmt = held / 10n;
  tx = await fb.sell(token, sellAmt, 0n);
  rec("sell1", tx); await tx.wait();
  let info = await factory.tokens(token);
  console.log("reserve after sell:", info.quoteReserve.toString());

  // 6) Final buy up to the graduation threshold (adaptive)
  info = await factory.tokens(token);
  const netNeeded = THRESHOLD - info.quoteReserve;
  let gross = (netNeeded * 10_000n) / 9_850n + 500_000n;
  const balNow = await quote.balanceOf(buyer.address);
  if (gross > balNow) throw new Error("buyer USDGS short for final buy");
  console.log("final buy gross:", gross.toString());
  tx = await quote.connect(buyer).approve(factoryAddr, gross);
  rec("approve2", tx); await tx.wait();
  tx = await fb.buy(token, gross, 0n);
  rec("buy2", tx); await tx.wait();
  info = await factory.tokens(token);
  console.log("reserve:", info.quoteReserve.toString(), "ready:", info.graduationReady);
  if (!info.graduationReady) throw new Error("not graduation-ready after final buy");

  // 7) Graduate (deployer calls — permissionless)
  tx = await factory.connect(deployer).graduate(token);
  rec("graduate", tx);
  rc = await tx.wait();
  const grad = rc.logs
    .map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "Graduated");
  out.pool = grad.args.pool;
  out.positionId = grad.args.positionId.toString();
  out.seedUsed = grad.args.seedUsed.toString();
  out.creatorShare = grad.args.creatorShare.toString();
  console.log("pool:", out.pool, "positionId:", out.positionId, "seedUsed:", out.seedUsed, "creatorShare:", out.creatorShare);

  // 8) Verify against the v3 factory + position manager
  const v3f = new ethers.Contract(v3FactoryAddr, ["function getPool(address,address,uint24) view returns (address)"], provider);
  out.poolFromV3Factory = await v3f.getPool(token, standInAddr, 10_000);
  const pm = new ethers.Contract(PM, ["function ownerOf(uint256) view returns (address)"], provider);
  out.positionOwner = await pm.ownerOf(grad.args.positionId); // expect the burn address
  const poolC = new ethers.Contract(out.pool, ["function liquidity() view returns (uint128)", "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"], provider);
  out.poolLiquidity = (await poolC.liquidity()).toString();
  console.log("pool via v3 factory:", out.poolFromV3Factory, "| position owner:", out.positionOwner, "| pool liquidity:", out.poolLiquidity);
  if (out.poolFromV3Factory.toLowerCase() !== out.pool.toLowerCase()) throw new Error("pool mismatch vs v3 factory");
  if (out.positionOwner.toLowerCase() !== "0x000000000000000000000000000000000000dead") throw new Error("LP position not burned");

  // 9) Creator claims: graduation payout + trading fees (pull-based)
  const owed = await factory.creatorGraduationOwed(token);
  const fees = await factory.creatorFeesOwed(token);
  console.log("owed payout:", owed.toString(), "owed fees:", fees.toString());
  const buyerBefore = await quote.balanceOf(buyer.address);
  if (owed > 0n) { tx = await fb.claimGraduationPayout(token); rec("claimGraduationPayout", tx); await tx.wait(); }
  if (fees > 0n) { tx = await fb.claimCreatorFees(token); rec("claimCreatorFees", tx); await tx.wait(); }
  const buyerAfter = await quote.balanceOf(buyer.address);
  out.creatorClaimDelta = (buyerAfter - buyerBefore).toString();
  out.buyerUsdgsFinal = buyerAfter.toString();
  console.log("creator claim delta:", out.creatorClaimDelta, "| buyer USDGS final raw:", out.buyerUsdgsFinal);
  if (owed + fees > 0n && buyerAfter - buyerBefore !== owed + fees) throw new Error("creator payout did not land in full");

  out.verdict = "FULL LIFECYCLE PASS on Robinhood testnet 46630 with stand-in quote + third-party v3 stack";
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "robinhood-testnet-rehearsal.json"), JSON.stringify(out, null, 2));
  console.log("WROTE deployments/robinhood-testnet-rehearsal.json");
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
