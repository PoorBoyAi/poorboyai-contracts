// GO-LIVE WAVE 2026-12-07 (Rowdy's order ~16:31 PT: "Arm them") —
// Base MAINNET deploys from the house deployer (0xAD7A…, DEPLOYER_PRIVATE_KEY
// in contracts/.env — the same lane that ran the Sepolia proofs):
//   1. PBBatchSend — no constructor args. Deploy + verify only; NO batch
//      is ever sent by this script.
//   2. PBStakingVault — stake $PBLP, reward USDC, 30-day lock (2,592,000 s),
//      launch caps per STAKING-DESIGN §4 (100k per-wallet / 1M total).
// Inversion gates run BEFORE any broadcast: chain id, deployer identity,
// token contracts exist on-chain, gas estimated and balance >= 3x cost,
// artifact source hash for the vault == audited snapshot 8245879d…b13783.
// Records: deployments/base-mainnet-batch-send.json,
//          deployments/base-mainnet-staking.json (written incrementally).
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const LOCK = 2592000n; // 30 days
const PER_WALLET_CAP = 100000n * 10n ** 18n;
const TOTAL_CAP = 1000000n * 10n ** 18n;
const AUDITED_STAKING_SHA256 = "8245879d6c2eb20428f7b4a19463446be92f16581511f6492a104ae751b13783";

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}
function save(file, rec) {
  fs.writeFileSync(path.join(__dirname, "..", "deployments", file), JSON.stringify(rec, null, 2));
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);

  const raw = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (raw.address !== EXPECTED_DEPLOYER) throw new Error("deployer mismatch: " + raw.address);
  const deployer = new ethers.NonceManager(raw);
  const bal = await provider.getBalance(raw.address);
  console.log("deployer", raw.address, "balance", ethers.formatEther(bal), "ETH");

  // Gate: audited source hash.
  const srcHash = crypto.createHash("sha256")
    .update(fs.readFileSync(path.join(__dirname, "..", "src", "PBStakingVault.sol")))
    .digest("hex");
  if (srcHash !== AUDITED_STAKING_SHA256) throw new Error("staking source hash drift: " + srcHash);
  console.log("staking source sha256 == audited snapshot OK");

  // Gate: both tokens exist on mainnet.
  for (const [label, addr] of [["PBLP", PBLP], ["USDC", USDC]]) {
    const code = await provider.getCode(addr);
    if (code === "0x") throw new Error(label + " has no code at " + addr);
  }
  console.log("token contracts present on mainnet OK");

  const bsArt = artifact("PBBatchSend", "PBBatchSend.sol");
  const svArt = artifact("PBStakingVault", "PBStakingVault.sol");
  const bsFactory = new ethers.ContractFactory(bsArt.abi, bsArt.bytecode, deployer);
  const svFactory = new ethers.ContractFactory(svArt.abi, svArt.bytecode, deployer);

  // Gate: gas estimate for both creations, balance >= 3x total.
  const fee = await provider.getFeeData();
  const gasPrice = fee.maxFeePerGas ?? fee.gasPrice;
  const estBS = await provider.estimateGas({ from: raw.address, data: bsFactory.getDeployTransaction().data });
  const estSV = await provider.estimateGas({
    from: raw.address,
    data: (await svFactory.getDeployTransaction(PBLP, USDC, LOCK, PER_WALLET_CAP, TOTAL_CAP)).data,
  });
  const estCost = (estBS + estSV) * gasPrice;
  console.log("est gas batchSend", estBS.toString(), "stakingVault", estSV.toString(),
    "gasPrice(wei)", gasPrice.toString(), "est total cost", ethers.formatEther(estCost), "ETH");
  if (bal < estCost * 3n) throw new Error("balance < 3x estimated deploy cost");

  // ── 1. PBBatchSend ────────────────────────────────────────────────────
  const bsRec = { chainId: 8453, deployer: raw.address, txs: {}, note: "Deploy + verify only. No batch sent." };
  const bs = await bsFactory.deploy();
  const bsTx = bs.deploymentTransaction();
  await bs.waitForDeployment();
  const bsAddr = await bs.getAddress();
  const bsRc = await provider.getTransactionReceipt(bsTx.hash);
  if (bsRc.status !== 1) throw new Error("batchSend deploy receipt failed");
  bsRec.batchSend = bsAddr;
  bsRec.txs.deploy = bsTx.hash;
  bsRec.deployBlock = bsRc.blockNumber;
  const bsCode = await provider.getCode(bsAddr);
  if (bsCode.toLowerCase() !== bsArt.deployedBytecode.toLowerCase()) {
    throw new Error("batchSend runtime != artifact deployedBytecode");
  }
  bsRec.runtimeMatchesArtifact = true;
  save("base-mainnet-batch-send.json", bsRec);
  console.log("PBBatchSend deployed:", bsAddr, "tx", bsTx.hash, "runtime == artifact OK");

  // ── 2. PBStakingVault ─────────────────────────────────────────────────
  const svRec = {
    chainId: 8453, deployer: raw.address, txs: {},
    stakeToken: PBLP, rewardToken: USDC, lockDuration: LOCK.toString(),
    perWalletCap: PER_WALLET_CAP.toString(), totalCap: TOTAL_CAP.toString(),
  };
  const sv = await svFactory.deploy(PBLP, USDC, LOCK, PER_WALLET_CAP, TOTAL_CAP);
  const svTx = sv.deploymentTransaction();
  await sv.waitForDeployment();
  const svAddr = await sv.getAddress();
  const svRc = await provider.getTransactionReceipt(svTx.hash);
  if (svRc.status !== 1) throw new Error("stakingVault deploy receipt failed");
  svRec.vault = svAddr;
  svRec.txs.deploy = svTx.hash;
  svRec.deployBlock = svRc.blockNumber;
  save("base-mainnet-staking.json", svRec);

  // Read-back verification (fresh contract instance, provider-only).
  const vault = new ethers.Contract(svAddr, svArt.abi, provider);
  const rb = {
    stakeToken: await vault.stakeToken(),
    rewardToken: await vault.rewardToken(),
    lockDuration: (await vault.lockDuration()).toString(),
    perWalletCap: (await vault.perWalletCap()).toString(),
    totalCap: (await vault.totalCap()).toString(),
    owner: await vault.owner(),
    totalStaked: (await vault.totalStaked()).toString(),
    stakesPaused: await vault.stakesPaused(),
  };
  console.log("vault read-back:", JSON.stringify(rb));
  if (rb.stakeToken.toLowerCase() !== PBLP.toLowerCase()) throw new Error("stakeToken mismatch");
  if (rb.rewardToken.toLowerCase() !== USDC.toLowerCase()) throw new Error("rewardToken mismatch");
  if (rb.lockDuration !== "2592000") throw new Error("lockDuration != 2592000: " + rb.lockDuration);
  if (rb.perWalletCap !== PER_WALLET_CAP.toString()) throw new Error("perWalletCap mismatch");
  if (rb.totalCap !== TOTAL_CAP.toString()) throw new Error("totalCap mismatch");
  if (rb.owner.toLowerCase() !== raw.address.toLowerCase()) throw new Error("owner mismatch");
  if (rb.totalStaked !== "0") throw new Error("totalStaked not 0");
  const svCode = await provider.getCode(svAddr);
  const svCodeBytes = (svCode.length - 2) / 2;
  const artBytes = (svArt.deployedBytecode.length - 2) / 2;
  if (svCodeBytes !== artBytes) throw new Error(`vault runtime size ${svCodeBytes} != artifact ${artBytes}`);
  svRec.readBack = rb;
  svRec.runtimeBytes = svCodeBytes;
  svRec.verified = true;
  save("base-mainnet-staking.json", svRec);
  console.log("PBStakingVault deployed:", svAddr, "tx", svTx.hash, "read-back verified OK");

  const balAfter = await provider.getBalance(raw.address);
  console.log("deployer balance after:", ethers.formatEther(balAfter), "ETH; spent",
    ethers.formatEther(bal - balAfter), "ETH");
  console.log(JSON.stringify({ batchSend: bsAddr, batchSendTx: bsTx.hash, stakingVault: svAddr, stakingTx: svTx.hash }));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
