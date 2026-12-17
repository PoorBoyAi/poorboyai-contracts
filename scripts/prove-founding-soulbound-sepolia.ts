import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Founding Holder soulbound NFT — Base Sepolia proof.
 *
 * TESTNET ONLY: refuses any chain other than 84532. Uses
 * DEPLOYER_PRIVATE_KEY from .env (the Sepolia rehearsal deployer
 * 0xAD7A…90F1). No production key is involved, ever.
 *
 * Proves, on-chain:
 *   1. PBFoundingHolder deploys with the production parameters
 *      (name / symbol / baseURI / cap 298).
 *   2. mintBatch mints #1..3 to the first three wallets of the real
 *      launch-day snapshot (snapshot-final-2026-11-15.txt, in order).
 *   3. tokenURI(n) = baseURI + n + ".json", matching the generated
 *      metadata files' shape (name + hosted art image).
 *   4. A badge minted to the DEPLOYER (id 4, key in hand) cannot be
 *      transferred even by its own owner — a real broadcast attempt
 *      lands as a REVERTED transaction — and approve() reverts too.
 *   5. A non-owner mint attempt reverts (static call, no funds moved).
 * Records deploy + per-mint gas for the mainnet estimate.
 * Writes deployments/base-sepolia-founding-holder.json.
 */
const NAME = "PoorBoyAI Founding Holder";
const SYMBOL = "PBFH";
const BASE_URI = "https://poorboyai.com/nft/founding-holder/";
const CAP = 298;

