// H-01 Sepolia rehearsal — PHASE B (contribution leg).
// Funds the ephemeral buyer from the deployer and contributes >= soft cap
// to the legitimate presale clone inside its window. If the recorded
// presale's window has already closed unused, deploys a FRESH legitimate
// presale on the same patched stack with a new window (+2h start, 3h
// duration) and exits — re-run this script inside the new window.
// Requires deployer balance >= ~0.052 ETH (the soft-cap floor is a
// contract constant: MIN_SOFT_CAP = 0.05 ETH).
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-sepolia-rpc.publicnode.com";
const STATE_PATH = path.join(__dirname, "..", "state", "h01-rehearsal-state.json");
const BUYER_KEY_PATH = path.join(__dirname, "..", "state", "h01-buyer.key");
const CONTRIBUTION = ethers.parseEther("0.0505");
const FUND = ethers.parseEther("0.052");
const VIRTUAL_ETH = 1073000000000000000n;
const TOTAL = 1000000000n * 10n ** 18n;
const startPriceFor = (a) => (VIRTUAL_ETH * 10n ** 18n) / (TOTAL - a);
function configHash(p) {
  const enc = ethers.AbiCoder.defaultAbiCoder().encode(
    ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
    [p.creator, p.allocation, p.priceWeiPerToken, p.softCapWei, p.minContributionWei, p.maxContributionWei,
     p.whitelistRoot, p.startTime, p.endTime, p.feeBps]);
  return ethers.keccak256(enc);
}
function artifact(name, file) { return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json")); }

(async () => {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const buyer = new ethers.Wallet(fs.readFileSync(BUYER_KEY_PATH, "utf8").trim(), provider);
  const vfArt = artifact("PBTokenFactoryVariant", "PBTokenFactoryVariant.sol");
  const pfArt = artifact("PBPresaleFactory", "PBPresaleFactory.sol");
  const psArt = artifact("PBPresale", "PBPresale.sol");
  const variant = new ethers.Contract(state.variantFactory, vfArt.abi, deployer);
  const presaleFactory = new ethers.Contract(state.presaleFactory, pfArt.abi, deployer);
  const now = (await provider.getBlock("latest")).timestamp;
  const bal = await provider.getBalance(deployer.address);
  console.log("now", now, new Date(now * 1000).toISOString(), "deployer bal", ethers.formatEther(bal));

  if (state.contributed) { console.log("already contributed:", state.txs.contribute); return; }

  // Window expired unused -> deploy a fresh legitimate presale.
  if (now > state.presaleWindow.endTime) {
    console.log("recorded window closed unused — deploying a fresh legit presale");
    const A2 = 200000000n * 10n ** 18n;
    const startA = now + 7200, endA = startA + 10800;
    const priceA = startPriceFor(A2) * 2n;
    const paramsA = {
      token: null, creator: deployer.address, allocation: A2, priceWeiPerToken: priceA,
      softCapWei: ethers.parseEther("0.05"), minContributionWei: ethers.parseEther("0.001"),
      maxContributionWei: (A2 * priceA) / 10n ** 18n,
      whitelistRoot: ethers.ZeroHash, startTime: startA, endTime: endA, feeBps: 300,
    };
    const txC = await variant.createTokenWithPresale("H01 Legit Presale 2", "H01M", "H-01 legitimate presale rehearsal token, second window (patched factory)", "", "", "", "", A2, configHash(paramsA));
    const rcC = await txC.wait();
    const ev = rcC.logs.map((l) => { try { return variant.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "TokenCreated");
    paramsA.token = ev.args.tokenAddress;
    const txD = await presaleFactory.deployPresale(paramsA, 300);
    const rcD = await txD.wait();
    if (rcD.status !== 1) throw new Error("fresh deployPresale failed");
    const evD = rcD.logs.map((l) => { try { return presaleFactory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "PresaleDeployed");
    state.legitToken = paramsA.token; state.legitClone = evD.args.clone;
    state.presaleWindow = { startTime: startA, endTime: endA };
    state.txs.createLegitToken2 = txC.hash; state.txs.deployLegitPresale2 = txD.hash;
    fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
    console.log("fresh presale:", state.legitToken, state.legitClone, "window", startA, endA);
    return;
  }
  if (now < state.presaleWindow.startTime) {
    console.log("window not open yet; opens", new Date(state.presaleWindow.startTime * 1000).toISOString());
    return;
  }
  if (bal < FUND) throw new Error("deployer underfunded for phase B: " + ethers.formatEther(bal));

  const buyerBal = await provider.getBalance(buyer.address);
  if (buyerBal < CONTRIBUTION) {
    const txF = await deployer.sendTransaction({ to: buyer.address, value: FUND - buyerBal });
    await txF.wait();
    state.txs.fundBuyer = txF.hash;
    console.log("funded buyer", txF.hash);
  }
  const clone = new ethers.Contract(state.legitClone, psArt.abi, buyer);
  // Repaired 2026-12-14 by liveness guard: PBPresale.contribute takes ONE
  // arg (bytes32[] proof) per src/PBPresale.sol:366 and the deployed ABI;
  // the old (ZeroHash, []) call threw ethers "no matching fragment" and
  // killed pair #48's orchestrator at 2026-12-14T14:38Z. contributions()
  // returns cumulative wei (uint256), token amount lives in entitlements(),
  // and the countable total is totalCountable() (not ...Raised()).
  const tx = await clone.contribute([], { value: CONTRIBUTION });
  const rc = await tx.wait();
  if (rc.status !== 1) throw new Error("contribute failed");
  state.txs.contribute = tx.hash;
  state.contributed = true;
  const entitlement = await clone.entitlements(buyer.address);
  console.log("contributed", tx.hash, "buyer tokenAmount:", entitlement.toString(), "countable:", (await clone.totalCountable()).toString());
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  console.log("PHASE B COMPLETE");
})().catch((e) => { console.error("PHASE B FAILED:", e.reason || e.message || e); process.exit(1); });
