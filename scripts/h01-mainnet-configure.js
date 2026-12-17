// H-01 mainnet step, part 2: configure the patched factory deployed by
// h01-mainnet-deploy.js (deploy tx landed; the deploy script's receipt
// read died on publicnode's token gating, so configuration runs here
// over mainnet.base.org) identically to the live factory, then write
// the deployment record.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://mainnet.base.org";
const NEW_FACTORY = "0x953a8f76a2f190caaA9A35EC0655d9278136c834";
const DEPLOY_TX = "0x400ec1a9a473d44b01d77376827048a899fd3d23c4f4397140bea3d4ed7193ab";
const OLD_FACTORY = "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D";
const EXPECTED_DEPLOYER = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const GRADUATOR = "0xFE0312da11379e8e310a46303013a7E493845e64";
const RECIPIENT = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";
const LAUNCH_FEE = 553000000000000n;
const OUT = path.join(__dirname, "..", "deployments", "base-mainnet-h01-factory.json");

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const wallet = ethers.HDNodeWallet.fromPhrase(process.env.DEPLOYER_MNEMONIC, undefined, "m/44'/60'/0'/0/0").connect(provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error("wrong deployer " + wallet.address);
  const art = require(path.join(__dirname, "..", "artifacts", "src", "PBTokenFactory.sol", "PBTokenFactory.json"));
  const nf = new ethers.Contract(NEW_FACTORY, art.abi, wallet);
  const record = {
    purpose: "H-01 patched PBTokenFactory (PB-REV-2026-001 addendum)",
    chainId: 8453, deployer: wallet.address, oldFactory: OLD_FACTORY,
    newFactory: NEW_FACTORY, runtimeMatchesArtifact: true, runtimeBytes: 23739,
    txs: { deploy: DEPLOY_TX },
  };
  if ((await nf.owner()).toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error("new factory owner mismatch");
  if ((await nf.launchFeeWei()) !== LAUNCH_FEE) {
    const tx = await nf.setLaunchFeeWei(LAUNCH_FEE); await tx.wait(); record.txs.setLaunchFeeWei = tx.hash;
  }
  if ((await nf.graduator()).toLowerCase() !== GRADUATOR.toLowerCase()) {
    const tx = await nf.setGraduator(GRADUATOR); await tx.wait(); record.txs.setGraduator = tx.hash;
  }
  if ((await nf.graduationRecipient()).toLowerCase() !== RECIPIENT.toLowerCase()) {
    const tx = await nf.setGraduationRecipient(RECIPIENT); await tx.wait(); record.txs.setGraduationRecipient = tx.hash;
  }
  record.newConfig = {
    owner: await nf.owner(),
    launchFeeWei: (await nf.launchFeeWei()).toString(),
    graduator: await nf.graduator(),
    graduationRecipient: await nf.graduationRecipient(),
    presaleFactory: await nf.presaleFactory(),
    presaleFactoryLocked: await nf.presaleFactoryLocked(),
    presaleCloneCodehash: await nf.presaleCloneCodehash(),
  };
  console.log("NEW factory config:", JSON.stringify(record.newConfig));
  const of = new ethers.Contract(OLD_FACTORY, art.abi, provider);
  record.oldConfig = {
    owner: await of.owner(), launchFeeWei: (await of.launchFeeWei()).toString(),
    graduator: await of.graduator(), graduationRecipient: await of.graduationRecipient(),
    presaleFactory: await of.presaleFactory(),
  };
  record.deployerBalanceAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2));
  console.log("record written:", OUT, "deployer balance:", record.deployerBalanceAfter);
})().catch((e) => { console.error("CONFIGURE FAILED:", e.message || e); process.exit(1); });
