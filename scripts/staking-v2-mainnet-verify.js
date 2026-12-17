// PBStakingVaultV2 — mainnet deploy COMPLETION + verification
// (2026-12-07 wave). The deploy broadcast succeeded (see
// deployments/base-mainnet-staking-v2.json) but the deploy script's
// naive runtime == deployedBytecode comparison cannot hold for a
// contract with immutables: solc writes the immutable values into the
// runtime at construction, where the artifact carries zero
// placeholders. This script performs the correct, stronger check and
// finishes the record:
//   - byte-diff on-chain runtime vs artifact deployedBytecode; EVERY
//     differing range must (a) be all-zero in the artifact and (b) be
//     a contiguous slice of one expected immutable's encoding
//     (20-byte address form or 32-byte word form). Any unexplained
//     differing byte fails the verification.
//   - same check for the receipt token (its only immutable: vault).
//   - full read-backs + assertions (tokens, lock, caps, owner,
//     totalStaked 0, receipt metadata + vault pointer, supply 0,
//     receipt transfer static-call reverts).
// Read-only: it never sends a transaction.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const RPC = "https://base-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const LOCK = 2592000n;
const PER_WALLET_CAP = 100000n * 10n ** 18n;
const TOTAL_CAP = 1000000n * 10n ** 18n;
const OUT_PATH = path.join(__dirname, "..", "deployments", "base-mainnet-staking-v2.json");

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}

// Verify deployed == artifact modulo immutable slots. expectedValues:
// array of hex strings (address 20-byte form and/or 32-byte word form)
// that may legitimately appear in the differing ranges.
function verifyRuntime(code, ref, expectedValues, label) {
  if (code.length !== ref.length) {
    throw new Error(`${label}: length mismatch ${code.length} vs ${ref.length}`);
  }
  const ranges = [];
  let i = 0;
  while (i < code.length) {
    if (code[i] !== ref[i]) {
      let j = i;
      while (j < code.length && code[j] !== ref[j]) j++;
      ranges.push([i, j]);
      i = j;
    } else i++;
  }
  for (const [s, e] of ranges) {
    const refSlice = ref.slice(s, e);
    if (!refSlice.every((b) => b === 0)) {
      throw new Error(`${label}: diff range [${s}:${e}] is not an artifact zero placeholder`);
    }
    const onSlice = ethers.hexlify(code.slice(s, e)).slice(2);
    const explained = expectedValues.some((v) => v.includes(onSlice));
    if (!explained) {
      throw new Error(`${label}: diff range [${s}:${e}] unexplained: 0x${onSlice}`);
    }
  }
  console.log(`${label}: runtime verified — ${ranges.length} differing ranges, all immutable slots`);
  return ranges.length;
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  if (net.chainId !== 8453n) throw new Error("wrong chain " + net.chainId);
  const record = JSON.parse(fs.readFileSync(OUT_PATH, "utf8"));
  const deployRc = await provider.getTransactionReceipt(record.txs.deploy);
  if (!deployRc || deployRc.status !== 1) throw new Error("deploy receipt not successful");
  record.deployBlock = deployRc.blockNumber;
  // The deploy script FATAL'd at its naive runtime check before its
  // final save, so the address may only exist on the receipt — take
  // it from there (contractAddress of the creation tx).
  const vaultAddr = record.vault || deployRc.contractAddress;
  if (!vaultAddr) throw new Error("no vault address in record or deploy receipt");
  record.vault = vaultAddr;

  const vaultArt = artifact("PBStakingVaultV2", "PBStakingVaultV2.sol");
  const receiptArt = artifact("PBStakingReceipt", "PBStakingReceipt.sol");
  const vault = new ethers.Contract(vaultAddr, vaultArt.abi, provider);
  const receiptAddr = await vault.receiptToken();
  if (!receiptAddr || receiptAddr === ethers.ZeroAddress) throw new Error("receiptToken is zero");
  record.receiptToken = receiptAddr;
  const receipt = new ethers.Contract(receiptAddr, receiptArt.abi, provider);

  const word = (v) => ethers.zeroPadValue(ethers.toBeHex(v), 32).slice(2);
  const addrBytes = (a) => a.toLowerCase().slice(2);
  const vaultCode = ethers.getBytes(await provider.getCode(vaultAddr));
  const vaultRef = ethers.getBytes(vaultArt.deployedBytecode);
  const vaultRanges = verifyRuntime(vaultCode, vaultRef, [
    addrBytes(PBLP), addrBytes(USDC), addrBytes(receiptAddr),
    word(LOCK), word(PER_WALLET_CAP), word(TOTAL_CAP),
    addrBytes(vaultAddr),
  ], "vault");
  const receiptCode = ethers.getBytes(await provider.getCode(receiptAddr));
  const receiptRef = ethers.getBytes(receiptArt.deployedBytecode);
  const receiptRanges = verifyRuntime(receiptCode, receiptRef, [
    addrBytes(vaultAddr), word(ethers.getBigInt(vaultAddr)),
  ], "receipt");

  let transferReverted = false;
  try { await receipt.transfer.staticCall(EXPECTED_DEPLOYER, 1n); } catch { transferReverted = true; }
  if (!transferReverted) throw new Error("receipt transfer did NOT revert");
  let approveReverted = false;
  try { await receipt.approve.staticCall(EXPECTED_DEPLOYER, 1n); } catch { approveReverted = true; }
  if (!approveReverted) throw new Error("receipt approve did NOT revert");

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
    receiptApproveReverts: approveReverted,
  };
  const rb = record.readBack;
  if (rb.stakeToken.toLowerCase() !== PBLP.toLowerCase()) throw new Error("readBack stakeToken");
  if (rb.rewardToken.toLowerCase() !== USDC.toLowerCase()) throw new Error("readBack rewardToken");
  if (rb.lockDuration !== LOCK.toString()) throw new Error("readBack lockDuration");
  if (rb.perWalletCap !== PER_WALLET_CAP.toString()) throw new Error("readBack perWalletCap");
  if (rb.totalCap !== TOTAL_CAP.toString()) throw new Error("readBack totalCap");
  if (rb.owner.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error("readBack owner");
  if (rb.totalStaked !== "0") throw new Error("readBack totalStaked");
  if (rb.receiptName !== "Staked PoorBoyAI") throw new Error("readBack receipt name");
  if (rb.receiptSymbol !== "stPBLP") throw new Error("readBack receipt symbol");
  if (rb.receiptDecimals !== 18) throw new Error("readBack receipt decimals");
  if (rb.receiptVault.toLowerCase() !== vaultAddr.toLowerCase()) throw new Error("readBack receipt vault pointer");
  if (rb.receiptTotalSupply !== "0") throw new Error("readBack receipt supply");
  record.runtimeBytes = vaultCode.length;
  record.runtimeCheck = {
    method: "immutable-aware byte diff vs artifact deployedBytecode",
    vaultDiffRanges: vaultRanges,
    receiptDiffRanges: receiptRanges,
    note: "Every differing byte sits in an immutable slot (artifact zero placeholder) and equals an expected immutable value; all other bytes identical.",
  };
  record.verified = true;
  fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));
  console.log("read-backs OK. Record completed:", OUT_PATH);
  console.log(JSON.stringify(record, null, 2));
})().catch((e) => { console.error("FATAL", e.message || e); process.exit(1); });
