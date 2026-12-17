// PBBatchSend caller utility (Digi-side, 2026-12-06 wave).
//
// Builds a batch from a simple JSON list file and drives PBBatchSend:
//   node scripts/batch-send.js --file legs.json [--execute] [--network base-sepolia]
//
// Legs file: a JSON array of
//   { "token": "0x…token address…" | "ETH", "to": "0x…recipient…",
//     "amount": "12.5" }                       // human units (decimals-aware)
//   { "token": "0x…", "to": "0x…", "amountRaw": "12500000" }  // or raw units
//
// Default is DRY-RUN: prints the review table (per-token totals, balance
// and allowance checks, approvals that would be sent) and sends nothing.
// --execute sends exact-total approvals for any shortfall, static-calls
// the batch (must pass), sends it, and verifies recipient deltas.
//
// NETWORKS: base-sepolia executes (batch address read from
// deployments/base-sepolia-batch-send.json). BASE MAINNET IS HARD-BLOCKED
// for execution in this wave — mainnet deploy + sends wait for Rowdy's
// word. A mainnet dry-run works once BATCH_SEND_MAINNET is set in .env.
//
// NOT wired into the bot, the signer, or any Telegram command.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const NETWORKS = {
  "base-sepolia": {
    chainId: 84532,
    rpc: "https://base-sepolia-rpc.publicnode.com",
    batchSend: () => {
      const p = path.join(__dirname, "..", "deployments", "base-sepolia-batch-send.json");
      return JSON.parse(fs.readFileSync(p, "utf8")).batchSend;
    },
    executable: true,
  },
  base: {
    chainId: 8453,
    rpc: "https://mainnet.base.org",
    batchSend: () => process.env.BATCH_SEND_MAINNET || null,
    executable: false, // MAINNET GATE: Rowdy's word required — see plan file.
  },
};

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address,address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function decimals() view returns (uint8)",
  "function symbol() view returns (string)",
];
const BATCH_ABI = [
  "function batchSend(tuple(address token, address to, uint256 amount)[] legs) payable",
];

