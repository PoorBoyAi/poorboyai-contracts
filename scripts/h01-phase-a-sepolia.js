// H-01 Sepolia rehearsal — PHASE A (gas-only proofs):
//   deploy patched PBTokenFactoryVariant + fresh PBPresale impl + patched PBPresaleFactory
//   (a) oversell presale registration REVERTS (defense-in-depth + would-be factory check)
//   (b1) legitimate presale registers with allocation == presaleReserved
//   (c1) plain launch create + buy + sell end-to-end
// Contribution/finalize/claims (phase B/C) run later inside the presale window.
// State for later phases: contracts/state/h01-rehearsal-state.json
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-sepolia-rpc.publicnode.com";
const EXPECTED = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const STATE_PATH = path.join(__dirname, "..", "state", "h01-rehearsal-state.json");
const BUYER_KEY_PATH = path.join(__dirname, "..", "state", "h01-buyer.key");

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}
function configHash(p) {
  const enc = ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
    [p.creator, p.allocation, p.priceWeiPerToken, p.softCapWei, p.minContributionWei, p.maxContributionWei,
     p.whitelistRoot, p.startTime, p.endTime, p.feeBps]
  );
  return ethers.keccak256(enc);
}
const VIRTUAL_ETH = 1073000000000000000n; // 1.073 ETH, matches PBPresale factory constants
const TOTAL = 1000000000n * 10n ** 18n;
function startPriceFor(allocation) {
  return (VIRTUAL_ETH * 10n ** 18n) / (TOTAL - allocation);
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 84532n) throw new Error("wrong chain " + net.chainId);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (deployer.address.toLowerCase() !== EXPECTED.toLowerCase()) throw new Error("wrong key " + deployer.address);
  const bal = await provider.getBalance(deployer.address);
  console.log("deployer", deployer.address, "balance", ethers.formatEther(bal));
  if (bal < ethers.parseEther("0.0009")) throw new Error("balance too low for phase A");

  const state = fs.existsSync(STATE_PATH)
    ? JSON.parse(fs.readFileSync(STATE_PATH, "utf8"))
    : { chainId: 84532, deployer: deployer.address, txs: {} };
  const saveState = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));

  // --- buyer wallet (funded in phase B) ---
  let buyer;
  if (fs.existsSync(BUYER_KEY_PATH)) {
    buyer = new ethers.Wallet(fs.readFileSync(BUYER_KEY_PATH, "utf8").trim(), provider);
  } else {
    buyer = ethers.Wallet.createRandom().connect(provider);
    fs.writeFileSync(BUYER_KEY_PATH, buyer.privateKey + "\n", { mode: 0o600 });
  }
  state.buyer = buyer.address;
  console.log("buyer", buyer.address);

  // --- deploy patched variant factory (or reuse via env after a partial run) ---
  const vfArt = artifact("PBTokenFactoryVariant", "PBTokenFactoryVariant.sol");
  let variant;
  if (process.env.H01_VARIANT) {
    variant = new ethers.Contract(process.env.H01_VARIANT, vfArt.abi, deployer);
    state.variantFactory = process.env.H01_VARIANT;
    state.txs.deployVariantFactory = "0xfb0000b477b47029a2fada3a1ff27fc1b11eca88d8f909f0fb62f7bb17dacbcd";
    console.log("variantFactory (reused)", state.variantFactory);
  } else {
    variant = await new ethers.ContractFactory(vfArt.abi, vfArt.bytecode, deployer).deploy();
    await variant.waitForDeployment();
    state.variantFactory = await variant.getAddress();
    state.txs.deployVariantFactory = variant.deploymentTransaction().hash;
    console.log("variantFactory", state.variantFactory, state.txs.deployVariantFactory);
  }

  // --- deploy fresh PBPresale implementation (source unchanged by H-01) ---
  const implArt = artifact("PBPresale", "PBPresale.sol");
  if (process.env.H01_IMPL) {
    state.presaleImpl = process.env.H01_IMPL;
    state.txs.deployPresaleImpl = "0xf78e2ca388f265c73f5b371bc6a0d8476850f922b9876386959594f5c1ca89ae";
    console.log("presaleImpl (reused)", state.presaleImpl);
  } else {
    const impl = await new ethers.ContractFactory(implArt.abi, implArt.bytecode, deployer).deploy();
    await impl.waitForDeployment();
    state.presaleImpl = await impl.getAddress();
    state.txs.deployPresaleImpl = impl.deploymentTransaction().hash;
    console.log("presaleImpl", state.presaleImpl, state.txs.deployPresaleImpl);
  }

  // --- deploy patched PBPresaleFactory (constructor: impl, tokenFactory) ---
  const pfArt = artifact("PBPresaleFactory", "PBPresaleFactory.sol");
  let presaleFactory;
  if (process.env.H01_PRESALE_FACTORY) {
    presaleFactory = new ethers.Contract(process.env.H01_PRESALE_FACTORY, pfArt.abi, deployer);
    state.presaleFactory = process.env.H01_PRESALE_FACTORY;
    state.txs.deployPresaleFactory = "0xa8b6add0f91938e894f8328e7a366621cf131066895846374241d0a3d7d2712b";
    state.txs.setPresaleFactory = "already-wired";
    console.log("presaleFactory (reused)", state.presaleFactory);
  } else {
    presaleFactory = await new ethers.ContractFactory(pfArt.abi, pfArt.bytecode, deployer).deploy(state.presaleImpl, state.variantFactory);
    await presaleFactory.waitForDeployment();
    state.presaleFactory = await presaleFactory.getAddress();
    state.txs.deployPresaleFactory = presaleFactory.deploymentTransaction().hash;
    console.log("presaleFactory", state.presaleFactory, state.txs.deployPresaleFactory);

    const txWire = await variant.setPresaleFactory(state.presaleFactory);
    await txWire.wait();
    state.txs.setPresaleFactory = txWire.hash;
    console.log("wired presaleFactory into variant");
    const cloneCodehash0 = ethers.keccak256(
      "0x363d3d373d3d3d363d73" + state.presaleImpl.slice(2).toLowerCase() + "5af43d82803e903d91602b57fd5bf3"
    );
    const txCh0 = await variant.setPresaleCloneCodehash(cloneCodehash0);
    await txCh0.wait();
    state.txs.setPresaleCloneCodehash = txCh0.hash;
    state.cloneCodehash = cloneCodehash0;
    console.log("clone codehash approved", txCh0.hash);
  }

  // NOTE: PBPresaleFactory.tokenFactory is immutable — a presale factory
  // is bound to one token factory forever. Reusing a presale factory
  // across token-factory deployments is impossible by design; deploy a
  // fresh presale factory per token factory (the fresh-deploy path above
  // also wires setPresaleFactory + setPresaleCloneCodehash).

  const now = (await provider.getBlock("latest")).timestamp;
  console.log("chain now", now, new Date(now * 1000).toISOString());

  // ============ (a) OVERSELL ATTEMPT — must revert ============
  if (state.oversellProven) { console.log("section (a) already proven — skipping"); }
  else {
  const A_SMALL = 100000000n * 10n ** 18n; // recorded presaleReserved: 100M
  const A_BIG = 300000000n * 10n ** 18n;    // clone terms claim 300M
  const startB = now + 7200, endB = startB + 10800;
  const paramsB = {
    token: null, creator: deployer.address, allocation: A_BIG,
    priceWeiPerToken: startPriceFor(A_BIG) * 2n,
    softCapWei: ethers.parseEther("0.05"),
    minContributionWei: ethers.parseEther("0.001"),
    maxContributionWei: (A_BIG * (startPriceFor(A_BIG) * 2n)) / 10n ** 18n,
    whitelistRoot: ethers.ZeroHash, startTime: startB, endTime: endB, feeBps: 300,
  };
  const hashB = configHash(paramsB);
  const txCx = await variant.createTokenWithPresale(
    "H01 Oversell Probe", "H01X", "H-01 oversell rehearsal token (patched factory)", "", "", "", "",
    A_SMALL, hashB
  );
  const rcCx = await txCx.wait();
  const evCx = rcCx.logs.map((l) => { try { return variant.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "TokenCreated");
  const tokenX = evCx.args.tokenAddress;
  paramsB.token = tokenX;
  state.oversellToken = tokenX;
  state.txs.createOversellToken = txCx.hash;
  console.log("oversell token", tokenX, "reserved", (await variant.presaleReservedOf(tokenX)).toString());

  // static call first — capture the exact revert reason
  let staticReason = null;
  try {
    await presaleFactory.deployPresale.staticCall(paramsB, 300);
    throw new Error("STATIC CALL DID NOT REVERT — OVERSELL NOT BLOCKED");
  } catch (e) {
    staticReason = e.reason || (e.data && e.data.message) || String(e.message || e).slice(0, 200);
  }
  console.log("oversell staticCall revert reason:", staticReason);
  state.oversellStaticReason = staticReason;

  // real transaction — must land with status 0 (explicit gasLimit: ethers
  // throws at estimation time for an always-reverting call; wait() also
  // throws on a status-0 receipt, so recover the receipt from the error)
  const txOver = await presaleFactory.deployPresale(paramsB, 300, { gasLimit: 3000000 });
  let rcOver;
  try { rcOver = await txOver.wait(); } catch (e) { rcOver = e.receipt; if (!rcOver) throw e; }
  state.txs.oversellDeployPresale = txOver.hash;
  state.oversellTxStatus = rcOver.status;
  console.log("oversell deployPresale tx", txOver.hash, "status", rcOver.status);
  if (rcOver.status !== 0) throw new Error("oversell tx did not revert on-chain");
  const cloneAfter = (await variant.tokens(tokenX)).presaleClone;
  console.log("presaleCloneOf(oversell token) after revert:", cloneAfter);
  if (cloneAfter !== ethers.ZeroAddress) throw new Error("a clone got registered for the oversell token");
  state.oversellProven = true;
  saveState();
  }

  // ============ (b1) LEGITIMATE PRESALE — registers ============
  if (state.legitRegistered) { console.log("section (b1) already done — skipping"); }
  else {
  const A2 = 200000000n * 10n ** 18n; // 200M = 20%
  const startA = now + 7200, endA = startA + 10800;
  const priceA = startPriceFor(A2) * 2n;
  const paramsA = {
    token: null, creator: deployer.address, allocation: A2,
    priceWeiPerToken: priceA,
    softCapWei: ethers.parseEther("0.05"),
    minContributionWei: ethers.parseEther("0.001"),
    maxContributionWei: (A2 * priceA) / 10n ** 18n,
    whitelistRoot: ethers.ZeroHash, startTime: startA, endTime: endA, feeBps: 300,
  };
  const hashA = configHash(paramsA);
  const txCa = await variant.createTokenWithPresale(
    "H01 Legit Presale", "H01L", "H-01 legitimate presale rehearsal token (patched factory)", "", "", "", "",
    A2, hashA
  );
  const rcCa = await txCa.wait();
  const evCa = rcCa.logs.map((l) => { try { return variant.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "TokenCreated");
  const tokenA = evCa.args.tokenAddress;
  paramsA.token = tokenA;
  state.legitToken = tokenA;
  state.txs.createLegitToken = txCa.hash;
  console.log("legit token", tokenA);

  const txDep = await presaleFactory.deployPresale(paramsA, 300);
  const rcDep = await txDep.wait();
  if (rcDep.status !== 1) throw new Error("legit deployPresale failed");
  const evDep = rcDep.logs.map((l) => { try { return presaleFactory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "PresaleDeployed");
  const cloneA = evDep.args.clone;
  state.legitClone = cloneA;
  state.txs.deployLegitPresale = txDep.hash;
  console.log("legit clone", cloneA, "tx", txDep.hash);
  const cloneReg = (await variant.tokens(tokenA)).presaleClone;
  const cloneAlloc = await new ethers.Contract(cloneA, implArt.abi, provider).allocation();
  console.log("registered clone:", cloneReg, "clone allocation:", cloneAlloc.toString(), "reserved:", (await variant.presaleReservedOf(tokenA)).toString());
  if (cloneReg.toLowerCase() !== cloneA.toLowerCase()) throw new Error("clone not registered on factory");
  if (cloneAlloc !== A2) throw new Error("clone allocation mismatch");
  state.presaleWindow = { startTime: startA, endTime: endA };
  state.legitParams = {
    allocation: A2.toString(), priceWeiPerToken: priceA.toString(),
    softCapWei: paramsA.softCapWei.toString(), minContributionWei: paramsA.minContributionWei.toString(),
    maxContributionWei: paramsA.maxContributionWei.toString(), feeBps: 300,
  };
  state.legitRegistered = true;
  saveState();
  }

  // ============ (c1) PLAIN LAUNCH — create + buy + sell ============
  if (state.plainDone) { console.log("section (c1) already done — skipping"); }
  else {
  const txCp = await variant.createToken("H01 Plain Probe", "H01P", "H-01 plain launch rehearsal token (patched factory)", "", "", "", "");
  const rcCp = await txCp.wait();
  const evCp = rcCp.logs.map((l) => { try { return variant.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "TokenCreated");
  const tokenP = evCp.args.tokenAddress;
  state.plainToken = tokenP;
  state.txs.createPlainToken = txCp.hash;
  console.log("plain token", tokenP);

  const tokenArt = artifact("PBToken", "PBToken.sol");
  const tokP = new ethers.Contract(tokenP, tokenArt.abi, deployer);
  const txBuy = await variant.buy(tokenP, 0, { value: ethers.parseEther("0.0005") });
  await txBuy.wait();
  state.txs.plainBuy = txBuy.hash;
  const balAfterBuy = await tokP.balanceOf(deployer.address);
  console.log("plain buy ok, deployer token balance:", ethers.formatEther(balAfterBuy));
  const sellAmt = balAfterBuy / 2n;
  const txSell = await variant.sell(tokenP, sellAmt, 0);
  await txSell.wait();
  state.txs.plainSell = txSell.hash;
  const info = await variant.tokens(tokenP);
  console.log("plain sell ok, reserve now:", ethers.formatEther(info.ethReserve));
  if (balAfterBuy === 0n) throw new Error("plain buy yielded zero tokens");
  state.plainDone = true;
  saveState();
  }

  state.phaseAComplete = true;
  state.deployerBalanceAfter = ethers.formatEther(await provider.getBalance(deployer.address));
  saveState();
  console.log("PHASE A COMPLETE — state saved. deployer balance:", state.deployerBalanceAfter);
})().catch((e) => { console.error("PHASE A FAILED:", e.reason || e.message || e); process.exit(1); });
