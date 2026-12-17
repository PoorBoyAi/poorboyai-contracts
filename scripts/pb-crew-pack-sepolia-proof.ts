import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PB CREW PACK — Base Sepolia end-to-end proof (2026-12-05).
 *
 * TESTNET ONLY: refuses any chain other than 84532. Uses the existing
 * LaunchPad NFT factory (deployed + smoke-proven in the N0 wave) and the
 * testnet-only deployer key from .env (0xAD7A…90F1). No production key,
 * no mainnet, no master key — ever.
 *
 * Steps: attach factory → create the PB Crew Pack test collection
 * (cap 1000, free mint, 30-day window, 5% royalty) → mint 1 → verify
 * pre-reveal tokenURI is the placeholder → reveal → verify tokenURI(1)
 * resolves to the collection baseURI. Writes the proof record to the
 * pack deliverables folder.
 */
const FACTORY = "0x7b28cC8af66D429C2f5293c108C2DBCf0B9e7A8c";
const ROOT = "https://poorboyai.pages.dev/nft/pb-crew-pack-sepolia/";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`PB Crew Pack proof is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH (testnet)");
  if (balance === 0n) throw new Error("Deployer has no Base Sepolia ETH. Fund from a faucet first.");

  const factory = await ethers.getContractAt("PBNFTFactory", FACTORY);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const createTx = await factory.createCollection({
    creator: ethers.ZeroAddress, // factory overwrites with msg.sender
    name: "PB Crew Pack — Series 1 (Sepolia Test)",
    symbol: "PBCP",
    description: "The PoorBoyAI agent family as collectible cards. Sepolia test drop for the PB Crew Pack — mainnet is a separate, owner-gated step.",
    baseURI: ROOT,
    placeholderURI: ROOT + "unrevealed.json",
    contractURI_: ROOT + "collection.json",
    supplyCap: 1000n,
    mintPrice: 0n,
    allowlistPrice: 0n,
    startTime: now - 60n,
    endTime: now + 30n * 86_400n,
    allowlistEndTime: 0n,
    perWalletLimit: 5n,
    reserveAmount: 0n,
    royaltyBps: 500n,
    allowlistRoot: ethers.ZeroHash,
  });
  const createReceipt = await createTx.wait();
  const created = createReceipt!.logs
    .map((log) => { try { return factory.interface.parseLog({ topics: log.topics as string[], data: log.data }); } catch { return null; } })
    .find((e) => e?.name === "CollectionCreated");
  const dropAddress = created.args.collection as string;
  console.log("Collection:", dropAddress, "createTx:", createReceipt!.hash);

  const drop = await ethers.getContractAt("PBCollection", dropAddress);
  const mintTx = await drop.mint(1n, { value: 0n });
  const mintReceipt = await mintTx.wait();
  console.log("Mint 1:", mintReceipt!.hash);
  if ((await drop.totalMinted()) !== 1n) throw new Error("totalMinted is not 1 after mint");
  if ((await drop.ownerOf(1n)).toLowerCase() !== deployer.address.toLowerCase()) throw new Error("token 1 owner is not the minter");
  const preURI = await drop.tokenURI(1n);
  console.log("Pre-reveal tokenURI(1):", preURI);
  if (preURI !== ROOT + "unrevealed.json") throw new Error("Pre-reveal tokenURI is not the placeholder");

  const revealTx = await drop.reveal();
  const revealReceipt = await revealTx.wait();
  const postURI = await drop.tokenURI(1n);
  console.log("Reveal:", revealReceipt!.hash, "→ tokenURI(1):", postURI);
  if (postURI !== ROOT + "1.json") throw new Error("Post-reveal tokenURI is not baseURI + 1.json");
  const [royaltyReceiver, royaltyAmt] = await drop.royaltyInfo(1n, ethers.parseEther("1"));
  console.log("RoyaltyInfo(1, 1 ETH):", royaltyReceiver, ethers.formatEther(royaltyAmt));

  const record = {
    chainId: 84532,
    proof: "PB CREW PACK — Sepolia end-to-end (create → mint → reveal → tokenURI)",
    factory: FACTORY,
    collection: dropAddress,
    creator: deployer.address,
    txs: { createCollection: createReceipt!.hash, mint: mintReceipt!.hash, reveal: revealReceipt!.hash },
    params: { supplyCap: 1000, mintPrice: "0", perWalletLimit: 5, royaltyBps: 500, windowDays: 30 },
    tokenURI1PreReveal: preURI,
    tokenURI1PostReveal: postURI,
    totalMinted: "1",
  };
  const out = path.join(process.env.HOME!, "workspace/your_files/pb-crew-pack-2026-12-05/sepolia-proof.json");
  fs.writeFileSync(out, JSON.stringify(record, null, 1));
  console.log("Proof record written:", out);
}

main().catch((e) => { console.error(e); process.exit(1); });
