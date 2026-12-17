// PB CREW PACK — Base MAINNET createCollection (Step B, 2026-12-06).
// Rowdy ordered Digi to execute this launch himself ("You fill all that out
// and launch it", 2026-12-06). The creator/cold wallet was created on Digi's
// side during the LaunchPad build; its mnemonic sits sealed in
// contracts/.env.launch and is loaded IN-PROCESS ONLY — never printed,
// echoed, logged, or written anywhere. Pattern follows
// scripts/claim-creator-fees.js: derive signer, ASSERT it equals the cold
// wallet before any transaction. Signs exactly ONE createCollection call.
// Usage: node scripts/pb-crew-pack-mainnet-create.js
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const FACTORY = "0xF4316AAFb10bEe111E5d938b4e4aDAA7cc84cc41";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const ROOT = "https://poorboyai.com/nft/pb-crew-pack/";
const RPCS = ["https://base-rpc.publicnode.com", "https://mainnet.base.org"];
const NAME = "PB Crew Pack — Series 1";
const SYMBOL = "PBCP";
const DESCRIPTION =
  "The PoorBoyAI agent family as collectible cards: Rowdy (Legendary), PB (Epic), Digi and Codie (Rare), Scout, Hype, Sage, Glitch and Patch (Common). 1,000 pieces across 9 designs, minted on Base via the PoorBoyAI LaunchPad NFT lane. Pack odds are published on the pack and in pack.json — the odds printed are the odds that run.";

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

// Exact decimal math: rate string -> wei for $1.00 (no float rounding drift).
function weiForOneDollar(rateStr) {
  const [intPart, fracPart = ""] = rateStr.split(".");
  const scale = 10n ** BigInt(fracPart.length);
  const numer = BigInt(intPart) * scale + BigInt(fracPart || "0"); // rate * scale
  // wei = 1e18 / rate = 1e18 * scale / numer
  return (10n ** 18n * scale) / numer;
}

async function krakenRate() {
  const res = await fetch("https://api.kraken.com/0/public/Ticker?pair=XETHZUSD");
  if (!res.ok) throw new Error(`Kraken HTTP ${res.status}`);
  const j = await res.json();
  if (j.error && j.error.length) throw new Error(`Kraken error: ${j.error.join(",")}`);
  return j.result.XETHZUSD.c[0]; // last trade price, string
}

