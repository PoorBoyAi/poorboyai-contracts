// PBBatchSend — Base Sepolia proof (2026-12-06 wave).
// Deploys PBBatchSend + a house test token from the launch deployer,
// then runs ONE real multi-token batch (W0P + test token + a native ETH
// leg) to creator/cold and verifies every leg by balance reads
// before/after. Also static-calls an over-allowance batch to prove the
// all-or-nothing revert on-chain. Writes
// deployments/base-sepolia-batch-send.json. Testnet only — no mainnet
// path exists in this script.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-sepolia-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const SEPOLIA_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const W0P = "0x87aA2fC56AE766199338A1a0d1666A991E2774Ef";
const RECIPIENT = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad"; // creator/cold (house)
const OUT_PATH = path.join(__dirname, "..", "deployments", "base-sepolia-batch-send.json");

const WOP_LEG = ethers.parseEther("100");
const BTS_LEG = ethers.parseEther("250");
const ETH_LEG = ethers.parseEther("0.0002");

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function allowance(address,address) view returns (uint256)",
  "function symbol() view returns (string)",
];
const FACTORY_ABI = ["function buy(address tokenAddress, uint256 minTokensOut) payable"];

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const deployer = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (deployer.address !== EXPECTED_DEPLOYER) {
    throw new Error("deployer mismatch: " + deployer.address);
  }
  const startEth = await provider.getBalance(deployer.address);
  console.log("deployer", deployer.address, "ETH", ethers.formatEther(startEth));
  if (startEth < ethers.parseEther("0.002")) throw new Error("deployer ETH too low for the proof");

  const record = { chainId: 84532, deployer: deployer.address, recipient: RECIPIENT, txs: {} };
  // Resume support: a re-run reuses anything a previous partial run
  // already deployed/recorded instead of deploying duplicates.
  let prior = null;
  if (fs.existsSync(OUT_PATH)) {
    try { prior = JSON.parse(fs.readFileSync(OUT_PATH, "utf8")); } catch { prior = null; }
  }

  // 1. Deploy PBBatchSend (or reuse the recorded one).
  const bsArt = artifact("PBBatchSend", "PBBatchSend.sol");
  let batchAddr = prior && prior.batchSend;
  if (batchAddr) {
    record.batchSend = batchAddr;
    record.txs.deploy = prior.txs.deploy;
    console.log("reusing recorded PBBatchSend:", batchAddr);
  } else {
    const bsFactory = new ethers.ContractFactory(bsArt.abi, bsArt.bytecode, deployer);
    const deployed = await bsFactory.deploy();
    const deployTx = deployed.deploymentTransaction();
    await deployed.waitForDeployment();
    batchAddr = await deployed.getAddress();
    record.batchSend = batchAddr;
    record.txs.deploy = deployTx.hash;
    fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));
    console.log("PBBatchSend deployed:", batchAddr, deployTx.hash);
  }
  const batch = new ethers.Contract(batchAddr, bsArt.abi, deployer);

  // 2. Deploy the house test token and mint to the deployer (or reuse).
  const btArt = artifact("MockBatchToken", "mocks/MockBatchToken.sol");
  let btsAddr = prior && prior.testToken;
  let bts;
  if (btsAddr) {
    record.testToken = btsAddr;
    record.txs.testTokenDeploy = prior.txs.testTokenDeploy;
    record.txs.testTokenMint = prior.txs.testTokenMint;
    bts = new ethers.Contract(btsAddr, btArt.abi, deployer);
    console.log("reusing recorded test token:", btsAddr);
  } else {
    const btFactory = new ethers.ContractFactory(btArt.abi, btArt.bytecode, deployer);
    bts = await btFactory.deploy("Batch Test", "BTS");
    const btsDeployTx = bts.deploymentTransaction();
    await bts.waitForDeployment();
    btsAddr = await bts.getAddress();
    record.testToken = btsAddr;
    record.txs.testTokenDeploy = btsDeployTx.hash;
    const mintTx = await bts.mint(deployer.address, ethers.parseEther("1000000"));
    await mintTx.wait();
    record.txs.testTokenMint = mintTx.hash;
    fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));
    console.log("test token:", btsAddr, btsDeployTx.hash);
  }

  // 3. Make sure the deployer holds enough W0P; buy a little if not.
  const w0p = new ethers.Contract(W0P, ERC20_ABI, deployer);
  let w0pBal = await w0p.balanceOf(deployer.address);
  console.log("deployer W0P:", ethers.formatEther(w0pBal));
  if (w0pBal < WOP_LEG) {
    const factory = new ethers.Contract(SEPOLIA_FACTORY, FACTORY_ABI, deployer);
    const buyTx = await factory.buy(W0P, 0n, { value: ethers.parseEther("0.0005") });
    await buyTx.wait();
    record.txs.w0pTopupBuy = buyTx.hash;
    w0pBal = await w0p.balanceOf(deployer.address);
    console.log("topped up W0P via factory buy:", buyTx.hash, "balance now", ethers.formatEther(w0pBal));
    if (w0pBal < WOP_LEG) throw new Error("still not enough W0P after top-up buy");
  }

  // 4. Exact-amount approvals for the two ERC-20 legs.
  const ap1 = await w0p.approve(batchAddr, WOP_LEG);
  await ap1.wait();
  const ap2 = await bts.approve(batchAddr, BTS_LEG);
  await ap2.wait();
  record.txs.approveW0P = ap1.hash;
  record.txs.approveBTS = ap2.hash;

  // 5. Negative proof (static call, no gas): an over-allowance batch
  //    must revert — all-or-nothing on-chain.
  let negativeReverted = false;
  try {
    await batch.batchSend.staticCall(
      [{ token: W0P, to: RECIPIENT, amount: WOP_LEG * 10n }],
      { value: 0n },
    );
  } catch (e) {
    negativeReverted = true;
    console.log("negative static call reverted as required:", String(e.message || e).slice(0, 120));
  }
  if (!negativeReverted) throw new Error("over-allowance batch did NOT revert in static call");
  record.negativeStaticCallReverted = true;

  // 6. Balances before.
  const before = {
    recipientW0P: await w0p.balanceOf(RECIPIENT),
    recipientBTS: await bts.balanceOf(RECIPIENT),
    recipientETH: await provider.getBalance(RECIPIENT),
    senderW0P: await w0p.balanceOf(deployer.address),
    senderBTS: await bts.balanceOf(deployer.address),
  };

  // 7. The real batch: W0P + BTS + native ETH, one transaction.
  const legs = [
    { token: W0P, to: RECIPIENT, amount: WOP_LEG },
    { token: btsAddr, to: RECIPIENT, amount: BTS_LEG },
    { token: ethers.ZeroAddress, to: RECIPIENT, amount: ETH_LEG },
  ];
  const batchTx = await batch.batchSend(legs, { value: ETH_LEG });
  const receipt = await batchTx.wait();
  if (receipt.status !== 1) throw new Error("batch tx failed: " + batchTx.hash);
  record.txs.batchSend = batchTx.hash;
  record.batchBlock = receipt.blockNumber;
  console.log("batch sent:", batchTx.hash, "block", receipt.blockNumber);

  // 8. Verify every leg landed exactly, and the contract holds nothing.
  const after = {
    recipientW0P: await w0p.balanceOf(RECIPIENT),
    recipientBTS: await bts.balanceOf(RECIPIENT),
    recipientETH: await provider.getBalance(RECIPIENT),
    senderW0P: await w0p.balanceOf(deployer.address),
    senderBTS: await bts.balanceOf(deployer.address),
    contractW0P: await w0p.balanceOf(batchAddr),
    contractBTS: await bts.balanceOf(batchAddr),
    contractETH: await provider.getBalance(batchAddr),
  };
  const checks = {
    recipientW0PDelta: (after.recipientW0P - before.recipientW0P).toString(),
    recipientBTSDelta: (after.recipientBTS - before.recipientBTS).toString(),
    recipientETHDelta: (after.recipientETH - before.recipientETH).toString(),
    senderW0PDelta: (after.senderW0P - before.senderW0P).toString(),
    senderBTSDelta: (after.senderBTS - before.senderBTS).toString(),
  };
  record.checks = checks;
  const ok =
    after.recipientW0P - before.recipientW0P === WOP_LEG &&
    after.recipientBTS - before.recipientBTS === BTS_LEG &&
    after.recipientETH - before.recipientETH === ETH_LEG &&
    before.senderW0P - after.senderW0P === WOP_LEG &&
    before.senderBTS - after.senderBTS === BTS_LEG &&
    after.contractW0P === 0n && after.contractBTS === 0n && after.contractETH === 0n;
  record.allLegsVerified = ok;
  console.log("checks:", JSON.stringify(checks));
  console.log("contract holds: W0P", after.contractW0P.toString(), "BTS", after.contractBTS.toString(), "ETH", after.contractETH.toString());
  if (!ok) throw new Error("balance verification FAILED");

  record.deployerEthSpent = (startEth - (await provider.getBalance(deployer.address))).toString();
  fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));
  console.log("PROOF COMPLETE — record written to", OUT_PATH);
})().catch((e) => {
  console.error("PROOF FAILED:", e.message || e);
  process.exit(1);
});
