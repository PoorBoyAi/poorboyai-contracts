import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Founding Holder soulbound NFT — MAINNET deploy. READY-TO-RUN PACKAGE.
 * ⚠️ DO NOT RUN without Rowdy's explicit activation word. This script
 * broadcasts REAL transactions on Base mainnet (8453) from the cold
 * LaunchPad wallet.
 *
 * COLD-WALLET DEPLOY-DAY RULE (encoded, fail-closed):
 *   The signer MUST derive to 0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad
 *   (the cold wallet) or the script refuses before any broadcast.
 *   The runner supplies the phrase through the sealed path:
 *     - LP_COLD_OWNER_MNEMONIC is read from PB config in-isolate and
 *       written ONLY into this process's environment as
 *       DEPLOYER_MNEMONIC (never printed, never stored on disk here).
 *     - DEPLOYER_PRIVATE_KEY must be UNSET for the run — hardhat.config
 *       prefers the key when present, and contracts/.env's key derives
 *       to the SEPOLIA rehearsal deployer, not the cold wallet.
 *   Run shape (from contracts/):
 *     env -u DEPLOYER_PRIVATE_KEY DEPLOYER_MNEMONIC=<sealed> \
 *       FOUNDING_MAINNET_CONFIRM=DEPLOY-298 \
 *       npx hardhat run scripts/deploy-founding-mainnet.ts --network base
 *   The arm flag is required in addition to the address check.
 *
 * Deploys PBFoundingHolder with the Sepolia-proven parameters and
 * writes deployments/base-founding-holder.json (the mint script's
 * input). Metadata prerequisite: the 298 numbered JSONs must be live
 * under BASE_URI before minting (see NFT-SOULBOUND-BUILD record).
 */
const NAME = "PoorBoyAI Founding Holder";
const SYMBOL = "PBFH";
const BASE_URI = "https://poorboyai.com/api/storage/launchpad/founding-holder/";
const CAP = 298;
const COLD_WALLET = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";

async function main() {
  if (process.env.FOUNDING_MAINNET_CONFIRM !== "DEPLOY-298") {
    throw new Error("Not armed: set FOUNDING_MAINNET_CONFIRM=DEPLOY-298 (Rowdy's activation word first).");
  }
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 8453) {
    throw new Error(`Mainnet deploy ONLY. Refusing chain ${network.chainId}.`);
  }
  // Fail-closed BEFORE any broadcast: derived signer must be the cold wallet.
  if (deployer.address.toLowerCase() !== COLD_WALLET.toLowerCase()) {
    throw new Error(
      `Derived deployer ${deployer.address} != cold wallet ${COLD_WALLET}. Refusing — check the sealed mnemonic path (DEPLOYER_MNEMONIC set, DEPLOYER_PRIVATE_KEY unset).`,
    );
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer (cold wallet verified):", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH");
  if (balance < ethers.parseEther("0.002")) {
    throw new Error("Cold wallet balance below the 0.002 ETH safety floor for deploy + 298 mints at historical Base gas. Top up first.");
  }
  const out = path.resolve(__dirname, "../deployments/base-founding-holder.json");
  if (fs.existsSync(out)) {
    throw new Error(`${out} already exists — a mainnet deploy was already recorded. Refusing to deploy twice.`);
  }

  const c = await ethers.deployContract("PBFoundingHolder", [NAME, SYMBOL, BASE_URI, CAP]);
  await c.waitForDeployment();
  const address = await c.getAddress();
  const deployTx = c.deploymentTransaction()!;
  const receipt = await deployTx.wait();
  if ((await ethers.provider.getCode(address)) === "0x") throw new Error("No code at collection address");
  if ((await c.owner()) !== deployer.address) throw new Error("owner mismatch");
  if ((await c.supplyCap()) !== BigInt(CAP)) throw new Error("supplyCap mismatch");

  const record = {
    chainId: 8453,
    deployer: deployer.address,
    collection: address,
    params: { name: NAME, symbol: SYMBOL, baseURI: BASE_URI, supplyCap: CAP },
    txs: { deploy: deployTx.hash },
    gas: { deploy: String(receipt!.gasUsed) },
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(out, JSON.stringify(record, null, 2) + "\n");
  console.log("PBFoundingHolder (mainnet):", address, deployTx.hash);
  console.log("Wrote", out, "— next: scripts/mint-founding-mainnet.ts");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
