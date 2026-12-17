// H-01 mainnet step: deploy the PATCHED PBTokenFactory on Base mainnet from
// creator/cold (mnemonic index 0 in contracts/.env.launch — the same lane
// that deployed/configured the live factory) and configure it identically
// to the live factory:
//   launchFeeWei        553000000000000 (unchanged — no economics change)
//   graduator           0xFE0312da11379e8e310a46303013a7E493845e64
//   graduationRecipient 0x5f4c52E1502166674C421b3220C80F4fCd0979D7
//   presaleFactory      LEFT UNSET (0) — identical posture to the live
//                       factory; presale arming stays gated on the Sepolia
//                       finalize leg + Rowdy's word.
// Verifies: deployer address, old-factory config read live for comparison,
// new factory runtime == locally compiled patched artifact bytecode.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const OLD_FACTORY = "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D";
const GRADUATOR = "0xFE0312da11379e8e310a46303013a7E493845e64";
const RECIPIENT = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";
const LAUNCH_FEE = 553000000000000n;
const OUT = path.join(__dirname, "..", "deployments", "base-mainnet-h01-factory.json");

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);
  const mnemonic = process.env.DEPLOYER_MNEMONIC;
  if (!mnemonic) throw new Error("DEPLOYER_MNEMONIC missing");
  const wallet = ethers.HDNodeWallet.fromPhrase(mnemonic, undefined, "m/44'/60'/0'/0/0").connect(provider);
  if (wallet.address.toLowerCase() !== EXPECTED_DEPLOYER) throw new Error("derived " + wallet.address + " != creator/cold");
  const bal = await provider.getBalance(wallet.address);
  console.log("deployer", wallet.address, "balance", ethers.formatEther(bal));
  if (bal < ethers.parseEther("0.002")) throw new Error("balance too low for safe deploy");

  const art = require(path.join(__dirname, "..", "artifacts", "src", "PBTokenFactory.sol", "PBTokenFactory.json"));
  const factory = new ethers.Contract(OLD_FACTORY, art.abi, provider);
  const oldCfg = {
    owner: await factory.owner(),
    launchFeeWei: (await factory.launchFeeWei()).toString(),
    graduator: await factory.graduator(),
    graduationRecipient: await factory.graduationRecipient(),
    presaleFactory: await factory.presaleFactory(),
  };
  console.log("OLD factory config:", JSON.stringify(oldCfg));
  if (oldCfg.owner.toLowerCase() !== EXPECTED_DEPLOYER) throw new Error("old factory owner is not creator/cold");
  if (oldCfg.launchFeeWei !== LAUNCH_FEE.toString()) throw new Error("old launchFeeWei drifted: " + oldCfg.launchFeeWei);
  if (oldCfg.graduator.toLowerCase() !== GRADUATOR.toLowerCase()) throw new Error("old graduator drifted");
  if (oldCfg.graduationRecipient.toLowerCase() !== RECIPIENT.toLowerCase()) throw new Error("old recipient drifted");
  if (oldCfg.presaleFactory !== ethers.ZeroAddress) throw new Error("old presaleFactory unexpectedly set: " + oldCfg.presaleFactory);

  const record = { purpose: "H-01 patched PBTokenFactory (PB-REV-2026-001 addendum)", chainId: 8453, deployer: wallet.address, oldFactory: OLD_FACTORY, oldConfig: oldCfg, txs: {} };

  const deployed = await new ethers.ContractFactory(art.abi, art.bytecode, wallet).deploy();
  await deployed.waitForDeployment();
  const newFactory = await deployed.getAddress();
  record.newFactory = newFactory;
  record.txs.deploy = deployed.deploymentTransaction().hash;
  console.log("NEW factory:", newFactory, record.txs.deploy);

  // runtime bytecode == compiled patched artifact (no immutables in this contract)
  const onchain = await provider.getCode(newFactory);
  const expected = art.deployedBytecode;
  record.runtimeMatchesArtifact = onchain.toLowerCase() === expected.toLowerCase();
  console.log("runtime matches patched artifact:", record.runtimeMatchesArtifact, "bytes", (onchain.length - 2) / 2);
  if (!record.runtimeMatchesArtifact) throw new Error("runtime bytecode mismatch vs patched artifact");

  const nf = new ethers.Contract(newFactory, art.abi, wallet);
  const tx1 = await nf.setLaunchFeeWei(LAUNCH_FEE); await tx1.wait(); record.txs.setLaunchFeeWei = tx1.hash;
  const tx2 = await nf.setGraduator(GRADUATOR); await tx2.wait(); record.txs.setGraduator = tx2.hash;
  const tx3 = await nf.setGraduationRecipient(RECIPIENT); await tx3.wait(); record.txs.setGraduationRecipient = tx3.hash;
  console.log("configured:", record.txs.setLaunchFeeWei, record.txs.setGraduator, record.txs.setGraduationRecipient);

  record.newConfig = {
    owner: await nf.owner(),
    launchFeeWei: (await nf.launchFeeWei()).toString(),
    graduator: await nf.graduator(),
    graduationRecipient: await nf.graduationRecipient(),
    presaleFactory: await nf.presaleFactory(),
    presaleFactoryLocked: await nf.presaleFactoryLocked(),
  };
  console.log("NEW factory config:", JSON.stringify(record.newConfig));
  record.deployerBalanceAfter = ethers.formatEther(await provider.getBalance(wallet.address));
  fs.writeFileSync(OUT, JSON.stringify(record, null, 2));
  console.log("record written:", OUT, "deployer balance after:", record.deployerBalanceAfter);
})().catch((e) => { console.error("MAINNET DEPLOY FAILED:", e.message || e); process.exit(1); });
