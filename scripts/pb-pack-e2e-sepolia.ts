import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * LAUNCH A PACK — Base Sepolia end-to-end proof (2026-12-05).
 *
 * TESTNET ONLY: refuses any chain other than 84532. Uses the existing
 * LaunchPad NFT factory + the testnet-only deployer key from .env.
 * Steps (PACK_E2E_STEP env):
 *   create — create the test collection (cap 10, 0.0001 ETH mint),
 *            derive + fund a separate BUYER wallet, buyer mints one
 *            pack (5 tokens) paying the pack price. Writes state.
 *   reveal — creator reveals; prints tokenURIs.
 * The middle steps (register row, pack product, claim/draw, rip,
 * metadata) run against the LIVE site API from the shell driver —
 * this script is only the chain legs.
 */
const FACTORY = "0x7b28cC8af66D429C2f5293c108C2DBCf0B9e7A8c";
const ROOT = "https://poorboyai.com/nft/pack-e2e-test/";
const STATE = path.join(__dirname, "pb-pack-e2e-state.json");
const MINT_PRICE = ethers.parseEther("0.0001");
const PACK_SIZE = 5n;

async function main() {
  const step = process.env.PACK_E2E_STEP || "create";
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Pack E2E is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  console.log("Deployer:", deployer.address, "balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)));

  if (step === "create") {
    const factory = await ethers.getContractAt("PBNFTFactory", FACTORY);
    const now = BigInt(Math.floor(Date.now() / 1000));
    const createTx = await factory.createCollection({
      creator: ethers.ZeroAddress,
      name: "Pack E2E Test",
      symbol: "PKT",
      description: "Launch-a-Pack end-to-end test drop on Base Sepolia. Not a real product — a proof that any creator can sell rip-able packs on PoorBoyAI.",
      baseURI: ROOT,
      placeholderURI: ROOT + "placeholder.json",
      contractURI_: ROOT + "collection.json",
      supplyCap: 10n,
      mintPrice: MINT_PRICE,
      allowlistPrice: 0n,
      startTime: now - 60n,
      endTime: now + 7n * 86_400n,
      allowlistEndTime: 0n,
      perWalletLimit: 10n,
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

    fs.writeFileSync(STATE, JSON.stringify({
      chainId: 84532, factory: FACTORY, collection: dropAddress,
      createTx: createReceipt!.hash, deployer: deployer.address,
      mintPriceWei: MINT_PRICE.toString(), packSize: Number(PACK_SIZE),
    }, null, 1));
    console.log("State written:", STATE);
    return;
  }

  if (step === "buy") {
    const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
    const dropAddress = state.collection as string;
    // Buyer: a SEPARATE test wallet derived from the deployer key
    // (testnet only; never used anywhere else).
    const buyerKey = ethers.keccak256(ethers.toUtf8Bytes("pb-pack-e2e-buyer-2026-12-05"));
    const buyer = new ethers.Wallet(buyerKey, ethers.provider);
    console.log("Buyer:", buyer.address);
    let fundTxHash = state.fundTx as string | undefined;
    if (!fundTxHash) {
      const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.004") });
      await fundTx.wait();
      fundTxHash = fundTx.hash;
      console.log("Funded buyer:", fundTxHash);
    }

    const drop = await ethers.getContractAt("PBCollection", dropAddress);
    const mintTx = await drop.connect(buyer).mint(PACK_SIZE, { value: MINT_PRICE * PACK_SIZE });
    const mintReceipt = await mintTx.wait();
    console.log("Pack mint (5 tokens):", mintReceipt!.hash);
    if ((await drop.totalMinted()) !== 5n) throw new Error("totalMinted is not 5 after pack mint");
    for (let id = 1; id <= 5; id++) {
      const owner = await drop.ownerOf(BigInt(id));
      if (owner.toLowerCase() !== buyer.address.toLowerCase()) throw new Error(`token ${id} not owned by buyer`);
    }
    console.log("Buyer owns tokens 1-5 ✓");
    console.log("Pre-reveal tokenURI(1):", await drop.tokenURI(1n));

    state.fundTx = fundTxHash; state.mintTx = mintReceipt!.hash; state.buyer = buyer.address;
    fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
    console.log("State updated:", STATE);
    return;
  }

  if (step === "reveal") {
    const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
    const drop = await ethers.getContractAt("PBCollection", state.collection);
    const revealTx = await drop.reveal();
    const r = await revealTx.wait();
    console.log("Reveal:", r!.hash);
    for (let id = 1; id <= 5; id++) console.log(`tokenURI(${id}):`, await drop.tokenURI(BigInt(id)));
    return;
  }

  throw new Error("unknown step " + step);
}

main().catch((e) => { console.error(e); process.exit(1); });
