// Arbitrum Sepolia FULL LIFECYCLE proof for PBTokenFactoryUSDC.
// Same contract, second chain: Circle testnet USDC on Arbitrum Sepolia
// (bridged there from Base Sepolia via CCTP v2) + the chain's real
// Uniswap V3 position manager. Funding provenance is recorded in
// deployments/arbitrum-sepolia-usdc.json by the runner.
// Keys are loaded in-process only and never printed.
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

const RPC = "https://sepolia-rollup.arbitrum.io/rpc";
const USDC = "0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d"; // Circle, Arbitrum Sepolia
const PM = "0x6b2937Bde17889EDCf8fbD8dE31C3C2a70Bc4d65"; // Uniswap V3 NFPM, Arbitrum Sepolia
const VIRTUAL = 100_000n; // 0.10 USDC
const SEED = 300_000n; //    0.30 USDC
const THRESHOLD = 500_000n; // 0.50 USDC

const artifact = (n) =>
  JSON.parse(fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", n + ".sol", n + ".json"), "utf8"));
const ERC20 = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
];

const out = { chain: "arbitrum-sepolia", chainId: 421614, txs: {} };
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
  if (bal0 < 560_000n) throw new Error("buyer USDC below planned spend (CCTP delivery incomplete?)");

  // Gas share for the buyer (deployer's bridged ETH funds both wallets).
  const buyerEth = await provider.getBalance(buyer.address);
  if (buyerEth < 100_000_000_000_000n) {
    const tx = await deployer.sendTransaction({ to: buyer.address, value: 300_000_000_000_000n });
    rec("gasShareToBuyer", tx); await tx.wait();
  }

  // 1) Deploy the factory
  const fa = artifact("PBTokenFactoryUSDC");
  const factoryContract = new ethers.ContractFactory(fa.abi, fa.bytecode, deployer);
  const factory = await factoryContract.deploy(USDC, PM, THRESHOLD, SEED, VIRTUAL);
  rec("deployFactory", factory.deploymentTransaction());
  await factory.waitForDeployment();
  const factoryAddr = await factory.getAddress();
  out.factory = factoryAddr;
  console.log("factory", factoryAddr);

  const fb = factory.connect(buyer);

  // 2) Create the test coin
  let tx = await fb.createToken("Multichain Proof Two", "MCP2", "USDC curve proof on Arbitrum Sepolia", "", "https://poorboyai.com/launchpad", "", "");
  rec("createToken", tx);
  let rc = await tx.wait();
  const created = rc.logs
    .map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "TokenCreated");
  const token = created.args.tokenAddress;
  out.token = token;
  console.log("token", token);
  const tokenC = new ethers.Contract(token, ERC20, provider);

  // 3) Small buy: 0.05 USDC gross
  tx = await usdc.connect(buyer).approve(factoryAddr, 50_000n);
  rec("approve1", tx); await tx.wait();
  tx = await fb.buy(token, 50_000n, 0n);
  rec("buy1", tx); await tx.wait();
  let held = await tokenC.balanceOf(buyer.address);
  console.log("tokens after buy1:", held.toString());

  // 4) Sell ~10% back
  tx = await fb.sell(token, held / 10n, 0n);
  rec("sell1", tx); await tx.wait();
  let info = await factory.tokens(token);
  console.log("reserve after sell:", info.quoteReserve.toString());

  // 5) Final buy to the threshold (adaptive, balance-capped)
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

  // 6) Graduate (deployer calls — permissionless)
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

  // 7) Verify against the chain's real Uniswap V3 factory + position manager
  const pmF = new ethers.Contract(PM, ["function factory() view returns (address)", "function ownerOf(uint256) view returns (address)"], provider);
  const v3FactoryAddr = await pmF.factory();
  out.v3Factory = v3FactoryAddr;
  const v3f = new ethers.Contract(v3FactoryAddr, ["function getPool(address,address,uint24) view returns (address)"], provider);
  out.poolFromV3Factory = await v3f.getPool(token, USDC, 10_000);
  out.positionOwner = await pmF.ownerOf(grad.args.positionId);
  const poolC = new ethers.Contract(out.pool, ["function liquidity() view returns (uint128)"], provider);
  out.poolLiquidity = (await poolC.liquidity()).toString();
  console.log("pool via v3 factory:", out.poolFromV3Factory, "| position owner:", out.positionOwner, "| pool liquidity:", out.poolLiquidity);

  // 8) Creator claims (USDC, pull-based)
  const owed = await factory.creatorGraduationOwed(token);
  const fees = await factory.creatorFeesOwed(token);
  console.log("owed payout:", owed.toString(), "owed fees:", fees.toString());
  if (owed > 0n) { tx = await fb.claimGraduationPayout(token); rec("claimGraduationPayout", tx); await tx.wait(); }
  if (fees > 0n) { tx = await fb.claimCreatorFees(token); rec("claimCreatorFees", tx); await tx.wait(); }
  out.buyerUsdcFinal = (await usdc.balanceOf(buyer.address)).toString();
  console.log("buyer USDC final raw:", out.buyerUsdcFinal);

  fs.writeFileSync(path.join(__dirname, "..", "deployments", "arbitrum-sepolia-usdc.json"), JSON.stringify(out, null, 2));
  console.log("WROTE deployments/arbitrum-sepolia-usdc.json");
})().catch((e) => { console.error("FAIL", e.message); process.exit(1); });
