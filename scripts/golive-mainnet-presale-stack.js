// GO-LIVE WAVE 2026-12-07 — deploy the presale stack on Base MAINNET
// (deploy ONLY; this script never arms anything):
//   1. PBPresale (implementation) — same artifact that runs the Sepolia
//      lifecycle proof (Sepolia impl 0x14D0ecf6b464532F5ED7Cd069c55313863B3a9D6).
//   2. PBPresaleFactory(implementation, tokenFactory 0x953a…c834).
// Deployer: creator/cold (mnemonic in contracts/.env.launch — the lane
// that deployed/configured the mainnet token factory and owns it).
// After deployment, verifies the mainnet implementation runtime is
// BYTE-IDENTICAL to the Sepolia implementation runtime (the genuine
// implementation, chain-independent) and computes the D-L1 EIP-1167
// clone codehash for the arming step. Arming (setPresaleFactory +
// setPresaleCloneCodehash on the token factory) is a SEPARATE script
// (golive-mainnet-presale-arm.js) gated on the Sepolia lifecycle
// receipts — this script leaves the token factory untouched and
// asserts presaleFactory still reads 0 at the end.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const SEPOLIA_RPC = "https://base-sepolia-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const TOKEN_FACTORY = "0x953a8f76a2f190caaA9A35EC0655d9278136c834";
const SEPOLIA_IMPL = "0x14D0ecf6b464532F5ED7Cd069c55313863B3a9D6";
const OUT = path.join(__dirname, "..", "deployments", "base-mainnet-presale-stack.json");

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);
  const mnemonic = process.env.DEPLOYER_MNEMONIC;
  if (!mnemonic) throw new Error("DEPLOYER_MNEMONIC missing");
  const raw = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0").connect(provider);
  if (raw.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error("derived " + raw.address + " != creator/cold");
  const deployer = new ethers.NonceManager(raw);
  const bal = await provider.getBalance(raw.address);
  console.log("deployer", raw.address, "balance", ethers.formatEther(bal));
  if (bal < ethers.parseEther("0.0002")) throw new Error("balance too low for safe deploy");

  const tfArt = artifact("PBTokenFactory", "PBTokenFactory.sol");
  const tf = new ethers.Contract(TOKEN_FACTORY, tfArt.abi, provider);
  const pfBefore = await tf.presaleFactory();
  const chBefore = await tf.presaleCloneCodehash();
  console.log("token factory presaleFactory before:", pfBefore, "codehash:", chBefore);
  if (pfBefore !== ethers.ZeroAddress) throw new Error("presaleFactory already set — arming state unexpected");

  // 1. PBPresale implementation
  const psArt = artifact("PBPresale", "PBPresale.sol");
  const psFactory = new ethers.ContractFactory(psArt.abi, psArt.bytecode, deployer);
  const impl = await psFactory.deploy();
  const implTx = impl.deploymentTransaction();
  await impl.waitForDeployment();
  const implAddr = await impl.getAddress();
  const implRc = await provider.getTransactionReceipt(implTx.hash);
  if (implRc.status !== 1) throw new Error("impl deploy receipt failed");
  console.log("PBPresale impl:", implAddr, "tx", implTx.hash);

  // Byte-identity vs the Sepolia-proven implementation.
  const sepProvider = new ethers.JsonRpcProvider(SEPOLIA_RPC);
  const sepCode = await sepProvider.getCode(SEPOLIA_IMPL);
  const mainCode = await provider.getCode(implAddr);
  const identical = sepCode.toLowerCase() === mainCode.toLowerCase();
  console.log("runtime byte-identical to Sepolia impl:", identical, "bytes:", (mainCode.length - 2) / 2);
  if (!identical) throw new Error("mainnet impl runtime differs from Sepolia-proven impl");

  // 2. PBPresaleFactory(impl, tokenFactory)
  const pfArt = artifact("PBPresaleFactory", "PBPresaleFactory.sol");
  const pfFactory = new ethers.ContractFactory(pfArt.abi, pfArt.bytecode, deployer);
  const pf = await pfFactory.deploy(implAddr, TOKEN_FACTORY);
  const pfTx = pf.deploymentTransaction();
  await pf.waitForDeployment();
  const pfAddr = await pf.getAddress();
  const pfRc = await provider.getTransactionReceipt(pfTx.hash);
  if (pfRc.status !== 1) throw new Error("presaleFactory deploy receipt failed");
  console.log("PBPresaleFactory:", pfAddr, "tx", pfTx.hash);

  const pfRead = new ethers.Contract(pfAddr, pfArt.abi, provider);
  const implRead = await pfRead.presaleImplementation();
  const tfRead = await pfRead.tokenFactory();
  if (implRead.toLowerCase() !== implAddr.toLowerCase()) throw new Error("presaleImplementation read-back mismatch");
  if (tfRead.toLowerCase() !== TOKEN_FACTORY.toLowerCase()) throw new Error("tokenFactory read-back mismatch");

  // D-L1: clone codehash = keccak256(0x363d3d373d3d3d363d73 ++ impl ++ 0x5af43d82803e903d91602b57fd5bf3)
  const cloneRuntime = "0x363d3d373d3d3d363d73" + implAddr.replace(/^0x/, "").toLowerCase() + "5af43d82803e903d91602b57fd5bf3";
  const cloneCodehash = ethers.keccak256(cloneRuntime);
  console.log("D-L1 clone codehash:", cloneCodehash);

  // Token factory must STILL be unarmed — this script never arms.
  const pfAfter = await tf.presaleFactory();
  const chAfter = await tf.presaleCloneCodehash();
  if (pfAfter !== ethers.ZeroAddress || chAfter !== ethers.ZeroHash) throw new Error("token factory arming state changed!");

  const rec = {
    chainId: 8453, deployer: raw.address, tokenFactory: TOKEN_FACTORY,
    presaleImplementation: implAddr, presaleFactory: pfAddr,
    txs: { deployPresaleImpl: implTx.hash, deployPresaleFactory: pfTx.hash },
    implRuntimeBytes: (mainCode.length - 2) / 2,
    implRuntimeIdenticalToSepolia: identical, sepoliaImpl: SEPOLIA_IMPL,
    cloneCodehash, armed: false,
  };
  fs.writeFileSync(OUT, JSON.stringify(rec, null, 2));
  console.log(JSON.stringify(rec));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
