// H-01 repoint proof coin: create a clearly-named proof coin on the NEW
// patched mainnet factory from creator/cold (paying the exact launch
// fee), then a small buy. Listing + W5 stamp must then happen through
// the production indexer path (confirmCoin) — verified separately.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://mainnet.base.org";
const NEW_FACTORY = "0x953a8f76a2f190caaA9A35EC0655d9278136c834";
const FEE = 553000000000000n;

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet = ethers.HDNodeWallet.fromPhrase(process.env.DEPLOYER_MNEMONIC, undefined, "m/44'/60'/0'/0/0").connect(provider);
  const art = require(path.join(__dirname, "..", "artifacts", "src", "PBTokenFactory.sol", "PBTokenFactory.json"));
  const factory = new ethers.Contract(NEW_FACTORY, art.abi, wallet);
  if ((await factory.launchFeeWei()) !== FEE) throw new Error("fee drifted");
  const tx = await factory.createToken(
    "H01 Factory Proof", "H01FP",
    "Proof coin for the H-01 patched LaunchPad factory (PB-REV-2026-001 addendum) — created on the new factory after the 2026-12-06 repoint.",
    "", "", "", "", { value: FEE }
  );
  const rc = await tx.wait();
  if (rc.status !== 1) throw new Error("create failed");
  const ev = rc.logs.map((l) => { try { return factory.interface.parseLog(l); } catch { return null; } }).find((e) => e && e.name === "TokenCreated");
  const token = ev.args.tokenAddress;
  console.log("proof token:", token, "create tx:", tx.hash);
  const txBuy = await factory.buy(token, 0, { value: ethers.parseEther("0.001") });
  const rcBuy = await txBuy.wait();
  if (rcBuy.status !== 1) throw new Error("buy failed");
  console.log("buy tx:", txBuy.hash);
  const info = await factory.tokens(token);
  console.log("new-factory reserve:", ethers.formatEther(info.ethReserve), "factory() of token:",
    await new ethers.Contract(token, require(path.join(__dirname, "..", "artifacts", "src", "PBToken.sol", "PBToken.json")).abi, provider).factory());
  const out = { token, createTx: tx.hash, buyTx: txBuy.hash, factory: NEW_FACTORY };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-mainnet-h01-proof-coin.json"), JSON.stringify(out, null, 2));
  console.log("record written");
})().catch((e) => { console.error("PROOF COIN FAILED:", e.message || e); process.exit(1); });
