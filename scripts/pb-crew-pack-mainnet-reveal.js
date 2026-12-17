// PB CREW PACK — Base MAINNET collection REVEAL (2026-12-06).
// The creator step sequenced after the first rip (Rowdy ripped pack #1,
// D1 lp_pack_purchases id 2, ripped_at 2026-12-06T19:25:20Z). The
// creator/cold wallet was created on Digi's side during the LaunchPad
// build; its mnemonic sits sealed in contracts/.env.launch and is loaded
// IN-PROCESS ONLY — never printed, echoed, logged, or written anywhere.
// Pattern follows scripts/pb-crew-pack-mainnet-create.js: derive signer,
// ASSERT it equals the cold wallet before any transaction. Signs exactly
// ONE reveal() call on the collection. Nothing else.
// Usage: node scripts/pb-crew-pack-mainnet-reveal.js
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const COLLECTION = "0x51fAa673f9eCb7F44725B888a7f0E64151D5C4ED";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const ROOT = "https://poorboyai.com/nft/pb-crew-pack/";
const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];

function loadMnemonic() {
  const envPath = path.join(__dirname, "..", ".env.launch");
  const text = fs.readFileSync(envPath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^DEPLOYER_MNEMONIC\s*=\s*(.+)$/);
    if (m) {
      let v = m[1].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      return v;
    }
  }
  throw new Error("DEPLOYER_MNEMONIC not found in .env.launch");
}

async function main() {
  // Connect (publicnode first — mainnet.base.org 403s intermittently).
  let provider = null;
  let lastErr = null;
  for (const rpc of RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(rpc, 8453);
      const net = await p.getNetwork();
      if (Number(net.chainId) !== 8453) throw new Error(`chainId ${net.chainId} != 8453`);
      provider = p;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!provider) throw new Error(`No Base RPC reachable: ${lastErr && lastErr.message}`);

  const mnemonic = loadMnemonic();
  const wallet = ethers.Wallet.fromPhrase(mnemonic).connect(provider);
  if (wallet.address.toLowerCase() !== COLD.toLowerCase())
    throw new Error(`Derived signer ${wallet.address} != creator/cold wallet. Refusing.`);
  console.log("Signer (asserted == creator/cold):", wallet.address);
  console.log("ChainId: 8453 OK; Collection:", COLLECTION);
  const code = await provider.getCode(COLLECTION);
  if (!code || code === "0x") throw new Error("No code at collection address. Refusing.");

  const collAbi = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "src", "PBCollection.sol", "PBCollection.json"),
      "utf8"
    )
  ).abi;
  const drop = new ethers.Contract(COLLECTION, collAbi, wallet);

  // Pre-state: must be the creator, unrevealed, with the expected baseURI.
  const creator = await drop.creator();
  if (creator.toLowerCase() !== COLD.toLowerCase())
    throw new Error(`On-chain creator ${creator} != cold wallet. Refusing.`);
  const baseURI = await drop.baseURI();
  if (baseURI !== ROOT) throw new Error(`baseURI mismatch: ${baseURI}. Refusing.`);
  const revealedBefore = await drop.revealed();
  console.log("revealed (before):", revealedBefore);
  if (revealedBefore) throw new Error("Collection already revealed. Nothing to do — stopping.");
  const totalMinted = await drop.totalMinted();
  console.log("totalMinted:", totalMinted.toString());
  console.log("tokenURI(1) pre-reveal:", await drop.tokenURI(1n));

  const balance = await provider.getBalance(COLD);
  console.log("Creator wallet balance:", ethers.formatEther(balance), "ETH");
  const gasEstimate = await drop.reveal.estimateGas();
  const fee = await provider.getFeeData();
  const price = fee.gasPrice ?? fee.maxFeePerGas;
  const estCost = gasEstimate * price;
  const required = (estCost * 120n) / 100n; // 20% headroom
  console.log(
    `Gas estimate: ${gasEstimate} @ ${ethers.formatUnits(price, "gwei")} gwei -> est ${ethers.formatEther(estCost)} ETH`
  );
  if (balance < required)
    throw new Error(
      `Balance ${ethers.formatEther(balance)} ETH cannot cover gas (need ~${ethers.formatEther(required)} ETH with headroom). Aborting — no tx sent.`
    );

  console.log("Sending reveal()…");
  const tx = await drop.reveal();
  console.log("reveal tx:", tx.hash);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`Reveal tx failed on-chain: ${tx.hash}`);
  const gasCost = receipt.gasUsed * receipt.gasPrice;
  console.log("block:", receipt.blockNumber, "| gasUsed:", receipt.gasUsed.toString(), "| gasCost:", ethers.formatEther(gasCost), "ETH");

  // On-chain verification reads.
  const revealedAfter = await drop.revealed();
  const uri1 = await drop.tokenURI(1n);
  const uri5 = await drop.tokenURI(5n);
  console.log("revealed (after):", revealedAfter);
  console.log("tokenURI(1):", uri1);
  console.log("tokenURI(5):", uri5);
  const checks = [
    ["revealed==true", revealedAfter === true],
    ["tokenURI(1)==baseURI+1.json", uri1 === ROOT + "1.json"],
    ["tokenURI(5)==baseURI+5.json", uri5 === ROOT + "5.json"],
  ];
  for (const [label, ok] of checks) console.log(`check ${label}: ${ok ? "OK" : "MISMATCH"}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-reveal verification mismatch — see above.");

  const record = {
    tx: tx.hash,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    gasCostWei: gasCost.toString(),
    revealedBefore: false,
    revealedAfter: true,
    tokenURI1: uri1,
    tokenURI5: uri5,
    executedBy: "Digi (sealed in-process signing, creator step after first rip)",
    executedAt: new Date().toISOString(),
  };

  // Extend (never overwrite) the create record in mainnet-launch.json.
  const out = path.join(process.env.HOME, "workspace/your_files/pb-crew-pack-2026-12-05/mainnet-launch.json");
  const launch = JSON.parse(fs.readFileSync(out, "utf8"));
  if (launch.collection.toLowerCase() !== COLLECTION.toLowerCase())
    throw new Error("mainnet-launch.json collection mismatch. Refusing to extend.");
  launch.reveal = record;
  fs.writeFileSync(out, JSON.stringify(launch, null, 1));
  console.log("Launch record extended:", out);
  console.log("RESULT_JSON:", JSON.stringify(record));
}

main().catch((e) => {
  console.error("ERROR:", e.message || e);
  process.exit(1);
});
