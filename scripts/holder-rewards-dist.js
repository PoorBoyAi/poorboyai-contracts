// Holder-rewards loop — read-only distribution evaluator
// (2026-12-16). Scans $PBLP + stPBLP Transfer history up to a
// snapshot block, rebuilds every wallet's combined weight (wallet
// $PBLP + stPBLP, staked counting 1:1), reads the loop pot from the
// host ledger, and prints the full input set the isolate needs to
// build the distribution record (weights, pot, live gas quote,
// master balances). It moves NOTHING: no signer, no writes, no
// ledger mutation. The binding gates (pot ≥ 2,000,000 $PBLP, pot
// value ≥ 20× gas, 30-day cadence) are re-checked in-isolate from
// these inputs plus fresh isolate-side prices before any record is
// written (moneyguard.js holderRewardsSetRecord).
const { ethers } = require("ethers");
const { loadLedger, potRaw } = require("./holder-rewards");

const FACTORY = "0x57cd2b67e266945a028f013a60dcaf7e66a67a7d";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const STPBLP = "0x39888960a1fb8077e572b65ecfe0554b415a1af8";
const MASTER = "0xefa099590c45874e844dec6fc862c7141ecf4139";
const RPC = "https://base-rpc.publicnode.com";
// First-Transfer blocks, found 2026-12-16 by walking publicnode
// 50,000-block windows back from head 71,312,504 until two empty
// windows sat below the earliest activity, then binary-searching the
// window. PBLP: 71,227,620 (2026-12-13) · stPBLP: 70,624,826
// (2026-12-07). A start block at or below the true first transfer is
// all the scan needs; both were verified as the FIRST transfer block.
const PBLP_FROM_BLOCK = 71227620;
const STPBLP_FROM_BLOCK = 70624826;
const CHUNK = 50000; // publicnode's eth_getLogs range cap
const PER_LEG_GAS = 65000n; // measured 52,089 for the 1-$PBLP test send + margin
const MIN_HOLDER_RAW = 1000n * 10n ** 18n;
// Mirror of moneyguard.js HOLDER_REWARDS_EXCLUDED — used ONLY for the
// gas-quote leg-count estimate here; the binding exclusion runs
// in-isolate when the record is built.
const EXCLUDED_ESTIMATE = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  FACTORY.toLowerCase(),
  "0x953a8f76a2f190caaa9a35ec0655d9278136c834",
  MASTER.toLowerCase(),
  "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad",
  "0x0bf5e918f5f628cad5e06d5241c8e9c4aa036837",
  "0x63abefb0f8b4b86cb0edbb0b4c15adc7e104c6ea",
  "0x10a455d461867357c30b73332839c385995edeb3",
  "0x3805378c828ca153b2b5755a98a6dd783bbd6cc8",
]);
const FACTORY_ABI = ["function getSpotPrice(address tokenAddress) view returns (uint256)"];
const ERC20_ABI = ["function balanceOf(address) view returns (uint256)"];
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");

async function scanBalances(provider, token, fromBlock, toBlock) {
  const balances = new Map();
  for (let start = fromBlock; start <= toBlock; start += CHUNK) {
    const end = Math.min(start + CHUNK - 1, toBlock);
    const logs = await provider.getLogs({
      address: token,
      topics: [TRANSFER_TOPIC],
      fromBlock: start,
      toBlock: end,
    });
    for (const log of logs) {
      const from = ("0x" + log.topics[1].slice(26)).toLowerCase();
      const to = ("0x" + log.topics[2].slice(26)).toLowerCase();
      const value = BigInt(log.data);
      if (value === 0n) continue;
      if (from !== "0x0000000000000000000000000000000000000000") {
        balances.set(from, (balances.get(from) ?? 0n) - value);
      }
      balances.set(to, (balances.get(to) ?? 0n) + value);
    }
  }
  return balances;
}

async function ethUsdCoinbase() {
  const res = await fetch("https://api.coinbase.com/v2/prices/ETH-USD/spot");
  if (!res.ok) throw new Error(`Coinbase spot HTTP ${res.status}`);
  const body = await res.json();
  const amount = Number(body?.data?.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error("Coinbase spot returned no usable price");
  return amount;
}

async function main() {
  const provider = new ethers.JsonRpcProvider(RPC, 8453);
  const head = await provider.getBlockNumber();
  const snapshotBlock = head - 2; // small reorg margin; the record pins this block
  const pblpBalances = await scanBalances(provider, PBLP, PBLP_FROM_BLOCK, snapshotBlock);
  const stBalances = await scanBalances(provider, STPBLP, STPBLP_FROM_BLOCK, snapshotBlock);

  const weights = {};
  let eligibleEstimate = 0;
  const addrs = new Set([...pblpBalances.keys(), ...stBalances.keys()]);
  for (const addr of addrs) {
    const total = (pblpBalances.get(addr) ?? 0n) + (stBalances.get(addr) ?? 0n);
    if (total <= 0n) continue;
    weights[addr] = total.toString();
    if (total >= MIN_HOLDER_RAW && !EXCLUDED_ESTIMATE.has(addr)) eligibleEstimate += 1;
  }

  const ledger = loadLedger();
  const pot = potRaw(ledger);
  const factory = new ethers.Contract(FACTORY, FACTORY_ABI, provider);
  const pblp = new ethers.Contract(PBLP, ERC20_ABI, provider);
  const spot = await factory.getSpotPrice(PBLP, { blockTag: snapshotBlock });
  const masterPblp = await pblp.balanceOf(MASTER, { blockTag: snapshotBlock });
  const masterEth = await provider.getBalance(MASTER, snapshotBlock);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  const ethUsd = await ethUsdCoinbase();
  // perLegGasWei is the WEI cost of one leg (units × live gas price)
  // — moneyguard's preflight multiplies it against master's ETH.
  const perLegGasWei = PER_LEG_GAS * gasPrice;
  const gasQuoteWei = (perLegGasWei * BigInt(Math.max(eligibleEstimate, 1))).toString();

  console.log(JSON.stringify({
    action: "dist_inputs",
    snapshotBlock,
    weights,
    weightCount: Object.keys(weights).length,
    eligibleEstimate,
    potRaw: pot.toString(),
    masterPblpRaw: masterPblp.toString(),
    masterEthWei: masterEth.toString(),
    spotWei: spot.toString(),
    ethUsd,
    gasPriceWei: gasPrice.toString(),
    perLegGasUnits: PER_LEG_GAS.toString(),
    perLegGasWei: perLegGasWei.toString(),
    gasQuoteWei,
  }));
}

if (require.main === module) {
  main().catch((e) => {
    console.log(JSON.stringify({ action: "error", error: String(e?.message ?? e).slice(0, 300) }));
    process.exit(1);
  });
}

module.exports = { scanBalances, PBLP_FROM_BLOCK, STPBLP_FROM_BLOCK, PER_LEG_GAS };
