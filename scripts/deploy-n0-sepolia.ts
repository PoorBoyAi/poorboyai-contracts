import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * N0 Base Sepolia deploy + smoke — LaunchPad NFT lane.
 *
 * TESTNET ONLY: refuses to run on any chain other than 84532.
 * Uses DEPLOYER_PRIVATE_KEY from .env — the same testnet-only key as the
 * token lane's W0 deploy (0xAD7A…90F1, see BUILD_NOTES). No production
 * key is involved, ever; the mainnet factory deploy (N4) runs from the
 * cold LaunchPad owner key under separate orders, not this script.
 *
 * Steps: deploy PBCollection implementation (born locked) → deploy
 * PBNFTFactory → verify code + state on-chain → create a probe drop →
 * mint 2 → verify the 95/5 accrual split → claim creator proceeds →
 * claim platform fees → reveal. Writes deployments/base-sepolia-nft.json
 * with every address and transaction hash.
 *
 * FAIL-CLOSED: a zero deployer balance stops the run before any deploy
 * is attempted (fund the testnet deployer from a faucet first).
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(
      `N0 deploy is Base Sepolia ONLY. Refusing chain ${network.chainId}.`,
    );
  }
  const expected = process.env.BASE_SEPOLIA_DEPLOYER_ADDRESS;
  if (expected && deployer.address.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `Deployer ${deployer.address} does not match BASE_SEPOLIA_DEPLOYER_ADDRESS ${expected}. Refusing.`,
    );
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH (testnet)");
  if (balance === 0n) {
    throw new Error(
      "Deployer has no Base Sepolia ETH. Fund it from a faucet first.",
    );
  }

  const record: Record<string, unknown> = {
    chainId: 84532,
    deployer: deployer.address,
    txs: {} as Record<string, string>,
  };
  const txs = record.txs as Record<string, string>;

  // ── Deploy implementation + factory ───────────────────────────────────
  const impl = await ethers.deployContract("PBCollection");
  await impl.waitForDeployment();
  txs.implementationDeploy = impl.deploymentTransaction()!.hash;
  record.implementation = await impl.getAddress();
  console.log("PBCollection implementation:", record.implementation, txs.implementationDeploy);

  const factory = await ethers.deployContract("PBNFTFactory", [
    record.implementation,
  ]);
  await factory.waitForDeployment();
  txs.factoryDeploy = factory.deploymentTransaction()!.hash;
  record.nftFactory = await factory.getAddress();
  console.log("PBNFTFactory:", record.nftFactory, txs.factoryDeploy);

  // On-chain existence + state proof.
  for (const [name, addr] of [
    ["implementation", record.implementation],
    ["nftFactory", record.nftFactory],
  ] as const) {
    const code = await ethers.provider.getCode(addr as string);
    if (code === "0x") throw new Error(`${name} has no code on-chain`);
    console.log(`${name} code bytes:`, (code.length - 2) / 2);
  }
  if ((await impl.initialized()) !== true) {
    throw new Error("Implementation is not locked (initialized != true)");
  }
  if ((await factory.platformFeeBps()) !== 500n) {
    throw new Error("Factory platform fee is not the locked 5% default");
  }
  if ((await factory.owner()) !== deployer.address) {
    throw new Error("Factory owner is not the deployer");
  }
  console.log("Implementation locked; factory fee 5%; owner = deployer.");

  // ── Smoke: create probe drop → mint → split → claims → reveal ────────
  const now = BigInt(Math.floor(Date.now() / 1000));
  const createTx = await factory.createCollection({
    creator: ethers.ZeroAddress, // factory overwrites with msg.sender
    name: "N0 Probe",
    symbol: "N0P",
    description: "LaunchPad NFT lane N0 Sepolia smoke drop",
    baseURI: "https://poorboyai.pages.dev/nft/n0-probe/",
    placeholderURI: "https://poorboyai.pages.dev/nft/n0-probe/unrevealed.json",
    contractURI_: "https://poorboyai.pages.dev/nft/n0-probe/collection.json",
    supplyCap: 10n,
    mintPrice: ethers.parseEther("0.001"),
    allowlistPrice: ethers.parseEther("0.001"),
    startTime: now - 60n,
    endTime: now + 7n * 86_400n,
    allowlistEndTime: 0n,
    perWalletLimit: 5n,
    reserveAmount: 1n,
    royaltyBps: 500n,
    allowlistRoot: ethers.ZeroHash,
  });
  const createReceipt = await createTx.wait();
  txs.createCollection = createReceipt!.hash;
  const created = createReceipt!.logs
    .map((log) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "CollectionCreated");
  const dropAddress = created.args.collection as string;
  record.probeCollection = dropAddress;
  console.log("Probe collection (clone):", dropAddress, txs.createCollection);

  const drop = await ethers.getContractAt("PBCollection", dropAddress);
  const mintTx = await drop.mint(2n, { value: ethers.parseEther("0.002") });
  txs.mint = (await mintTx.wait())!.hash;
  console.log("Mint 2:", txs.mint);

  const platformOwed = await drop.platformFeesOwed();
  const creatorOwed = await drop.creatorProceedsOwed();
  console.log(
    "Accrual split — platform:",
    ethers.formatEther(platformOwed),
    "creator:",
    ethers.formatEther(creatorOwed),
  );
  if (platformOwed !== ethers.parseEther("0.0001")) {
    throw new Error("Platform accrual is not exactly 5% of 0.002 ETH");
  }
  if (creatorOwed !== ethers.parseEther("0.0019")) {
    throw new Error("Creator accrual is not exactly 95% of 0.002 ETH");
  }
  if ((await drop.tokenURI(1n)) !== "https://poorboyai.pages.dev/nft/n0-probe/unrevealed.json") {
    throw new Error("Pre-reveal tokenURI is not the placeholder");
  }

  const claimCreatorTx = await drop.claimCreatorProceeds();
  txs.claimCreatorProceeds = (await claimCreatorTx.wait())!.hash;
  const claimPlatformTx = await drop.claimPlatformFees();
  txs.claimPlatformFees = (await claimPlatformTx.wait())!.hash;
  console.log("Claims:", txs.claimCreatorProceeds, txs.claimPlatformFees);
  if ((await drop.creatorProceedsOwed()) !== 0n) {
    throw new Error("Creator proceeds not zeroed after claim");
  }
  if ((await drop.platformFeesOwed()) !== 0n) {
    throw new Error("Platform fees not zeroed after claim");
  }

  const revealTx = await drop.reveal();
  txs.reveal = (await revealTx.wait())!.hash;
  const revealedURI = await drop.tokenURI(1n);
  console.log("Reveal:", txs.reveal, "→ tokenURI(1):", revealedURI);
  if (revealedURI !== "https://poorboyai.pages.dev/nft/n0-probe/1.json") {
    throw new Error("Post-reveal tokenURI mismatch");
  }

  record.finalState = {
    totalMinted: (await drop.totalMinted()).toString(),
    creatorProceedsOwed: "0",
    platformFeesOwed: "0",
    revealed: await drop.revealed(),
    tokenURI1: revealedURI,
  };
  console.log("Final drop state:", record.finalState);

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "base-sepolia-nft.json"),
    JSON.stringify(record, null, 2),
  );
  console.log("\nWrote deployments/base-sepolia-nft.json");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
