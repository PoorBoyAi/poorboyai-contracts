// H-01 Sepolia rehearsal — PHASE C (finalize + buyer claim).
// After the presale window closes with the soft cap met: finalize from the
// creator, then the buyer claims; asserts the buyer's claimed token amount
// equals the contribution's recorded tokenAmount EXACTLY (claims intact —
// the H-01 harm was claims being capped/bricked by an oversold tranche).
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-sepolia-rpc.publicnode.com";
const STATE_PATH = path.join(__dirname, "..", "state", "h01-rehearsal-state.json");
const BUYER_KEY_PATH = path.join(__dirname, "..", "state", "h01-buyer.key");
function artifact(name, file) { return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json")); }

(async () => {
  const state = JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
  if (!state.contributed) throw new Error("phase B has not contributed");
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const buyer = new ethers.Wallet(fs.readFileSync(BUYER_KEY_PATH, "utf8").trim(), provider);
  const now = (await provider.getBlock("latest")).timestamp;
  if (now <= state.presaleWindow.endTime) { console.log("window still open; ends", new Date(state.presaleWindow.endTime * 1000).toISOString()); return; }

  const psArt = artifact("PBPresale", "PBPresale.sol");
  const vfArt = artifact("PBTokenFactoryVariant", "PBTokenFactoryVariant.sol");
  const tokArt = artifact("PBToken", "PBToken.sol");
  const clone = new ethers.Contract(state.legitClone, psArt.abi, deployer);
  const variant = new ethers.Contract(state.variantFactory, vfArt.abi, provider);
  const token = new ethers.Contract(state.legitToken, tokArt.abi, provider);

  // Repaired 2026-12-14 by liveness guard: contributions() returns
  // cumulative wei (uint256), not a struct; the recorded token amount is
  // entitlements(buyer) and the claimed flag is claimed(buyer).
  const entitlement = await clone.entitlements(buyer.address);
  console.log("buyer recorded tokenAmount:", entitlement.toString(), "claimed flag:", await clone.claimed(buyer.address));

  if (!state.finalized) {
    const txF = await clone.finalize();
    const rcF = await txF.wait();
    if (rcF.status !== 1) throw new Error("finalize failed");
    state.txs.finalize = txF.hash;
    state.finalized = true;
    console.log("finalized", txF.hash);
  }
  const info = await variant.tokens(state.legitToken);
  console.log("factory: presaleResolved", info.presaleResolved, "presaleSold", info.presaleSold.toString(), "ethReserve", ethers.formatEther(info.ethReserve));
  if (!info.presaleResolved) throw new Error("factory does not read presaleResolved");

  const balBefore = await token.balanceOf(buyer.address);
  const cloneBuyer = new ethers.Contract(state.legitClone, psArt.abi, buyer);
  const txC = await cloneBuyer.claim();
  const rcC = await txC.wait();
  if (rcC.status !== 1) throw new Error("claim failed");
  state.txs.claim = txC.hash;
  const balAfter = await token.balanceOf(buyer.address);
  console.log("claimed", txC.hash, "buyer token balance delta:", (balAfter - balBefore).toString());
  if (balAfter - balBefore !== entitlement) throw new Error("CLAIM MISMATCH: claimed != recorded tokenAmount");
  state.claimed = true;
  state.phaseCComplete = true;
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
  console.log("PHASE C COMPLETE — buyer claims intact, exact amount");
})().catch((e) => { console.error("PHASE C FAILED:", e.reason || e.message || e); process.exit(1); });
