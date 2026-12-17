// PB CREW PACK — read-only verification of the mainnet reveal tx.
// The reveal tx was broadcast by pb-crew-pack-mainnet-reveal.js; its
// tx.wait() died on a publicnode archive-token quirk. This script only
// READS: receipt + revealed flag + tokenURIs, across several RPCs.
// No signing, no transactions. Usage: node scripts/pb-crew-pack-mainnet-reveal-verify.js
const { ethers } = require("ethers");
const fs = require("fs");
const path = require("path");

const COLLECTION = "0x51fAa673f9eCb7F44725B888a7f0E64151D5C4ED";
const TX = "0x91a7b4ba68cec0b6725d4c9a75ff450c9f78f81cf8adde154947f47ebc97a899";
const ROOT = "https://poorboyai.com/nft/pb-crew-pack/";
const RPCS = [
  "https://mainnet.base.org",
  "https://base.drpc.org",
  "https://base-rpc.publicnode.com",
  "https://base-pokt.nodies.app",
];

async function main() {
  const collAbi = JSON.parse(
    fs.readFileSync(
      path.join(__dirname, "..", "artifacts", "src", "PBCollection.sol", "PBCollection.json"),
      "utf8"
    )
  ).abi;

  let receipt = null;
  let drop = null;
  let usedRpc = null;
  let lastErr = null;
  for (const rpc of RPCS) {
    try {
      const p = new ethers.JsonRpcProvider(rpc, 8453);
      const net = await p.getNetwork();
      if (Number(net.chainId) !== 8453) throw new Error(`chainId ${net.chainId}`);
      const r = await p.getTransactionReceipt(TX);
      if (!r) throw new Error("receipt not found yet");
      receipt = r;
      drop = new ethers.Contract(COLLECTION, collAbi, p);
      usedRpc = rpc;
      break;
    } catch (e) {
      lastErr = e;
    }
  }
  if (!receipt) throw new Error(`No RPC returned the receipt: ${lastErr && lastErr.message}`);

  const gasCost = receipt.gasUsed * receipt.gasPrice;
  console.log("RPC used:", usedRpc);
  console.log("tx status:", receipt.status, "| block:", receipt.blockNumber, "| gasUsed:", receipt.gasUsed.toString(), "| gasCost:", ethers.formatEther(gasCost), "ETH");

  // Confirm the Revealed event is in the logs.
  const iface = new ethers.Interface(collAbi);
  let revealedEvent = false;
  for (const log of receipt.logs) {
    try {
      const parsed = iface.parseLog({ topics: log.topics, data: log.data });
      if (parsed && parsed.name === "Revealed") revealedEvent = true;
    } catch {}
  }
  console.log("Revealed event in logs:", revealedEvent);

  const revealed = await drop.revealed();
  const uri1 = await drop.tokenURI(1n);
  const uri5 = await drop.tokenURI(5n);
  console.log("revealed():", revealed);
  console.log("tokenURI(1):", uri1);
  console.log("tokenURI(5):", uri5);

  const checks = [
    ["tx status==1", receipt.status === 1],
    ["Revealed event present", revealedEvent],
    ["revealed==true", revealed === true],
    ["tokenURI(1)==baseURI+1.json", uri1 === ROOT + "1.json"],
    ["tokenURI(5)==baseURI+5.json", uri5 === ROOT + "5.json"],
  ];
  for (const [label, ok] of checks) console.log(`check ${label}: ${ok ? "OK" : "MISMATCH"}`);
  if (checks.some(([, ok]) => !ok)) throw new Error("Verification mismatch — see above.");

  console.log(
    "RESULT_JSON:",
    JSON.stringify({
      tx: TX,
      blockNumber: receipt.blockNumber,
      gasUsed: receipt.gasUsed.toString(),
      gasCostWei: gasCost.toString(),
      revealedEvent,
      revealedAfter: revealed,
      tokenURI1: uri1,
      tokenURI5: uri5,
      rpcUsed: usedRpc,
    })
  );
}

main().catch((e) => {
  console.error("ERROR:", e.message || e);
  process.exit(1);
});
