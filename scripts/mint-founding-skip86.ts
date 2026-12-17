import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Founding Holder — SKIP-UNDELIVERABLES continuation (Rowdy's tap, 2026-11-16:
 * "Skip that one wallet and mint the remaining 212 now").
 * The collection mints strictly sequentially and safe-mint's receiver check
 * hard-reverts on contract wallets that don't answer onERC721Received.
 * Pre-flight via the exact production path (mintBatch staticCall) found
 * NINE undeliverable snapshot wallets: line 86 (found live) plus lines
 * 99, 100, 134, 161, 245, 253, 261, 272. All other contract-code wallets
 * (107, mostly EIP-7702 delegated EOAs) receive fine. This script mints
 * every remaining deliverable wallet (204) into ids 86..289 and records
 * every skip in the deployment record. Same cold-wallet gate as before.
 */
const COLD_WALLET = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const SKIP_LINES = [86, 99, 100, 134, 161, 245, 253, 261, 272]; // 1-based snapshot lines
const EXPECT_START = 85;
const EXPECT_FINAL = 289; // 85 + 204
const SNAPSHOT_PATH = path.resolve(
  __dirname,
  "../../../goals/launchpad-sepolia-rehearsal-and-presale-arming/hidden_files/snapshot-final-2026-11-15.txt",
);
const RECORD_PATH = path.resolve(__dirname, "../deployments/base-founding-holder.json");

async function main() {
  if (process.env.FOUNDING_MAINNET_CONFIRM !== "MINT-SKIP-REST") {
    throw new Error("Not armed: set FOUNDING_MAINNET_CONFIRM=MINT-SKIP-REST (Rowdy's tap first).");
  }
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 8453) throw new Error(`Mainnet ONLY. Refusing chain ${network.chainId}.`);
  if (deployer.address.toLowerCase() !== COLD_WALLET.toLowerCase()) {
    throw new Error(`Derived signer ${deployer.address} != cold wallet. Refusing.`);
  }
  const record = JSON.parse(fs.readFileSync(RECORD_PATH, "utf8"));
  const address: string = record.collection;
  const snapshot = fs.readFileSync(SNAPSHOT_PATH, "utf8")
    .split("\n").map((l) => l.trim()).filter((l) => l.startsWith("0x"));
  if (snapshot.length !== 298) throw new Error(`Snapshot has ${snapshot.length}, expected 298.`);

  const c = await ethers.getContractAt("PBFoundingHolder", address);
  if ((await c.owner()) !== deployer.address) throw new Error("Collection owner is not the cold wallet.");
  const minted = Number(await c.totalMinted());
  if (minted !== EXPECT_START) throw new Error(`Expected totalMinted ${EXPECT_START}, found ${minted}. STOP.`);
  const boundary = await c.ownerOf(EXPECT_START);
  if (boundary !== ethers.getAddress(snapshot[EXPECT_START - 1])) {
    throw new Error(`Boundary mismatch at #${EXPECT_START}. STOP.`);
  }
  console.log(`Boundary verified: #${EXPECT_START} -> ${boundary}.`);

  const rest = snapshot
    .map((a, i) => ({ line: i + 1, addr: a }))
    .filter((e) => e.line > EXPECT_START && !SKIP_LINES.includes(e.line))
    .map((e) => ethers.getAddress(e.addr));
  if (rest.length !== 204) throw new Error(`Expected 204 remaining deliverable, got ${rest.length}.`);
  const skipped = SKIP_LINES.map((line) => ({ line, wallet: snapshot[line - 1] }));
  console.log(`Minting ${rest.length} badges; skipping ${skipped.length} undeliverable lines: ${SKIP_LINES.join(", ")}`);

  record.skipRun = {
    at: new Date().toISOString(),
    skipped,
    reason: "ERC-721 receiver rejected (contract wallet / 7702 delegate without receiver hook); skipped per Rowdy's tap 2026-11-16",
    batches: [] as Array<{ fromId: number; toId: number; hash: string; gasUsed: string }>,
  };
  let done = minted;
  for (let i = 0; i < rest.length; i += 50) {
    const slice = rest.slice(i, i + 50);
    const tx = await c.mintBatch(slice);
    const receipt = await tx.wait();
    if (!receipt || receipt.status !== 1) throw new Error(`Batch at ${done} failed: ${tx.hash}`);
    done += slice.length;
    record.skipRun.batches.push({ fromId: done - slice.length + 1, toId: done, hash: tx.hash, gasUsed: String(receipt.gasUsed) });
    fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2) + "\n");
    const lastOwner = await c.ownerOf(done);
    if (lastOwner !== slice[slice.length - 1]) throw new Error(`Post-batch owner mismatch at id ${done}.`);
    console.log(`Minted through #${done}/${EXPECT_FINAL} — tx ${tx.hash} gas ${receipt.gasUsed}`);
  }
  if (Number(await c.totalMinted()) !== EXPECT_FINAL) throw new Error(`Final count != ${EXPECT_FINAL}.`);
  if ((await c.ownerOf(86)) !== ethers.getAddress(snapshot[86])) throw new Error("ownerOf(86) != snapshot line 87.");
  if ((await c.ownerOf(EXPECT_FINAL)) !== ethers.getAddress(snapshot[297])) throw new Error(`ownerOf(${EXPECT_FINAL}) != snapshot line 298.`);
  const uri = await c.tokenURI(EXPECT_FINAL);
  if (!uri.endsWith(`${EXPECT_FINAL}.json`)) throw new Error(`tokenURI(${EXPECT_FINAL}) = ${uri}`);
  record.skipRun.complete = { at: new Date().toISOString(), totalMinted: EXPECT_FINAL, tokenURILast: uri };
  fs.writeFileSync(RECORD_PATH, JSON.stringify(record, null, 2) + "\n");
  console.log(`DONE — ${EXPECT_FINAL} badges total (85 + 204). Skipped ${skipped.length} undeliverable wallets (recorded). tokenURI(${EXPECT_FINAL}) = ${uri}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
