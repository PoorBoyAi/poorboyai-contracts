import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * LAUNCH A PACK — Base Sepolia E2E COMPLETION (2026-12-06).
 *
 * Pack #1 (2026-12-05) proved the flow at 5 of 10 minted. Rowdy called
 * out that half-done reads as not done, so this buys pack #2 — the
 * remaining 5 cards — from the SAME house buyer wallet, completing the
 * drop at 10 of 10. Claim/rip run against the LIVE site API from the
 * shell driver, exactly as pack #1; this script is only the chain leg.
 *
 * TESTNET ONLY: refuses any chain other than 84532. House test wallets
 * only (testnet deployer + the derived E2E buyer). Never mainnet.
 */
const STATE = path.join(__dirname, "pb-pack-e2e-state.json");
const MINT_PRICE = ethers.parseEther("0.0001");
const PACK_SIZE = 5n;

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Pack E2E completion is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  const state = JSON.parse(fs.readFileSync(STATE, "utf8"));
  const dropAddress = state.collection as string;
  console.log("Deployer:", deployer.address);
  console.log("Collection:", dropAddress);

  // Same buyer wallet as pack #1 (derived from the fixed seed).
  const buyerKey = ethers.keccak256(ethers.toUtf8Bytes("pb-pack-e2e-buyer-2026-12-05"));
  const buyer = new ethers.Wallet(buyerKey, ethers.provider);
  if (buyer.address.toLowerCase() !== String(state.buyer).toLowerCase()) {
    throw new Error(`Derived buyer ${buyer.address} != recorded buyer ${state.buyer}`);
  }
  let buyerBal = await ethers.provider.getBalance(buyer.address);
  console.log("Buyer:", buyer.address, "balance:", ethers.formatEther(buyerBal), "ETH");
  if (buyerBal < ethers.parseEther("0.001")) {
    const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.002") });
    await fundTx.wait();
    state.fundTx2 = fundTx.hash;
    buyerBal = await ethers.provider.getBalance(buyer.address);
    console.log("Topped up buyer:", fundTx.hash, "new balance:", ethers.formatEther(buyerBal));
  }

  const drop = await ethers.getContractAt("PBCollection", dropAddress);
  const before = await drop.totalMinted();
  console.log("totalMinted before:", before.toString());
  if (before !== 5n) throw new Error(`Expected totalMinted 5 before pack #2, got ${before}`);

  const mintTx = await drop.connect(buyer).mint(PACK_SIZE, { value: MINT_PRICE * PACK_SIZE });
  const mintReceipt = await mintTx.wait();
  console.log("Pack #2 mint (5 tokens):", mintReceipt!.hash);

  const after = await drop.totalMinted();
  if (after !== 10n) throw new Error(`totalMinted is not 10 after pack #2 mint (got ${after})`);
  for (let id = 6; id <= 10; id++) {
    const owner = await drop.ownerOf(BigInt(id));
    if (owner.toLowerCase() !== buyer.address.toLowerCase()) throw new Error(`token ${id} not owned by buyer`);
  }
  console.log("Buyer owns tokens 6-10 ✓ — collection at 10 of 10");

  state.mintTx2 = mintReceipt!.hash;
  fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  console.log("State updated:", STATE);
}

main().catch((e) => { console.error(e); process.exit(1); });