const SNAPSHOT_PATH = path.resolve(
  __dirname,
  "../../../goals/launchpad-sepolia-rehearsal-and-presale-arming/hidden_files/snapshot-final-2026-11-15.txt",
);
const METADATA_DIR = path.resolve(
  __dirname,
  "../../../goals/launchpad-sepolia-rehearsal-and-presale-arming/files/founding-holder-nft/metadata",
);

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Sepolia proof ONLY. Refusing chain ${network.chainId}.`);
  }
  const expected = process.env.BASE_SEPOLIA_DEPLOYER_ADDRESS;
  if (expected && deployer.address.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`Deployer ${deployer.address} != BASE_SEPOLIA_DEPLOYER_ADDRESS ${expected}. Refusing.`);
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address, "balance:", ethers.formatEther(balance), "ETH (testnet)");
  if (balance === 0n) throw new Error("Deployer has no Base Sepolia ETH. Fund from a faucet first.");

  const snapshot = fs
    .readFileSync(SNAPSHOT_PATH, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("0x"));
  if (snapshot.length !== CAP) throw new Error(`Snapshot has ${snapshot.length} wallets, expected ${CAP}.`);
  const first3 = snapshot.slice(0, 3);
  console.log("Snapshot wallets:", snapshot.length, "| first 3:", first3.join(", "));

  const record: Record<string, unknown> = {
    chainId: 84532,
    deployer: deployer.address,
    params: { name: NAME, symbol: SYMBOL, baseURI: BASE_URI, supplyCap: CAP },
    txs: {} as Record<string, string>,
    gas: {} as Record<string, string>,
  };
  const txs = record.txs as Record<string, string>;
  const gas = record.gas as Record<string, string>;

  // ── Deploy ─────────────────────────────────────────────────────────
  const c = await ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE_URI, CAP]);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction()!;
  txs.deploy = deployTx.hash;
  gas.deploy = String((await deployTx.wait())!.gasUsed);
  record.collection = address;
  console.log("PBFoundingHolder:", address, txs.deploy, "gas", gas.deploy);
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("No code at collection address");
  if ((await c.owner()) !== deployer.address) throw new Error("owner mismatch");

  // ── Mint #1..3 to the first three snapshot wallets ─────────────────
  const batchTx = await c.mintBatch(first3);
  const batchReceipt = await batchTx.wait();
  txs.mintBatch1to3 = batchTx.hash;
  gas.mintBatch3 = String(batchReceipt!.gasUsed);
  gas.perMintInBatch = String(batchReceipt!.gasUsed / 3n);
  console.log("mintBatch #1..3:", batchTx.hash, "gas", gas.mintBatch3);
  for (let i = 0; i < 3; i++) {
    const id = i + 1;
    if ((await c.ownerOf(id)) !== ethers.getAddress(first3[i])) {
      throw new Error(`ownerOf(${id}) mismatch`);
    }
    const uri = await c.tokenURI(id);
    if (uri !== `${BASE_URI}${id}.json`) throw new Error(`tokenURI(${id}) = ${uri}`);
    // The hosted metadata shape: the generated file for this id must
    // carry the same number and the hosted art image.
    const meta = JSON.parse(fs.readFileSync(path.join(METADATA_DIR, `${id}.json`), "utf8"));
    if (!String(meta.name).endsWith(`#${id}`)) throw new Error(`metadata ${id}.json name mismatch`);
    if (!String(meta.image).includes("founding-holder-nft-art")) {
      throw new Error(`metadata ${id}.json image is not the hosted art`);
    }
    console.log(`  #${id} owner ${first3[i]} tokenURI ${uri} metadata-shape OK`);
  }

  // ── Mint #4 to the deployer (key in hand) for the transfer proof ──
  const selfTx = await c.mint(deployer.address);
  const selfReceipt = await selfTx.wait();
  txs.mintSelf4 = selfTx.hash;
  gas.mintSingle = String(selfReceipt!.gasUsed);
  console.log("mint #4 to deployer:", selfTx.hash, "gas", gas.mintSingle);
  if ((await c.ownerOf(4)) !== deployer.address) throw new Error("ownerOf(4) mismatch");

  // ── Soulbound proof: real broadcast transfer attempt must REVERT ──
  let transferReverted = false;
  try {
    // The soulbound entry points are `pure`, so ethers would run them as
    // eth_call — .send() forces a real broadcast. Explicit gasLimit also
    // skips pre-flight estimation, so the attempt lands on-chain and
    // reverts there: a status-0 receipt is the proof.
    const t = await c.getFunction("transferFrom").send(deployer.address, first3[0], 4, {
      gasLimit: 100_000,
    });
    const r = await t.wait();
    txs.transferAttempt = t.hash;
    if (r && r.status === 0) transferReverted = true;
  } catch (e) {
    const err = e as { receipt?: { hash?: string; status?: number }; transactionHash?: string };
    txs.transferAttempt = err.receipt?.hash ?? err.transactionHash ?? "unknown";
    if (err.receipt && err.receipt.status === 0) transferReverted = true;
  }
  if (!transferReverted) throw new Error("TRANSFER DID NOT REVERT — NOT SOULBOUND");
  if ((await c.ownerOf(4)) !== deployer.address) throw new Error("Badge moved despite revert");
  console.log("transferFrom by token owner REVERTED on-chain:", txs.transferAttempt);

  // ── Soulbound proof: approve attempt must REVERT ───────────────────
  let approveReverted = false;
  try {
    const t = await c.getFunction("approve").send(first3[0], 4, { gasLimit: 100_000 });
    const r = await t.wait();
    txs.approveAttempt = t.hash;
    if (r && r.status === 0) approveReverted = true;
  } catch (e) {
    const err = e as { receipt?: { hash?: string; status?: number }; transactionHash?: string };
    txs.approveAttempt = err.receipt?.hash ?? err.transactionHash ?? "unknown";
    if (err.receipt && err.receipt.status === 0) approveReverted = true;
  }
  if (!approveReverted) throw new Error("APPROVE DID NOT REVERT — APPROVALS NOT LOCKED");
  console.log("approve by token owner REVERTED on-chain:", txs.approveAttempt);

  // ── Non-owner mint must revert (static call — no funds moved) ──────
  const stranger = ethers.Wallet.createRandom().connect(ethers.provider);
  let nonOwnerReverted = false;
  try {
    await c.connect(stranger).mint.staticCall(stranger.address);
  } catch (e) {
    nonOwnerReverted = String((e as Error).message).includes("not owner");
  }
  if (!nonOwnerReverted) throw new Error("Non-owner mint did not revert with 'not owner'");
  console.log("non-owner mint reverts ('not owner') OK");

  record.finalState = {
    totalMinted: String(await c.totalMinted()),
    ownerOf1: await c.ownerOf(1),
    ownerOf4: await c.ownerOf(4),
    tokenURI1: await c.tokenURI(1),
    transferAttemptReverted: true,
    approveAttemptReverted: true,
    nonOwnerMintReverts: true,
  };

  const out = path.resolve(__dirname, "../deployments/base-sepolia-founding-holder.json");
  fs.writeFileSync(out, JSON.stringify(record, null, 2) + "\n");
  console.log("Wrote", out);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
