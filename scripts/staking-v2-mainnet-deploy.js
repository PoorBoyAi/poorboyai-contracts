// PBStakingVaultV2 — Base MAINNET deploy (2026-12-07 wave).
// ALREADY RUN 2026-12-07: vault 0x10a455D461867357c30b73332839c385995eDEB3,
// deploy tx 0xc9c2df5a81255d8e899188b50bf2d4f730e03829b44a553d8a75074cb118e591.
// The broadcast succeeded; this script then FATAL'd at its naive
// runtime == deployedBytecode check, which cannot hold for a contract
// with immutables. Completion + the correct immutable-aware runtime
// verification live in staking-v2-mainnet-verify.js (record completed,
// verified: true). DO NOT RE-RUN this script — it would deploy a
// duplicate vault. The guard below refuses while a completed record
// exists.
// Deploys ONLY the V2 staking vault (which deploys its stPBLP receipt
// token in its constructor). Gates, in order:
//   - chain is Base mainnet (8453)
//   - signer is the house deployer 0xAD7A299803a78c02360D04ca15F184d47CC390F1
//   - sha256 of BOTH sources == the PB-REV-2026-003 reviewed snapshot
//   - $PBLP and USDC have code on mainnet
//   - deployer balance >= 3x the estimated deploy cost
// After broadcast: receipt status, runtime == artifact deployedBytecode
// for BOTH contracts, and full read-backs (tokens, lock 2592000, caps
// 100k/1M, owner, totalStaked 0, receipt name/symbol/decimals/vault
// pointer, receipt supply 0, receipt transfer static-call reverts).
// Record written incrementally to deployments/base-mainnet-staking-v2.json.
// No funds move; nobody stakes; V1 is untouched.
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
// PB-REV-2026-003 frozen snapshot — updated to the final reviewed
// hashes before this script is run; the assert below is the gate.
const REVIEWED_VAULT_SHA256 = "265690d1431fa7527abed57e5c4cb90154727e2f896dbf736004d41279ec03b2";
const REVIEWED_RECEIPT_SHA256 = "762b5c5f0302742110998653b09684e05c8da2794093f3ec9141ed216a5b1f87";
const OUT_PATH = path.join(__dirname, "..", "deployments", "base-mainnet-staking-v2.json");

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}
function sha256Of(rel) {
  return crypto.createHash("sha256")
    .update(fs.readFileSync(path.join(__dirname, "..", rel)))
    .digest("hex");
}

