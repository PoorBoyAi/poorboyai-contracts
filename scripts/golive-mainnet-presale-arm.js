// GO-LIVE WAVE 2026-12-07 — ARM presales on the mainnet patched factory
// 0x953a8f76a2f190caaA9A35EC0655d9278136c834. Rowdy's order ("Arm them").
//
// HARD GATES — this script REFUSES to arm unless ALL hold:
//   (a) The Sepolia presale lifecycle is closed: contracts/state/
//       h01-rehearsal-state.json has phaseCComplete=true, and the
//       contribute / finalize / claim receipts verify status 1 on
//       Base Sepolia RIGHT NOW (re-read here, not trusted from files).
//   (b) D-L1: the codehash recomputed from the LIVE mainnet
//       PBPresaleFactory.presaleImplementation() read equals the value
//       recorded at stack deploy (deployments/base-mainnet-presale-stack.json).
// Then, from creator/cold (the token factory owner):
//   setPresaleFactory(0x99C5f7BFA6951EdcCaFdc35CF3f2d9b355EDDE2A)
//   setPresaleCloneCodehash(<D-L1 hash>)
// and verifies: both read back exactly, presaleFactoryLocked still
// false (no registration yet), and an eth_call probe of
// registerPresale from the presaleFactory address against H01FP (a
// real new-factory token with no presale declared) reverts with
// "PBTokenFactory: no presale declared" — proving the registration
// path is live and its gates execute in order. (The codehash gate
// itself was exercised end-to-end on the byte-identical Sepolia
// stack in rehearsal round 2, addendum §4.)
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const SEPOLIA_RPC = "https://base-sepolia-rpc.publicnode.com";
const TOKEN_FACTORY = "0x953a8f76a2f190caaA9A35EC0655d9278136c834";
const H01FP = "0xdE7d4A7cb3a9E1d85B7CB0078F2Bab3Bb6FebDB0";
const EXPECTED_OWNER = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}

(async () => {
  // ── Gate (a): Sepolia lifecycle receipts, re-verified live ──────────
  const state = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "state", "h01-rehearsal-state.json"), "utf8"));
  if (!state.phaseCComplete) throw new Error("GATE A: Sepolia lifecycle not complete (phaseCComplete != true)");
  const sep = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  for (const k of ["contribute", "finalize", "claim"]) {
    const tx = state.txs?.[k];
    if (!tx) throw new Error("GATE A: missing Sepolia tx " + k);
    const rc = await sep.getTransactionReceipt(tx);
    if (!rc || rc.status !== 1) throw new Error(`GATE A: Sepolia ${k} receipt not status 1 (${tx})`);
    console.log(`gate (a) ${k}: ${tx} status 1 OK`);
  }

  const stack = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "base-mainnet-presale-stack.json"), "utf8"));
  const PRESALE_FACTORY = stack.presaleFactory;

  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);
  const mnemonic = process.env.DEPLOYER_MNEMONIC;
  if (!mnemonic) throw new Error("DEPLOYER_MNEMONIC missing");
  const raw = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0").connect(provider);
  if (raw.address.toLowerCase() !== EXPECTED_OWNER.toLowerCase()) throw new Error("derived " + raw.address + " != creator/cold");
  const owner = new ethers.NonceManager(raw);

  const tfArt = artifact("PBTokenFactory", "PBTokenFactory.sol");
  const pfArt = artifact("PBPresaleFactory", "PBPresaleFactory.sol");
  const tf = new ethers.Contract(TOKEN_FACTORY, tfArt.abi, provider);
  if ((await tf.owner()).toLowerCase() !== raw.address.toLowerCase()) throw new Error("token factory owner mismatch");
  if ((await tf.presaleFactory()) !== ethers.ZeroAddress) throw new Error("presaleFactory already set");
  if ((await tf.presaleCloneCodehash()) !== ethers.ZeroHash) throw new Error("presaleCloneCodehash already set");
  if (await tf.presaleFactoryLocked()) throw new Error("presaleFactoryLocked already true");

  // ── Gate (b): D-L1 recomputed from the live presale factory ─────────
  const pf = new ethers.Contract(PRESALE_FACTORY, pfArt.abi, provider);
  const impl = await pf.presaleImplementation();
  if (impl.toLowerCase() !== stack.presaleImplementation.toLowerCase()) throw new Error("GATE B: presaleImplementation drift");
  if ((await pf.tokenFactory()).toLowerCase() !== TOKEN_FACTORY.toLowerCase()) throw new Error("GATE B: presale factory points at wrong token factory");
  const cloneRuntime = "0x363d3d373d3d3d363d73" + impl.replace(/^0x/, "").toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  const codehash = ethers.keccak256(cloneRuntime);
  if (codehash !== stack.cloneCodehash) throw new Error(`GATE B: D-L1 mismatch ${codehash} != ${stack.cloneCodehash}`);
  console.log("gate (b) D-L1 codehash verified:", codehash);

  // ── Arm ──────────────────────────────────────────────────────────────
  const tfW = new ethers.Contract(TOKEN_FACTORY, tfArt.abi, owner);
  const tx1 = await tfW.setPresaleFactory(PRESALE_FACTORY);
  const rc1 = await tx1.wait();
  if (rc1.status !== 1) throw new Error("setPresaleFactory failed");
  console.log("setPresaleFactory:", tx1.hash);
  const tx2 = await tfW.setPresaleCloneCodehash(codehash);
  const rc2 = await tx2.wait();
  if (rc2.status !== 1) throw new Error("setPresaleCloneCodehash failed");
  console.log("setPresaleCloneCodehash:", tx2.hash);

  // ── Verify: read-backs + gate probe ──────────────────────────────────
  const rbFactory = await tf.presaleFactory();
  const rbHash = await tf.presaleCloneCodehash();
  const rbLocked = await tf.presaleFactoryLocked();
  if (rbFactory.toLowerCase() !== PRESALE_FACTORY.toLowerCase()) throw new Error("read-back presaleFactory mismatch");
  if (rbHash !== codehash) throw new Error("read-back codehash mismatch");
  if (rbLocked) throw new Error("presaleFactoryLocked unexpectedly true");
  console.log("read-backs OK: presaleFactory", rbFactory, "codehash", rbHash, "locked", rbLocked);

  const iface = new ethers.Interface(tfArt.abi);
  const data = iface.encodeFunctionData("registerPresale", [H01FP, ethers.ZeroAddress]);
  let probe = null;
  try {
    await provider.call({ from: PRESALE_FACTORY, to: TOKEN_FACTORY, data });
    probe = "NO_REVERT — unexpected";
  } catch (e) {
    probe = (e.reason || e.message || "").toString().slice(0, 200);
  }
  console.log("registerPresale probe (from presaleFactory, plain token):", probe);
  if (!probe.includes("no presale declared")) throw new Error("probe did not hit the expected gate: " + probe);

  const rec = {
    armed: true, armedAt: new Date().toISOString(), tokenFactory: TOKEN_FACTORY,
    presaleFactory: PRESALE_FACTORY, presaleImplementation: impl, cloneCodehash: codehash,
    txs: { setPresaleFactory: tx1.hash, setPresaleCloneCodehash: tx2.hash },
    sepoliaLifecycle: { contribute: state.txs.contribute, finalize: state.txs.finalize, claim: state.txs.claim },
    probe,
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-mainnet-presale-armed.json"), JSON.stringify(rec, null, 2));
  console.log(JSON.stringify(rec));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
