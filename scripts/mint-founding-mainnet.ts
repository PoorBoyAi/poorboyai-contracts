import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Founding Holder soulbound NFT — MAINNET mint. READY-TO-RUN PACKAGE.
 * ⚠️ DO NOT RUN without Rowdy's explicit activation word. Broadcasts
 * REAL mints on Base mainnet (8453) from the cold LaunchPad wallet.
 *
 * Reads the collection address from deployments/base-founding-holder.json
 * (written by deploy-founding-mainnet.ts) and the recipients from the
 * launch-day snapshot, IN ORDER: token id N goes to snapshot line N.
 *
 * RESUMABLE BY CONSTRUCTION: ids are sequential and the contract's
 * totalMinted is the cursor. The script starts at totalMinted and mints
 * the next slice; a stopped run re-invoked continues exactly where it
 * stopped. Before each batch it spot-verifies the boundary owner, and
 * after the final batch it verifies the whole run (count, first/last
 * owners, tokenURI shape).
 *
 * COLD-WALLET RULE (same as the deploy script, fail-closed): signer
 * must derive to 0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad, supplied
 * via DEPLOYER_MNEMONIC with DEPLOYER_PRIVATE_KEY UNSET, plus the arm
 * flag FOUNDING_MAINNET_CONFIRM=MINT-298.
 *
 * If a batch reverts on a contract-wallet recipient that rejects the
 * ERC-721 receiver check, re-run with FOUNDING_BATCH_SIZE=1 to isolate
 * the wallet, and record it — do not improvise around it.
 */
const CAP = 298;
const COLD_WALLET = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const SNAPSHOT_PATH = path.resolve(
  __dirname,
  "../../../goals/launchpad-sepolia-rehearsal-and-presale-arming/hidden_files/snapshot-final-2026-11-15.txt",
);
const RECORD_PATH = path.resolve(__dirname, "../deployments/base-founding-holder.json");

async function main() {
  if (process.env.FOUNDING_MAINNET_CONFIRM !== "MINT-298") {
    throw new Error("Not armed: set FOUNDING_MAINNET_CONFIRM=MINT-298 (Rowdy's activation word first).");
  }
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 8453) {
    throw new Error(`Mainnet mint ONLY. Refusing chain ${network.chainId}.`);
  }
  if (deployer.address.toLowerCase() !== COLD_WALLET.toLowerCase()) {
    throw new Error(`Derived signer ${deployer.address} != cold wallet ${COLD_WALLET}. Refusing.`);
  }
  if (!fs.existsSync(RECORD_PATH)) {
    throw new Error("deployments/base-founding-holder.json missing — run the deploy script first.");
  }
  const record = JSON.parse(fs.readFileSync(RECORD_PATH, "utf8"));
  const address: string = record.collection;

  const snapshot = fs
    .readFileSync(SNAPSHOT_PATH, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("0x"));
  if (snapshot.length !== CAP) throw new Error(`Snapshot has ${snapshot.length} wallets, expected ${CAP}.`);

  const c = await ethers.getContractAt("PBFoundingHolder", address);
  if ((await c.owner()) !== deployer.address) throw new Error("Collection owner is not the cold wallet.");
  if ((await c.supplyCap()) !== BigInt(CAP)) throw new Error("supplyCap mismatch.");

  const batchSize = Number(process.env.FOUNDING_BATCH_SIZE ?? "50");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("FOUNDING_BATCH_SIZE must be 1..100.");
  }

  record.mintTxs = record.mintTxs ?? [];
  let minted = Number(await c.totalMinted());
  console.log(`Collection ${address} — ${minted}/${CAP} already minted, batch size ${batchSize}`);
  if (minted > 0) {
    // Boundary check: the last minted id must belong to its snapshot wallet.
    const boundaryOwner = await c.ownerOf(minted);
    if (boundaryOwner !== ethers.getAddress(snapshot[minted - 1])) {
      throw new Error(`Boundary mismatch at id ${minted}: owner ${boundaryOwner} != snapshot ${snapshot[minted - 1]}. STOP — investigate before minting more.`);
    }
    console.log(`Boundary verified: #${minted} -> ${boundaryOwner}`);
  }

  while (minted < CAP) {
    const slice = snapshot.slice(minted, minted + batchSize).map((a) => ethers.getAddress(a));
    const tx = await c.mintBatch(slice);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`Batch at ${minted} failed: ${tx.hash}`);
    minted += slice.length;
    record.mintTxs.push({ fromId: minted - slice.length + 1, toId: minted, hash: tx.hash, gasUsed: String(receipt.gasUsed) });
    fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2) + "\n");
    const lastOwner = await c.ownerOf(minted);
    if (lastOwner !== slice[slice.length - 1]) throw new Error(`Post-batch owner mismatch at id ${minted}.`);
    console.log(`Minted through #${minted}/${CAP} — tx ${tx.hash} gas ${receipt.gasUsed}`);
  }

  // Final verification of the whole run.
  if (Number(await c.totalMinted()) !== CAP) throw new Error("Final count mismatch.");
  if ((await c.ownerOf(1)) !== ethers.getAddress(snapshot[0])) throw new Error("ownerOf(1) mismatch.");
  if ((await c.ownerOf(CAP)) !== ethers.getAddress(snapshot[CAP - 1])) throw new Error(`ownerOf(${CAP}) mismatch.`);
  const uri = await c.tokenURI(CAP);
  if (!uri.endsWith(`${CAP}.json`)) throw new Error(`tokenURI(${CAP}) = ${uri}`);
  record.mintComplete = { at: new Date().toISOString(), totalMinted: CAP, tokenURILast: uri };
  fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2) + "\n");
  console.log(`DONE — ${CAP} Founding Holder badges minted in snapshot order. tokenURI(${CAP}) = ${uri}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
