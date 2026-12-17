// Base Sepolia FULL LIFECYCLE proof for PBTokenFactoryUSDC.
// Real Circle testnet USDC + the real Uniswap V3 position manager.
// Wallets: deployer = DEPLOYER_PRIVATE_KEY (../.env); creator/buyer =
// DEPLOYER_MNEMONIC account 0 (../.env.launch) — the house testnet setup.
// Keys are loaded in-process only and never printed.
// Scale is micro (0.90 USDC threshold) because the buyer holds 0.95
// testnet USDC; the contract is the identical production code path.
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
const ROOT = path.join(__dirname, "..", "..");
const pk = envVal(path.join(ROOT, ".env"), "DEPLOYER_PRIVATE_KEY");
const mn = envVal(path.join(ROOT, ".env.launch"), "DEPLOYER_MNEMONIC");

const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e"; // Circle, Base Sepolia
const PM = "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2"; // Uniswap V3 NFPM, Base Sepolia
// The v3 factory address is read from the position manager itself
// (NFPM.factory()) at verification time — never hardcoded from memory.
const VIRTUAL = 200_000n; // 0.20 USDC
const SEED = 600_000n; //    0.60 USDC
const THRESHOLD = 900_000n; // 0.90 USDC

const artifact = (n) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", n + ".sol", n + ".json"), "utf8"));
const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function symbol() view returns (string)",
];

const out = { chain: "base-sepolia", chainId: 84532, txs: {} };
function rec(k, tx) {
  out.txs[k] = tx.hash;
  console.log(k, tx.hash);
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(pk, provider);
  const buyer = ethers.Wallet.fromPhrase(mn).connect(provider);
  console.log("deployer", deployer.address, "buyer/creator", buyer.address);
  const usdc = new ethers.Contract(USDC, ERC20, provider);
  const bal0 = await usdc.balanceOf(buyer.address);
  console.log("buyer USDC raw:", bal0.toString());
  if (bal0 < 940_000n) throw new Error("buyer USDC below planned spend");

  // 1) Deploy the factory
  const fa = artifact("PBTokenFactoryUSDC");
  const factoryContract = new ethers.ContractFactory(fa.abi, fa.bytecode, deployer);
  const factory = await factoryContract.deploy(USDC, PM, THRESHOLD, SEED, VIRTUAL);
  rec("deployFactory", factory.deploymentTransaction());
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  out.factory = factoryAddr;
  console.log("factory", factoryAddr);

  const fb = factory.connect(buyer); // buyer is also the creator

  // 2) Create the test coin
  let tx = await fb.createToken("Multichain Proof One", "MCP1", "USDC curve proof on Base Sepolia", "", "https://poorboyai.com/launchpad", "", "");
  rec("createToken", tx);
  let rc = await tx.wait();
  const created = rc.logs
    .map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "TokenCreated");
  const token = created.args.tokenAddress;
  out.token = token;
  console.log("token", token);
  const tokenC = new ethers.Contract(token, ERC20.concat(["function balanceOf(address) view returns (uint256)"]), provider);

  // 3) Small buy: 0.10 USDC gross
  tx = await usdc.connect(buyer).approve(factoryAddr, 100_000n);
  rec("approve1", tx); await tx.wait();
  tx = await fb.buy(token, 100_000n, 0n);
  rec("buy1", tx); await tx.wait();
  let held = await tokenC.balanceOf(buyer.address);
  console.log("tokens after buy1:", held.toString());

  // 4) Sell ~10% of the holding back
  const sellAmt = held / 10n;
  tx = await fb.sell(token, sellAmt, 0n);
  rec("sell1", tx); await tx.wait();
  let info = await factory.tokens(token);
  console.log("reserve after sell:", info.quoteReserve.toString());

  // 5) Final buy up to the graduation threshold (adaptive, balance-capped)
  info = await factory.tokens(token);
  const netNeeded = THRESHOLD - info.quoteReserve;
  let gross = (netNeeded * 10_000n) / 9_850n + 500n;
  const balNow = await usdc.balanceOf(buyer.address);
  if (gross > balNow - 5_000n) gross = balNow - 5_000n;
  console.log("final buy gross:", gross.toString(), "balance:", balNow.toString());
  tx = await usdc.connect(buyer).approve(factoryAddr, gross);
  rec("approve2", tx); await tx.wait();
  tx = await fb.buy(token, gross, 0n);
  rec("buy2", tx); await tx.wait();
  info = await factory.tokens(token);
  console.log("reserve:", info.quoteReserve.toString(), "ready:", info.graduationReady);
  if (!info.graduationReady) throw new Error("not graduation-ready after final buy");

  // 6) Graduate (called by the deployer — permissionless, any caller)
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

  // 7) Verify against the real Uniswap V3 factory + position manager
  const pmF = new ethers.Contract(PM, ["function factory() view returns (address)"], provider);
  const v3FactoryAddr = await pmF.factory();
  out.v3Factory = v3FactoryAddr;
  const v3f = new ethers.Contract(v3FactoryAddr, ["function getPool(address,address,uint24) view returns (address)"], provider);
  const poolFromFactory = await v3f.getPool(token, USDC, 10_000);
  out.poolFromV3Factory = poolFromFactory;
  const pm = new ethers.Contract(PM, ["function ownerOf(uint256) view returns (address)"], provider);
  out.positionOwner = await pm.ownerOf(grad.args.positionId);
  const poolC = new ethers.Contract(out.pool, ["function liquidity() view returns (uint128)", "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"], provider);
  out.poolLiquidity = (await poolC.liquidity()).toString();
  console.log("pool via v3 factory:", poolFromFactory, "| position owner:", out.positionOwner, "| pool liquidity:", out.poolLiquidity);

  // 8) Creator claims: graduation payout + trading fees (USDC, pull-based)
  const owed = await factory.creatorGraduationOwed(token);
  const fees = await factory.creatorFeesOwed(token);
  console.log("owed payout:", owed.toString(), "owed fees:", fees.toString());
  if (owed > 0n) { tx = await fb.claimGraduationPayout(token); rec("claimGraduationPayout", tx); await tx.wait(); }
  if (fees > 0n) { tx = await fb.claimCreatorFees(token); rec("claimCreatorFees", tx); await tx.wait(); }
  out.buyerUsdcFinal = (await usdc.balanceOf(buyer.address)).toString();
  console.log("buyer USDC final raw:", out.buyerUsdcFinal);

  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-usdc.json"), JSON.stringify(out, null, 2));
  console.log("WROTE deployments/base-sepolia-usdc.json");
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
