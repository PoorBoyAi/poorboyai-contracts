// Deploy the LaunchPad NFT lane (PBCollection implementation + PBNFTFactory)
// to Base MAINNET — N4 arm, Rowdy's explicit call 2026-11-16.
// The contracts are byte-identical to the Base Sepolia deployment of
// 2026-11-04 (deployments/base-sepolia-nft.json); no code changes.
//
// Signer law (fail-closed, same shape as claim-creator-fees.js): the sealed
// mnemonic arrives ONLY via process env (DEPLOYER_MNEMONIC, sourced from
// contracts/.env.launch by the runner — never printed, never stored here).
// The derived signer MUST equal the cold LaunchPad wallet or the script
// refuses before any broadcast. Plain ethers: no dotenv is loaded, so the
// Sepolia key in contracts/.env can never win. No Hardhat.
//
// Usage: NFT_FACTORY_MAINNET_CONFIRM=DEPLOY-FACTORY DEPLOYER_MNEMONIC=<sealed> \
//   node scripts/deploy-nft-factory-mainnet.js
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const RPC = "https://base-rpc.publicnode.com";
const RECORD = path.join(__dirname, "..", "deployments", "base-nft.json");

function artifact(rel) {
  return JSON.parse(fs.readFileSync(path.join(__dirname, "..", rel), "utf8"));
}

async function main() {
  if (process.env.NFT_FACTORY_MAINNET_CONFIRM !== "DEPLOY-FACTORY") {
    throw new Error("Not armed: NFT_FACTORY_MAINNET_CONFIRM=DEPLOY-FACTORY required.");
  }
  if (fs.existsSync(RECORD)) {
    throw new Error(`${RECORD} already exists — a mainnet NFT factory deploy was already recorded. Refusing to deploy twice.`);
  }
  const provider = new ethers.JsonRpcProvider(RPC, 8453);
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== 8453) {
    throw new Error(`Mainnet deploy ONLY. Refusing chain ${network.chainId}.`);
  }
  const wallet = ethers.Wallet.fromPhrase(process.env.DEPLOYER_MNEMONIC).connect(provider);
  if (wallet.address.toLowerCase() !== COLD.toLowerCase()) {
    throw new Error(`Derived signer ${wallet.address} != cold wallet. Refusing.`);
  }
  const balance = await provider.getBalance(COLD);
  console.log("Deployer (cold wallet verified):", wallet.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH");
  if (balance < ethers.parseEther("0.002")) {
    throw new Error("Cold wallet balance below the 0.002 ETH safety floor. Top up first.");
  }

  const implArt = artifact("artifacts/src/PBCollection.sol/PBCollection.json");
  const factoryArt = artifact("artifacts/src/PBNFTFactory.sol/PBNFTFactory.json");

  // ── Deploy implementation (born locked) ──────────────────────────────
  const implFactory = new ethers.ContractFactory(implArt.abi, implArt.bytecode, wallet);
  const impl = await implFactory.deploy();
  const implReceipt = await impl.deploymentTransaction().wait();
  if (implReceipt.status !== 1) throw new Error("Implementation deploy tx failed");
  const implAddress = await impl.getAddress();
  console.log("PBCollection implementation:", implAddress, implReceipt.hash, "block", implReceipt.blockNumber);

  // ── Deploy factory ───────────────────────────────────────────────────
  const factoryFactory = new ethers.ContractFactory(factoryArt.abi, factoryArt.bytecode, wallet);
  const factory = await factoryFactory.deploy(implAddress);
  const factoryReceipt = await factory.deploymentTransaction().wait();
  if (factoryReceipt.status !== 1) throw new Error("Factory deploy tx failed");
  const factoryAddress = await factory.getAddress();
  console.log("PBNFTFactory:", factoryAddress, factoryReceipt.hash, "block", factoryReceipt.blockNumber);

  // ── On-chain existence + state proof (mirrors the N0 Sepolia checks) ─
  for (const [name, addr] of [["implementation", implAddress], ["nftFactory", factoryAddress]]) {
    const code = await provider.getCode(addr);
    if (code === "0x") throw new Error(`${name} has no code on-chain`);
    console.log(`${name} code bytes:`, (code.length - 2) / 2);
  }
  if ((await impl.initialized()) !== true) throw new Error("Implementation is not locked (initialized != true)");
  if ((await factory.platformFeeBps()) !== 500n) throw new Error("Factory platform fee is not the locked 5% default");
  if ((await factory.owner()).toLowerCase() !== COLD.toLowerCase()) throw new Error("Factory owner is not the cold wallet");
  if ((await factory.collectionImplementation()).toLowerCase() !== implAddress.toLowerCase()) {
    throw new Error("Factory collectionImplementation does not point at the deployed implementation");
  }
  console.log("Implementation locked; factory fee 5%; owner = cold wallet; implementation wired.");

  // ── Creation-readiness proof: eth_call simulation, NO broadcast ──────
  // N0-proven parameter shapes. A static call executes the clone deploy +
  // initialize in the EVM sandbox and returns the would-be collection
  // address; nothing is created on-chain and no public drop exists.
  const now = BigInt(Math.floor(Date.now() / 1000));
  const simulated = await factory.createCollection.staticCall({
    creator: ethers.ZeroAddress, // factory overwrites with msg.sender
    name: "Readiness Probe",
    symbol: "RDYP",
    description: "Mainnet arm readiness simulation — not a real drop",
    baseURI: "https://poorboyai.com/nft/readiness-probe/",
    placeholderURI: "https://poorboyai.com/nft/readiness-probe/unrevealed.json",
    contractURI_: "https://poorboyai.com/nft/readiness-probe/collection.json",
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
  if (!simulated || simulated === ethers.ZeroAddress) throw new Error("createCollection simulation returned no collection address");
  if ((await provider.getCode(simulated)) !== "0x") throw new Error("Simulation address unexpectedly has code — simulation leaked?");
  console.log("createCollection simulation OK — would-be collection:", simulated, "(no code on-chain, nothing created)");

  const record = {
    chainId: 8453,
    deployer: wallet.address,
    txs: {
      implementationDeploy: implReceipt.hash,
      factoryDeploy: factoryReceipt.hash,
    },
    implementation: implAddress,
    nftFactory: factoryAddress,
    factoryDeployBlock: factoryReceipt.blockNumber,
    gas: {
      implementationDeploy: String(implReceipt.gasUsed),
      factoryDeploy: String(factoryReceipt.gasUsed),
    },
    creationSimulation: { simulatedCollection: simulated, broadcast: false },
    deployedAt: new Date().toISOString(),
  };
  fs.writeFileSync(RECORD, JSON.stringify(record, null, 2) + "\n");
  console.log("Wrote", RECORD);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