(async () => {
  if (fs.existsSync(OUT_PATH)) {
    const existing = JSON.parse(fs.readFileSync(OUT_PATH, "utf8"));
    if (existing.vault && existing.verified) {
      throw new Error("V2 already deployed + verified at " + existing.vault + " — refusing to deploy a duplicate");
    }
  }
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);

  const raw = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  if (raw.address !== EXPECTED_DEPLOYER) throw new Error("deployer mismatch: " + raw.address);
  const deployer = new ethers.NonceManager(raw);
  const bal = await provider.getBalance(raw.address);
  console.log("deployer", raw.address, "balance", ethers.formatEther(bal), "ETH");

  // Gate: reviewed source hashes.
  const vaultHash = sha256Of("src/PBStakingVaultV2.sol");
  if (vaultHash !== REVIEWED_VAULT_SHA256) throw new Error("vault source hash drift: " + vaultHash);
  const receiptHash = sha256Of("src/PBStakingReceipt.sol");
  if (receiptHash !== REVIEWED_RECEIPT_SHA256) throw new Error("receipt source hash drift: " + receiptHash);
  console.log("source sha256 == PB-REV-2026-003 reviewed snapshot OK (both files)");

  // Gate: both tokens exist on mainnet.
  for (const [label, addr] of [["PBLP", PBLP], ["USDC", USDC]]) {
    const code = await provider.getCode(addr);
    if (code === "0x") throw new Error(label + " has no code at " + addr);
  }
  console.log("token contracts present on mainnet OK");

  const vaultArt = artifact("PBStakingVaultV2", "PBStakingVaultV2.sol");
  const receiptArt = artifact("PBStakingReceipt", "PBStakingReceipt.sol");
  const factory = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, deployer);

  // Gate: gas estimate, balance >= 3x cost.
  const fee = await provider.getFeeData();
  const gasPrice = fee.maxFeePerGas ?? fee.gasPrice;
  const deployTxReq = await factory.getDeployTransaction(PBLP, USDC, LOCK, PER_WALLET_CAP, TOTAL_CAP);
  const est = await provider.estimateGas({ from: raw.address, data: deployTxReq.data });
  const estCost = est * gasPrice;
  console.log("est gas", est.toString(), "est cost", ethers.formatEther(estCost), "ETH");
  if (bal < estCost * 3n) throw new Error("balance < 3x estimated deploy cost");

  const record = {
    chainId: 8453,
    deployer: raw.address,
    txs: {},
    stakeToken: PBLP,
    rewardToken: USDC,
    lockDuration: LOCK.toString(),
    perWalletCap: PER_WALLET_CAP.toString(),
    totalCap: TOTAL_CAP.toString(),
    sourceSha256: { vault: vaultHash, receipt: receiptHash },
  };
  const save = () => fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));

  // ── Deploy ────────────────────────────────────────────────────────
  const c = await factory.deploy(PBLP, USDC, LOCK, PER_WALLET_CAP, TOTAL_CAP);
  const deployTx = c.deploymentTransaction();
  record.txs.deploy = deployTx.hash;
  save();
  await c.waitForDeployment();
  const vaultAddr = await c.getAddress();
  const rc = await provider.getTransactionReceipt(deployTx.hash);
  if (rc.status !== 1) throw new Error("deploy receipt failed");
  record.vault = vaultAddr;
  record.deployBlock = rc.blockNumber;
  console.log("PBStakingVaultV2:", vaultAddr, "tx", deployTx.hash);

  // Runtime == artifact deployedBytecode (vault).
  const code = await provider.getCode(vaultAddr);
  if (code.toLowerCase() !== vaultArt.deployedBytecode.toLowerCase()) {
    throw new Error("vault runtime != artifact deployedBytecode");
  }

  const vault = new ethers.Contract(vaultAddr, vaultArt.abi, provider);
  const receiptAddr = await vault.receiptToken();
  if (!receiptAddr || receiptAddr === ethers.ZeroAddress) throw new Error("receiptToken is zero");
  record.receiptToken = receiptAddr;
  const receiptCode = await provider.getCode(receiptAddr);
  if (receiptCode.toLowerCase() !== receiptArt.deployedBytecode.toLowerCase()) {
    throw new Error("receipt runtime != artifact deployedBytecode");
  }
  const receipt = new ethers.Contract(receiptAddr, receiptArt.abi, provider);

  // Transfer must revert (static call — unconditional revert in code).
  let transferReverted = false;
  try { await receipt.transfer.staticCall(raw.address, 1n); } catch { transferReverted = true; }
  if (!transferReverted) throw new Error("receipt transfer did NOT revert");

  record.readBack = {
    stakeToken: await vault.stakeToken(),
    rewardToken: await vault.rewardToken(),
    lockDuration: (await vault.lockDuration()).toString(),
    perWalletCap: (await vault.perWalletCap()).toString(),
    totalCap: (await vault.totalCap()).toString(),
    owner: await vault.owner(),
    totalStaked: (await vault.totalStaked()).toString(),
    stakesPaused: await vault.stakesPaused(),
    receiptToken: receiptAddr,
    receiptName: await receipt.name(),
    receiptSymbol: await receipt.symbol(),
    receiptDecimals: Number(await receipt.decimals()),
    receiptVault: await receipt.vault(),
    receiptTotalSupply: (await receipt.totalSupply()).toString(),
    receiptTransferReverts: transferReverted,
  };
  const rb = record.readBack;
  if (rb.stakeToken.toLowerCase() !== PBLP.toLowerCase()) throw new Error("readBack stakeToken");
  if (rb.rewardToken.toLowerCase() !== USDC.toLowerCase()) throw new Error("readBack rewardToken");
  if (rb.lockDuration !== LOCK.toString()) throw new Error("readBack lockDuration");
  if (rb.perWalletCap !== PER_WALLET_CAP.toString()) throw new Error("readBack perWalletCap");
  if (rb.totalCap !== TOTAL_CAP.toString()) throw new Error("readBack totalCap");
  if (rb.owner.toLowerCase() !== raw.address.toLowerCase()) throw new Error("readBack owner");
  if (rb.totalStaked !== "0") throw new Error("readBack totalStaked");
  if (rb.receiptName !== "Staked PoorBoyAI") throw new Error("readBack receipt name");
  if (rb.receiptSymbol !== "stPBLP") throw new Error("readBack receipt symbol");
  if (rb.receiptDecimals !== 18) throw new Error("readBack receipt decimals");
  if (rb.receiptVault.toLowerCase() !== vaultAddr.toLowerCase()) throw new Error("readBack receipt vault pointer");
  if (rb.receiptTotalSupply !== "0") throw new Error("readBack receipt supply");
  record.runtimeBytes = (code.length - 2) / 2;
  record.verified = true;
  save();
  console.log("read-backs OK. Record:", OUT_PATH);
  console.log(JSON.stringify(record, null, 2));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