async function main() {
  // Cross-check factory against the deployment record.
  const deployRec = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "deployments", "base-nft.json"), "utf8")
  );
  if (deployRec.nftFactory.toLowerCase() !== FACTORY.toLowerCase())
    throw new Error("Factory mismatch vs deployments/base-nft.json. Refusing.");
  if (deployRec.chainId !== 8453) throw new Error("Deployment record chainId is not 8453. Refusing.");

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
  console.log("ChainId: 8453 OK; Factory (asserted vs deployment record):", FACTORY);
  const code = await provider.getCode(FACTORY);
  if (!code || code === "0x") throw new Error("No code at factory address. Refusing.");

  // Live rate -> mintPrice ($1.00 per token), computed in code.
  const rateStr = await krakenRate();
  const rateAt = new Date().toISOString();
  const mintPrice = weiForOneDollar(rateStr);
  console.log(`ETH/USD (Kraken XETHZUSD last): ${rateStr} @ ${rateAt}`);
  console.log("mintPrice wei ($1.00/token):", mintPrice.toString());

  const balance = await provider.getBalance(COLD);
  console.log("Creator wallet balance:", ethers.formatEther(balance), "ETH");

  const factoryAbi = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "src", "PBNFTFactory.sol", "PBNFTFactory.json"),
      "utf8"
    )
  ).abi;
  const factory = new ethers.Contract(FACTORY, factoryAbi, wallet);

  const now = BigInt(Math.floor(Date.now() / 1000));
  const params = {
    creator: ethers.ZeroAddress, // factory overwrites with msg.sender (Sepolia proof shape)
    name: NAME,
    symbol: SYMBOL,
    description: DESCRIPTION,
    baseURI: ROOT,
    placeholderURI: ROOT + "unrevealed.json",
    contractURI_: ROOT + "collection.json",
    supplyCap: 1000n,
    mintPrice,
    allowlistPrice: 0n,
    startTime: now - 60n,
    endTime: now + 30n * 86400n,
    allowlistEndTime: 0n,
    perWalletLimit: 5n,
    reserveAmount: 0n,
    royaltyBps: 500n,
    allowlistRoot: ethers.ZeroHash,
  };

  const gasEstimate = await factory.createCollection.estimateGas(params);
  const fee = await provider.getFeeData();
  const price = fee.gasPrice ?? fee.maxFeePerGas;
  const estCost = gasEstimate * price;
  const required = (estCost * 120n) / 100n; // 20% headroom for the affordability check
  console.log(
    `Gas estimate: ${gasEstimate} @ ${ethers.formatUnits(price, "gwei")} gwei -> est ${ethers.formatEther(estCost)} ETH`
  );
  if (balance < required)
    throw new Error(
      `Balance ${ethers.formatEther(balance)} ETH cannot cover gas (need ~${ethers.formatEther(required)} ETH with headroom). Aborting — no tx sent.`
    );

  console.log("Sending createCollection…");
  const tx = await factory.createCollection(params);
  console.log("create tx:", tx.hash);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`Create tx failed on-chain: ${tx.hash}`);
  const created = receipt.logs
    .map((log) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((e) => e && e.name === "CollectionCreated");
  if (!created) throw new Error("CollectionCreated event not found in receipt logs.");
  const collection = created.args.collection;
  const gasCost = receipt.gasUsed * receipt.gasPrice;
  console.log("Collection:", collection, "| block:", receipt.blockNumber, "| gasUsed:", receipt.gasUsed.toString(), "| gasCost:", ethers.formatEther(gasCost), "ETH");

  // On-chain verification reads.
  const collAbi = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "src", "PBCollection.sol", "PBCollection.json"),
      "utf8"
    )
  ).abi;
  const drop = new ethers.Contract(collection, collAbi, provider);
  const v = {};
  v.name = await drop.name();
  v.symbol = await drop.symbol();
  v.supplyCap = (await drop.supplyCap()).toString();
  v.mintPrice = (await drop.mintPrice()).toString();
  v.perWalletLimit = (await drop.perWalletLimit()).toString();
  v.royaltyBps = (await drop.royaltyBps()).toString();
  v.creator = await drop.creator();
  v.baseURI = await drop.baseURI();
  v.placeholderURI = await drop.placeholderURI();
  v.totalMinted = (await drop.totalMinted()).toString();
  const [recv, amt] = await drop.royaltyInfo(1n, 10000n);
  v.royaltyReceiver = recv;
  v.royaltyAmountFor10000 = amt.toString();
  console.log("VERIFY:", JSON.stringify(v, null, 1));

  const checks = [
    ["name", v.name === NAME],
    ["symbol", v.symbol === SYMBOL],
    ["supplyCap==1000", v.supplyCap === "1000"],
    ["mintPrice match", v.mintPrice === mintPrice.toString()],
    ["perWalletLimit==5", v.perWalletLimit === "5"],
    ["royaltyBps==500", v.royaltyBps === "500"],
    ["creator==cold", v.creator.toLowerCase() === COLD.toLowerCase()],
    ["royalty receiver==cold", v.royaltyReceiver.toLowerCase() === COLD.toLowerCase()],
    ["royalty amount==500 of 10000 (5%)", v.royaltyAmountFor10000 === "500"],
  ];
  for (const [label, ok] of checks) console.log(`check ${label}: ${ok ? "OK" : "MISMATCH"}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Post-create verification mismatch — see VERIFY block above.");

  const record = {
    chainId: 8453,
    factory: FACTORY,
    collection,
    creator: COLD,
    createTx: tx.hash,
    mintPriceWei: mintPrice.toString(),
    ethUsdRate: rateStr,
    ethUsdSource: "Kraken XETHZUSD last trade",
    ethUsdAt: rateAt,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    gasCostWei: gasCost.toString(),
    params: {
      name: NAME,
      symbol: SYMBOL,
      supplyCap: 1000,
      perWalletLimit: 5,
      royaltyBps: 500,
      windowDays: 30,
      baseURI: ROOT,
      placeholderURI: ROOT + "unrevealed.json",
      contractURI: ROOT + "collection.json",
    },
    verification: v,
    executedBy: "Digi (sealed in-process signing, Rowdy's order 2026-12-06)",
    executedAt: new Date().toISOString(),
  };
  const out = path.join(process.env.HOME, "workspace/your_files/pb-crew-pack-2026-12-05/mainnet-launch.json");
  fs.writeFileSync(out, JSON.stringify(record, null, 1));
  console.log("Launch record written:", out);
  console.log("RESULT_JSON:", JSON.stringify(record));
}

main().catch((e) => {
  console.error("ERROR:", e.message || e);
  process.exit(1);
});
