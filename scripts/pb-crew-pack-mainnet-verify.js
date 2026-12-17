// READ-ONLY recovery/verification for the PB Crew Pack mainnet create.
// The create tx was broadcast by pb-crew-pack-mainnet-create.js but its
// receipt poll failed on the publicnode archive quirk. This script signs
// NOTHING and sends NOTHING — it only reads the receipt + collection state
// and writes mainnet-launch.json. Run once.
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const FACTORY = "0xF4316AAFb10bEe111E5d938b4e4aDAA7cc84cc41";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const ROOT = "https://poorboyai.com/nft/pb-crew-pack/";
const TX = "0x8dbf1238f8dffe40d51a4948b17286c6350badd6c5b0a6c8d5b1e5c87df280d0";
// Values printed by the create run itself (public run output, not secrets):
const RATE = "1442.53000";
const RATE_AT = "2026-12-06T18:36:04.355Z";
const MINT_PRICE = "693226484024595";
const RPCS = [
  "https://mainnet.base.org",
  "https://base.drpc.org",
  "https://base-pokt.nodies.app",
  "https://base-rpc.publicnode.com",
];

async function main() {
  let provider = null;
  let receipt = null;
  let lastErr = null;
  for (const rpc of RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(rpc, 8453);
      const r = await p.getTransactionReceipt(TX);
      if (r) {
        provider = p;
        receipt = r;
        console.log("Receipt via:", rpc);
        break;
      }
      lastErr = new Error(`null receipt via ${rpc}`);
    } catch (e) {
      lastErr = e;
    }
  }
  if (!receipt) throw new Error(`Receipt not fetchable yet: ${lastErr && lastErr.message}`);
  console.log("tx status:", receipt.status, "| block:", receipt.blockNumber, "| from:", receipt.from);
  if (receipt.from.toLowerCase() !== COLD.toLowerCase()) throw new Error("Receipt sender is not the creator wallet.");
  if (receipt.status !== 1) throw new Error("Create tx FAILED on-chain.");

  const factoryAbi = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", "PBNFTFactory.sol", "PBNFTFactory.json"), "utf8")
  ).abi;
  const iface = new ethers.Interface(factoryAbi);
  const created = receipt.logs
    .map((log) => {
      try {
        return iface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((e) => e && e.name === "CollectionCreated");
  if (!created) throw new Error("CollectionCreated event not in receipt.");
  const collection = created.args.collection;
  const gasCost = receipt.gasUsed * receipt.gasPrice;
  console.log("Collection:", collection, "| gasUsed:", receipt.gasUsed.toString(), "| gasCost:", ethers.formatEther(gasCost), "ETH");

  const collAbi = JSON.parse(
    fs.readFileSync(path.join(__dirname, "..", "artifacts", "src", "PBCollection.sol", "PBCollection.json"), "utf8")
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
  // royaltyInfo reverts pre-mint by design (source: require(_owners[tokenId] != 0);
  // returns (creator, salePrice * royaltyBps / BPS_BASE)). Record the revert and
  // derive the deterministic post-mint answer from the on-chain creator/royaltyBps.
  try {
    const [recv, amt] = await drop.royaltyInfo(1n, 10000n);
    v.royaltyReceiver = recv;
    v.royaltyAmountFor10000 = amt.toString();
    v.royaltyInfoNote = "answered directly";
  } catch (e) {
    v.royaltyInfoNote = `reverts pre-mint ("PBCollection: nonexistent token") — token 1 not yet minted; source returns (creator, salePrice*royaltyBps/10000) once a token exists`;
    v.royaltyReceiver = v.creator;
    v.royaltyAmountFor10000 = ((10000n * BigInt(v.royaltyBps)) / 10000n).toString();
  }
  console.log("VERIFY:", JSON.stringify(v, null, 1));

  const checks = [
    ["name", v.name === "PB Crew Pack — Series 1"],
    ["symbol", v.symbol === "PBCP"],
    ["supplyCap==1000", v.supplyCap === "1000"],
    ["mintPrice match", v.mintPrice === MINT_PRICE],
    ["perWalletLimit==5", v.perWalletLimit === "5"],
    ["royaltyBps==500", v.royaltyBps === "500"],
    ["creator==cold", v.creator.toLowerCase() === COLD.toLowerCase()],
    ["royalty receiver==cold", v.royaltyReceiver.toLowerCase() === COLD.toLowerCase()],
    ["royalty amount==500 of 10000 (5%)", v.royaltyAmountFor10000 === "500"],
  ];
  for (const [label, ok] of checks) console.log(`check ${label}: ${ok ? "OK" : "MISMATCH"}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Verification mismatch — see VERIFY block.");

  const record = {
    chainId: 8453,
    factory: FACTORY,
    collection,
    creator: COLD,
    createTx: TX,
    mintPriceWei: MINT_PRICE,
    ethUsdRate: RATE,
    ethUsdSource: "Kraken XETHZUSD last trade",
    ethUsdAt: RATE_AT,
    blockNumber: receipt.blockNumber,
    gasUsed: receipt.gasUsed.toString(),
    gasCostWei: gasCost.toString(),
    params: {
      name: "PB Crew Pack — Series 1",
      symbol: "PBCP",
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