function arg(name, fallback) {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

(async () => {
  const file = arg("file", null);
  if (!file) throw new Error("usage: batch-send.js --file legs.json [--execute] [--network base-sepolia]");
  const execute = process.argv.includes("--execute");
  const netName = arg("network", "base-sepolia");
  const net = NETWORKS[netName];
  if (!net) throw new Error("unknown network: " + netName);
  if (execute && !net.executable) {
    throw new Error(
      "REFUSED: execution on " + netName + " is gated — mainnet deploy + sends wait for Rowdy's word (see BATCH-SEND-PLAN-2026-12-06.md).",
    );
  }
  const batchAddr = net.batchSend();
  if (!batchAddr) throw new Error("no PBBatchSend deployment recorded for " + netName);

  const provider = new ethers.JsonRpcProvider(net.rpc);
  const sender = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  console.log("network", netName, "chainId", net.chainId);
  console.log("batch contract", batchAddr);
  console.log("sender", sender.address, execute ? "(EXECUTE)" : "(dry-run)");

  // ── Parse + validate the leg list ──────────────────────────────────
  const rawLegs = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(rawLegs) || rawLegs.length === 0) throw new Error("legs file must be a non-empty array");
  if (rawLegs.length > 200) throw new Error("too many legs: " + rawLegs.length + " (contract cap 200)");

  const tokenMeta = new Map(); // address -> {decimals, symbol, contract}
  async function meta(token) {
    if (!tokenMeta.has(token)) {
      const c = new ethers.Contract(token, ERC20_ABI, sender);
      const [decimals, symbol] = await Promise.all([c.decimals(), c.symbol()]);
      tokenMeta.set(token, { decimals: Number(decimals), symbol, contract: c });
    }
    return tokenMeta.get(token);
  }

  const legs = [];
  let ethTotal = 0n;
  const perToken = new Map(); // token -> total raw amount
  for (const [i, raw] of rawLegs.entries()) {
    const to = ethers.getAddress(raw.to ?? (() => { throw new Error(`leg ${i}: missing "to"`); })());
    const isEth = raw.token === "ETH" || raw.token === ethers.ZeroAddress;
    let token, amount;
    if (isEth) {
      token = ethers.ZeroAddress;
      amount = raw.amountRaw ? BigInt(raw.amountRaw) : ethers.parseEther(String(raw.amount ?? (() => { throw new Error(`leg ${i}: missing amount`); })()));
      ethTotal += amount;
    } else {
      token = ethers.getAddress(raw.token ?? (() => { throw new Error(`leg ${i}: missing "token"`); })());
      const m = await meta(token);
      amount = raw.amountRaw ? BigInt(raw.amountRaw) : ethers.parseUnits(String(raw.amount ?? (() => { throw new Error(`leg ${i}: missing amount`); })()), m.decimals);
      perToken.set(token, (perToken.get(token) || 0n) + amount);
    }
    if (amount <= 0n) throw new Error(`leg ${i}: amount must be > 0`);
    legs.push({ token, to, amount });
  }

  // ── Review table (the "review the bundle" moment) ──────────────────
  console.log("\nlegs:");
  for (const [i, leg] of legs.entries()) {
    const label = leg.token === ethers.ZeroAddress ? "ETH" : tokenMeta.get(leg.token).symbol;
    const dec = leg.token === ethers.ZeroAddress ? 18 : tokenMeta.get(leg.token).decimals;
    console.log(`  ${i}: ${label} ${ethers.formatUnits(leg.amount, dec)} -> ${leg.to}`);
  }

  // ── Balance + allowance checks ─────────────────────────────────────
  const approvalsNeeded = [];
  let senderEth = await provider.getBalance(sender.address);
  console.log("\nchecks:");
  if (ethTotal > 0n) {
    console.log(`  ETH total ${ethers.formatEther(ethTotal)} — sender balance ${ethers.formatEther(senderEth)} ${senderEth >= ethTotal ? "OK" : "INSUFFICIENT"}`);
    if (senderEth < ethTotal) throw new Error("insufficient ETH for the ETH legs");
  }
  for (const [token, total] of perToken) {
    const m = tokenMeta.get(token);
    const bal = await m.contract.balanceOf(sender.address);
    const allow = await m.contract.allowance(sender.address, batchAddr);
    console.log(
      `  ${m.symbol} total ${ethers.formatUnits(total, m.decimals)} — balance ${ethers.formatUnits(bal, m.decimals)} ${bal >= total ? "OK" : "INSUFFICIENT"}` +
        ` — allowance ${ethers.formatUnits(allow, m.decimals)} ${allow >= total ? "OK" : "SHORT"}`,
    );
    if (bal < total) throw new Error("insufficient " + m.symbol + " balance");
    if (allow < total) approvalsNeeded.push({ token, total, symbol: m.symbol });
  }

  const batch = new ethers.Contract(batchAddr, BATCH_ABI, sender);

  if (!execute) {
    for (const a of approvalsNeeded) {
      console.log(`  would approve: ${a.symbol} exact total ${a.total.toString()} raw to ${batchAddr}`);
    }
    if (approvalsNeeded.length === 0) {
      await batch.batchSend.staticCall(legs, { value: ethTotal });
      console.log("  static call: batch would SUCCEED as-is");
    } else {
      console.log("  static call skipped — approvals must land first (execution does them, then static-calls)");
    }
    console.log("\nDRY-RUN complete. Re-run with --execute to send (base-sepolia only in this wave).");
    return;
  }

  // ── Execute: approvals (exact totals, never unlimited) ─────────────
  for (const a of approvalsNeeded) {
    const tx = await tokenMeta.get(a.token).contract.approve(batchAddr, a.total);
    await tx.wait();
    console.log("approved", a.symbol, a.total.toString(), tx.hash);
  }

  // Static-call gate: the batch must succeed in simulation before sending.
  await batch.batchSend.staticCall(legs, { value: ethTotal });
  console.log("static call passed — sending");

  // Recipient balances before, for post-send verification.
  const expected = new Map(); // `${token}|${to}` -> amount
  for (const leg of legs) {
    const k = leg.token + "|" + leg.to;
    expected.set(k, (expected.get(k) || 0n) + leg.amount);
  }
  const beforeBal = new Map();
  for (const k of expected.keys()) {
    const [token, to] = k.split("|");
    beforeBal.set(k, token === ethers.ZeroAddress ? await provider.getBalance(to) : await tokenMeta.get(token).contract.balanceOf(to));
  }

  const tx = await batch.batchSend(legs, { value: ethTotal });
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error("batch tx failed: " + tx.hash);
  console.log("batch sent:", tx.hash, "block", receipt.blockNumber);

  let allOk = true;
  for (const [k, amt] of expected) {
    const [token, to] = k.split("|");
    const now = token === ethers.ZeroAddress ? await provider.getBalance(to) : await tokenMeta.get(token).contract.balanceOf(to);
    const delta = now - beforeBal.get(k);
    const ok = delta === amt;
    if (!ok) allOk = false;
    console.log(`  verify ${token === ethers.ZeroAddress ? "ETH" : tokenMeta.get(token).symbol} -> ${to}: delta ${delta.toString()} expected ${amt.toString()} ${ok ? "OK" : "MISMATCH"}`);
  }
  if (!allOk) throw new Error("post-send verification FAILED");
  console.log("all legs verified on-chain.");
})().catch((e) => {
  console.error("FAILED:", e.message || e);
  process.exit(1);
});
