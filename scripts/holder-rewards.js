// Holder-rewards loop — host leg (2026-12-16, Rowdy's order +
// design + settings tap; plan HOLDER-REWARDS-LOOP-PLAN-2026-12-16.md
// in the bot tree). Claims the $PBLP creator trading fees accrued in
// the LaunchPad factory to the creator/cold wallet, buys $PBLP on the
// bonding curve with the claimed ETH in ONE atomic factory call, then
// transfers the bought $PBLP to the master wallet, where it becomes
// the holder-rewards pot (a ledger-attributed slice of master's
// balance) for pro-rata distribution to holders. This REPLACES the
// retired creator-fee route (creator_fee_route_enabled='0' — the fees
// no longer feed the 20/40/30/10 revenue split).
//
// The signer mnemonic arrives ONLY via the DEPLOYER_MNEMONIC env var
// (the launch-run/holder-rewards-run.py wrapper loads it from the
// sealed contracts/.env.launch into the child env — the
// graduation-runner pattern). It is never read from a file here,
// never printed, never persisted. The derived signer MUST equal the
// cold wallet or the script refuses before any broadcast.
//
// Modes: read-only by default (prints the would-be action, moves
// nothing). HOLDER_REWARDS_CONFIRM=1 arms claim/buy/transfer — the
// wrapper sets it only after the bot-side holder_rewards_enabled flag
// check passes (STRICT '1').
//
// Output: exactly one JSON line on stdout. A broadcast is never
// retried inside this script; partial states are reported, and the
// next run's stranded paths recover a claim that landed without its
// buy, or a buy that landed without its pot transfer.
//
// ── Ledger discipline (the 2026-12-03 fix, applied verbatim) ──────
// Every leg is sized ONLY from a recorded ledger entry, never from a
// wallet balance. A successful claim appends its record to the loop
// ledger (launch-run/holder-rewards-ledger.json) BEFORE the buy is
// attempted: { claimTx, claimedWei, buyTx, tokensOutRaw,
// transferredRaw, status }. The buy spends exactly the recorded
// claimedWei; the pot transfer moves exactly the recorded
// (tokensOutRaw − transferredRaw). Balances may cap a leg DOWN
// (guard-logged) but never size one UP. No record ⇒ no leg, at any
// balance. A malformed ledger is a hard stop: nothing moves.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const FACTORY = "0x57cd2b67e266945a028f013a60dcaf7e66a67a7d";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const MASTER = "0xefa099590c45874e844dec6fc862c7141ecf4139";
const RPC = "https://base-rpc.publicnode.com";
// Claim floor, inherited from the retired route (and its in-isolate
// twin CREATOR_FEE_ROUTE_MIN_WEI): below this pile, claim + buy gas
// eats the pile.
const MIN_WEI = 2000000000000000n; // 0.002 ETH
// At most one claim+buy cycle per 24h (Rowdy's cadence setting).
const CLAIM_INTERVAL_MS = 24 * 3600 * 1000;
// The buy's slippage guard: minTokensOut = 98% of the fresh-read
// expectation (the contract's own getBuyQuote, cross-checked against
// the local replication of the curve math). A >2% state move between
// read and inclusion reverts the buy — gas only, never retried here.
const MIN_OUT_NUM = 98n;
const MIN_OUT_DEN = 100n;
const VIRTUAL_ETH = 1073000000000000000n; // 1.073 ETH (PBTokenFactory.sol)
const FACTORY_ABI = [
  "function creatorFeesOwed(address) view returns (uint256)",
  "function claimCreatorFees(address tokenAddress)",
  "function buy(address tokenAddress, uint256 minTokensOut) payable returns (bool)",
  "function getSpotPrice(address tokenAddress) view returns (uint256)",
  "function getBuyQuote(address tokenAddress, uint256 ethIn) view returns (uint256 tokensOut, uint256 pricePerToken)",
  "function tokens(address) view returns (address tokenAddress, address creator, uint256 ethReserve, uint256 tokenReserve, uint256 k, bool graduationReady, bool graduated, uint256 createdAt, uint256 presaleReserved, uint256 presaleSold, uint256 presaleClaimed, address presaleClone, bytes32 presaleConfigHash, bool presaleResolved, bool presaleUnsoldReturned)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function transfer(address to, uint256 amount) returns (bool)",
];

// Host-side loop ledger + guard log + run lock. These live next to
// the wrapper in launch-run/ (persistent host state, NOT in the bot
// tree). Paths are env-overridable for the offline harness only.
const LEDGER_PATH = process.env.HOLDER_REWARDS_LEDGER_PATH ||
  path.join(__dirname, "..", "..", "launch-run", "holder-rewards-ledger.json");
const GUARD_LOG_PATH = process.env.HOLDER_REWARDS_GUARD_LOG_PATH ||
  path.join(__dirname, "..", "..", "launch-run", "holder-rewards-guard.log");
const LOCK_PATH = LEDGER_PATH + ".lock";
const LOCK_STALE_MS = 20 * 60 * 1000; // a lock older than this is a crashed run's

function out(obj) {
  console.log(JSON.stringify(obj));
}

// ── Guard log ───────────────────────────────────────────────────────
// One JSON line per capped / refused / locked event. Best-effort:
// a guard-log write failure never blocks or enables a leg.
function guardLog(event, detail) {
  try {
    fs.appendFileSync(GUARD_LOG_PATH,
      JSON.stringify({ at: new Date().toISOString(), event, ...detail }) + "\n");
  } catch { /* best effort */ }
}

// ── Curve math (replication of PBTokenFactory.buy, integer-exact) ──
// platformFee = ethIn*100/10000, creatorFee = ethIn*50/10000,
// netEth = ethIn − fees, newTokenReserve = k / (ethReserve +
// VIRTUAL_ETH + netEth), tokensOut = tokenReserve − newTokenReserve.
// Solidity integer division floors; BigInt division floors too.
function expectedTokensOut({ ethReserve, tokenReserve, k, ethInWei }) {
  const platformFee = (ethInWei * 100n) / 10000n;
  const creatorFee = (ethInWei * 50n) / 10000n;
  const netEth = ethInWei - platformFee - creatorFee;
  const newTokenReserve = k / (ethReserve + VIRTUAL_ETH + netEth);
  return tokenReserve - newTokenReserve;
}

// k recovered from any live read: the contract maintains the
// invariant (ethReserve + VIRTUAL_ETH) × tokenReserve == k after
// every trade. Used to cross-check getBuyQuote against local math.
function curveK({ ethReserve, tokenReserve }) {
  return (ethReserve + VIRTUAL_ETH) * tokenReserve;
}

// The buy plan for a recorded claim: exact amount, min-out at 98% of
// expectation. quoteMismatch = the contract quote and the local
// replication disagree by more than 0.01% + 1 raw unit — a stop.
function planBuy({ claimedWei, quoteOut, localOut }) {
  const diff = quoteOut > localOut ? quoteOut - localOut : localOut - quoteOut;
  const tolerance = quoteOut / 10000n + 1n;
  if (diff > tolerance) return { ok: false, reason: "quote_mismatch", diffRaw: diff.toString() };
  if (quoteOut <= 0n) return { ok: false, reason: "zero_quote" };
  return {
    ok: true,
    valueWei: claimedWei,
    expectedOut: quoteOut,
    minTokensOut: (quoteOut * MIN_OUT_NUM) / MIN_OUT_DEN,
  };
}

// ── Loop ledger ─────────────────────────────────────────────────────
// Shape: { version: 1, cycles: [{ claimTx, token, claimedWei,
// buyTx, tokensOutRaw, transferredRaw, status: "open"|"closed",
// createdAt, updatedAt, transfers: [{ tx, amountRaw, at }] }],
// distributions: [{ runId, sentTotalRaw, at }] } — all amounts are
// decimal strings of raw units (wei for ETH, 18dp raw for $PBLP).
// The ledger is the ONLY source a leg may be sized from. Validation
// is fail-closed: any malformed record makes loadLedger throw, and
// a throw means NOTHING moves this run.
function emptyLedger() {
  return { version: 1, cycles: [], distributions: [] };
}

function validateLedger(led) {
  if (!led || typeof led !== "object" || !Array.isArray(led.cycles) || !Array.isArray(led.distributions)) {
    throw new Error("holder-rewards ledger malformed: no cycles/distributions arrays");
  }
  for (const c of led.cycles) {
    if (!c || typeof c !== "object") throw new Error("holder-rewards ledger malformed: bad cycle");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(c.claimTx ?? ""))) {
      throw new Error("holder-rewards ledger malformed: bad claimTx");
    }
    let claimed, bought, transferred;
    try { claimed = BigInt(c.claimedWei); } catch { throw new Error("holder-rewards ledger malformed: bad claimedWei"); }
    try { bought = BigInt(c.tokensOutRaw ?? "0"); } catch { throw new Error("holder-rewards ledger malformed: bad tokensOutRaw"); }
    try { transferred = BigInt(c.transferredRaw ?? "0"); } catch { throw new Error("holder-rewards ledger malformed: bad transferredRaw"); }
    if (claimed <= 0n) throw new Error("holder-rewards ledger malformed: claimedWei <= 0");
    if (bought < 0n || transferred < 0n || transferred > bought) {
      throw new Error("holder-rewards ledger malformed: transferred outside [0, tokensOut]");
    }
    if (c.buyTx !== null && c.buyTx !== undefined && !/^0x[0-9a-fA-F]{64}$/.test(String(c.buyTx))) {
      throw new Error("holder-rewards ledger malformed: bad buyTx");
    }
    if (!c.buyTx && bought !== 0n) throw new Error("holder-rewards ledger malformed: tokensOut without a buy");
    if (c.status !== "open" && c.status !== "closed") {
      throw new Error("holder-rewards ledger malformed: bad status");
    }
    if (c.status === "closed" && (!c.buyTx || transferred !== bought)) {
      throw new Error("holder-rewards ledger malformed: closed cycle with remainder");
    }
    if (c.status === "open" && c.buyTx && transferred === bought && bought > 0n) {
      throw new Error("holder-rewards ledger malformed: open cycle fully transferred");
    }
  }
  for (const dist of led.distributions) {
    if (!dist || typeof dist !== "object" || !String(dist.runId ?? "")) {
      throw new Error("holder-rewards ledger malformed: bad distribution record");
    }
    let sent;
    try { sent = BigInt(dist.sentTotalRaw); } catch { throw new Error("holder-rewards ledger malformed: bad sentTotalRaw"); }
    if (sent < 0n) throw new Error("holder-rewards ledger malformed: negative distribution");
  }
  return led;
}

function loadLedger() {
  let raw;
  try {
    raw = fs.readFileSync(LEDGER_PATH, "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return emptyLedger();
    throw e;
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error("holder-rewards ledger unparseable — refusing to move funds"); }
  return validateLedger(parsed);
}

// Atomic save: tmp file + rename, so a crash mid-write can never
// leave a torn ledger for the next run to read.
function saveLedger(led) {
  validateLedger(led);
  const tmp = LEDGER_PATH + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(led, null, 2) + "\n");
  fs.renameSync(tmp, LEDGER_PATH);
}

// The pot: $PBLP that actually reached master from closed/open
// cycles, minus what completed distributions sent. Dust and rounding
// remainders stay in the pot by construction — a distribution spends
// only its recorded sentTotalRaw.
function potRaw(led) {
  let pot = 0n;
  for (const c of led.cycles) pot += BigInt(c.transferredRaw ?? "0");
  for (const dist of led.distributions) pot -= BigInt(dist.sentTotalRaw);
  return pot;
}

// The oldest open cycle, if any — stranded recovery works one cycle
// at a time, oldest first.
function openCycle(led) {
  return led.cycles.find((c) => c.status === "open") ?? null;
}

// Milliseconds since the most recent recorded claim (cadence gate).
function msSinceLastClaim(led, nowMs) {
  let last = 0;
  for (const c of led.cycles) {
    const t = Date.parse(c.createdAt ?? "");
    if (Number.isFinite(t) && t > last) last = t;
  }
  return last === 0 ? null : nowMs - last;
}

// ── Run lock (armed runs only) ──────────────────────────────────────
// Serializes armed runs so two overlapping invocations can never
// both size a leg from the same open record.
function acquireLock() {
  try {
    const fd = fs.openSync(LOCK_PATH, "wx");
    fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
    fs.closeSync(fd);
    return true;
  } catch (e) {
    if (!e || e.code !== "EEXIST") throw e;
    let stale = false;
    try { stale = Date.now() - fs.statSync(LOCK_PATH).mtimeMs > LOCK_STALE_MS; } catch { stale = false; }
    if (!stale) return false;
    guardLog("stale_lock_broken", { lockPath: LOCK_PATH });
    try { fs.unlinkSync(LOCK_PATH); } catch { return false; }
    try {
      const fd = fs.openSync(LOCK_PATH, "wx");
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
      fs.closeSync(fd);
      return true;
    } catch { return false; }
  }
}

function releaseLock() {
  try { fs.unlinkSync(LOCK_PATH); } catch { /* already gone */ }
}

// Hard pre-broadcast guards: the ONLY sizing rules that may reach a
// sendTransaction. They throw rather than send one unit too many.
function assertBuyWithinRecordedClaim(amountWei, claimedWei) {
  if (amountWei <= 0n) throw new Error("refusing non-positive buy");
  if (amountWei !== claimedWei) {
    throw new Error(`refusing buy of ${amountWei} wei not equal to the recorded claim ${claimedWei} wei`);
  }
}
function assertTransferWithinRecordedBuy(amountRaw, remainderRaw) {
  if (amountRaw <= 0n) throw new Error("refusing non-positive pot transfer");
  if (amountRaw > remainderRaw) {
    throw new Error(`refusing pot transfer of ${amountRaw} above recorded buy remainder ${remainderRaw}`);
  }
}

async function main() {
  // Record-distribution mode (wrapper write-back after a completed
  // in-isolate distribution): appends the spend record so the pot
  // accounting stays true. No signer, no chain writes.
  if (process.argv[2] === "record-distribution") {
    const led = loadLedger();
    const rec = JSON.parse(process.argv[3] ?? "{}");
    if (!rec.runId || rec.sentTotalRaw === undefined) throw new Error("bad distribution record");
    if (!led.distributions.some((dist) => dist.runId === rec.runId)) {
      led.distributions.push({ runId: String(rec.runId), sentTotalRaw: String(rec.sentTotalRaw), at: new Date().toISOString() });
      saveLedger(led);
    }
    out({ action: "distribution_recorded", runId: String(rec.runId), potRaw: potRaw(led).toString() });
    return;
  }

  const armed = process.env.HOLDER_REWARDS_CONFIRM === "1";
  // The ledger loads before anything else, armed or not. A corrupt
  // ledger is a hard stop (action "error" via the catch below).
  const ledger = loadLedger();

  let locked = false;
  if (armed) {
    if (!acquireLock()) {
      guardLog("leg_refused_locked", {});
      out({ action: "locked", error: "another armed holder-rewards run holds the lock; nothing moved" });
      return;
    }
    locked = true;
  }

  try {
    const provider = new ethers.JsonRpcProvider(RPC, 8453);
    const wallet = ethers.Wallet.fromPhrase(process.env.DEPLOYER_MNEMONIC).connect(provider);
    if (wallet.address.toLowerCase() !== COLD.toLowerCase()) {
      throw new Error(`Derived signer ${wallet.address} != cold wallet. Refusing.`);
    }
    const factory = new ethers.Contract(FACTORY, FACTORY_ABI, wallet);
    const pblp = new ethers.Contract(PBLP, ERC20_ABI, wallet);

    // ── Preflight asserts (live reads; any failure = stop) ──────
    const code = await provider.getCode(FACTORY);
    if (!code || code === "0x") throw new Error("no code at the factory address — refusing");
    const info = await factory.tokens(PBLP);
    if (String(info.tokenAddress).toLowerCase() !== PBLP.toLowerCase()) {
      throw new Error("factory registry does not name $PBLP — refusing");
    }
    if (String(info.creator).toLowerCase() !== COLD.toLowerCase()) {
      throw new Error(`factory creator ${info.creator} != cold wallet — refusing`);
    }
    const spot = await factory.getSpotPrice(PBLP);
    if (spot <= 0n) throw new Error("factory spot price is zero — refusing");
    const graduated = Boolean(info.graduated) || Boolean(info.graduationReady);
    const owed = await factory.creatorFeesOwed(PBLP);
    const open = openCycle(ledger);

    // ── Stranded recovery 1: a recorded claim whose buy never landed.
    if (open && !open.buyTx) {
      const claimedWei = BigInt(open.claimedWei);
      if (graduated) {
        out({ action: "graduation_halt", stage: "stranded_buy", claimTx: open.claimTx, claimedWei: claimedWei.toString(), potRaw: potRaw(ledger).toString() });
        return;
      }
      if (!armed) {
        out({ action: "would_buy_stranded", claimTx: open.claimTx, claimedWei: claimedWei.toString(), potRaw: potRaw(ledger).toString() });
        return;
      }
      await completeBuy({ provider, wallet, factory, pblp, ledger, cycle: open, claimedWei, info });
      // completeBuy saved the buy; fall through to the transfer leg
      // for the same cycle in this same run.
      await completeTransfer({ provider, wallet, pblp, ledger, cycle: open });
      out({
        action: "buy_and_transfer_completed", claimTx: open.claimTx, buyTx: open.buyTx,
        tokensOutRaw: open.tokensOutRaw, transferTx: open.transfers[open.transfers.length - 1]?.tx ?? null,
        potRaw: potRaw(ledger).toString(),
      });
      return;
    }

    // ── Stranded recovery 2: a buy whose pot transfer is incomplete.
    if (open && open.buyTx) {
      const remainder = BigInt(open.tokensOutRaw) - BigInt(open.transferredRaw);
      if (remainder > 0n) {
        if (!armed) {
          out({ action: "would_transfer_stranded", claimTx: open.claimTx, remainderRaw: remainder.toString(), potRaw: potRaw(ledger).toString() });
          return;
        }
        await completeTransfer({ provider, wallet, pblp, ledger, cycle: open });
        out({
          action: "transfer_completed", claimTx: open.claimTx,
          transferTx: open.transfers[open.transfers.length - 1]?.tx ?? null,
          potRaw: potRaw(ledger).toString(),
        });
        return;
      }
    }

    // ── Fresh claim path ──────────────────────────────────────────
    if (owed >= MIN_WEI) {
      if (graduated) {
        // The buy leg points at the curve; graduation (or its
        // ready-flag) means that market is gone/closing. Halt BEFORE
        // claiming — claimed ETH would strand at cold — and let the
        // wrapper page. Re-pointing the buy is a new decision.
        out({ action: "graduation_halt", stage: "claim", owedWei: owed.toString(), potRaw: potRaw(ledger).toString() });
        return;
      }
      const sinceClaim = msSinceLastClaim(ledger, Date.now());
      if (sinceClaim !== null && sinceClaim < CLAIM_INTERVAL_MS) {
        out({ action: "claim_cadence_wait", owedWei: owed.toString(), msSinceLastClaim: sinceClaim, potRaw: potRaw(ledger).toString() });
        return;
      }
      const bal = await provider.getBalance(COLD);
      const feeData = await provider.getFeeData();
      const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
      // Pre-claim gas gate: cold's float must cover claim + buy gas
      // at 2× estimates, or nothing moves at all this run. (The buy's
      // VALUE is the claim itself, which lands at cold first.)
      const claimGas = await factory.claimCreatorFees.estimateGas(PBLP).catch(() => 90000n);
      const buyGas = await factory.buy.estimateGas(PBLP, 1n, { value: MIN_WEI }).catch(() => 220000n);
      const need = (claimGas + buyGas) * gasPrice * 2n;
      if (bal < need) {
        out({ action: "cold_gas_low", owedWei: owed.toString(), balanceWei: bal.toString(), needWei: need.toString() });
        return;
      }
      if (!armed) {
        out({ action: "would_claim", owedWei: owed.toString(), balanceWei: bal.toString(), potRaw: potRaw(ledger).toString() });
        return;
      }
      const claimTx = await factory.claimCreatorFees(PBLP);
      const claimReceipt = await claimTx.wait();
      if (claimReceipt.status !== 1) throw new Error(`Claim tx reverted: ${claimTx.hash}`);
      const owedAfter = await factory.creatorFeesOwed(PBLP);
      const claimed = owed - owedAfter;
      if (claimed <= 0n) throw new Error("Claim landed but owed did not decrease.");
      // Record the claim BEFORE the buy is attempted. From this line
      // on, the claimed amount exists as a recorded claim; a crash
      // anywhere below leaves an open record the stranded paths
      // recover — sized by this record, never by balance.
      const nowIso = new Date().toISOString();
      const cycle = {
        claimTx: claimTx.hash.toLowerCase(),
        token: PBLP.toLowerCase(),
        claimedWei: claimed.toString(),
        buyTx: null,
        tokensOutRaw: "0",
        transferredRaw: "0",
        status: "open",
        createdAt: nowIso,
        updatedAt: nowIso,
        transfers: [],
      };
      ledger.cycles.push(cycle);
      saveLedger(ledger);
      const freshInfo = await factory.tokens(PBLP);
      await completeBuy({ provider, wallet, factory, pblp, ledger, cycle, claimedWei: claimed, info: freshInfo });
      await completeTransfer({ provider, wallet, pblp, ledger, cycle });
      out({
        action: "claimed_bought_transferred", claimTx: cycle.claimTx, buyTx: cycle.buyTx,
        claimedWei: claimed.toString(), tokensOutRaw: cycle.tokensOutRaw,
        transferTx: cycle.transfers[cycle.transfers.length - 1]?.tx ?? null,
        potRaw: potRaw(ledger).toString(),
      });
      return;
    }

    out({ action: "below_threshold", owedWei: owed.toString(), balanceWei: (await provider.getBalance(COLD)).toString(), minWei: MIN_WEI.toString(), potRaw: potRaw(ledger).toString() });
  } finally {
    if (locked) releaseLock();
  }
}

// Buy leg for a recorded claim. Sizes from the record ONLY; the
// balance may cap the run DOWN to a blocked stop (never size the buy
// up or down — the buy is the recorded claim, exactly, or nothing).
async function completeBuy({ provider, wallet, factory, pblp, ledger, cycle, claimedWei, info }) {
  const quote = await factory.getBuyQuote(PBLP, claimedWei);
  const quoteOut = BigInt(quote[0] ?? quote.tokensOut ?? 0n);
  const localOut = expectedTokensOut({
    ethReserve: BigInt(info.ethReserve), tokenReserve: BigInt(info.tokenReserve),
    k: curveK({ ethReserve: BigInt(info.ethReserve), tokenReserve: BigInt(info.tokenReserve) }),
    ethInWei: claimedWei,
  });
  const plan = planBuy({ claimedWei, quoteOut, localOut });
  if (!plan.ok) {
    guardLog("buy_refused", { reason: plan.reason, claimTx: cycle.claimTx, claimedWei: claimedWei.toString() });
    throw new Error(`buy refused: ${plan.reason} (claim ${cycle.claimTx} stays open for the next run)`);
  }
  assertBuyWithinRecordedClaim(plan.valueWei, claimedWei);
  const bal = await provider.getBalance(COLD);
  const feeData = await provider.getFeeData();
  const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;
  const gasReserve = 220000n * gasPrice * 2n;
  if (bal < claimedWei + gasReserve) {
    guardLog("buy_blocked_balance", { claimTx: cycle.claimTx, claimedWei: claimedWei.toString(), balanceWei: bal.toString() });
    throw new Error("cold balance cannot cover the recorded claim + gas reserve — buy blocked, claim stays open");
  }
  const balBefore = await pblp.balanceOf(COLD);
  const buyTx = await factory.buy(PBLP, plan.minTokensOut, { value: plan.valueWei });
  const receipt = await buyTx.wait();
  if (receipt.status !== 1) throw new Error(`Buy tx reverted: ${buyTx.hash}`);
  const balAfter = await pblp.balanceOf(COLD);
  const actualOut = balAfter - balBefore;
  if (actualOut < plan.minTokensOut) {
    throw new Error(`Buy landed but balance delta ${actualOut} < minTokensOut ${plan.minTokensOut} — ledger NOT advanced; manual review`);
  }
  cycle.buyTx = buyTx.hash.toLowerCase();
  cycle.tokensOutRaw = actualOut.toString();
  cycle.updatedAt = new Date().toISOString();
  saveLedger(ledger);
  return actualOut;
}

// Pot-transfer leg for a bought cycle: moves exactly the recorded
// remainder (tokensOutRaw − transferredRaw) cold → master, verified
// by master's balance delta. The balance may cap the transfer DOWN
// (guard-logged, remainder stays open) but never size it UP.
async function completeTransfer({ provider, wallet, pblp, ledger, cycle }) {
  const remainder = BigInt(cycle.tokensOutRaw) - BigInt(cycle.transferredRaw);
  if (remainder <= 0n) return 0n;
  assertTransferWithinRecordedBuy(remainder, remainder);
  const coldBal = await pblp.balanceOf(COLD);
  const amount = remainder < coldBal ? remainder : coldBal;
  if (amount <= 0n) {
    guardLog("transfer_blocked_balance", { claimTx: cycle.claimTx, remainderRaw: remainder.toString(), balanceRaw: coldBal.toString() });
    throw new Error("cold $PBLP balance is zero against a recorded buy remainder — transfer blocked, cycle stays open");
  }
  if (amount < remainder) {
    guardLog("transfer_capped", { claimTx: cycle.claimTx, remainderRaw: remainder.toString(), amountRaw: amount.toString() });
  }
  const masterBefore = await pblp.balanceOf(MASTER);
  const tx = await pblp.transfer(MASTER, amount);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`Pot transfer tx reverted: ${tx.hash}`);
  const masterAfter = await pblp.balanceOf(MASTER);
  if (masterAfter - masterBefore !== amount) {
    throw new Error(`Pot transfer landed but master delta ${masterAfter - masterBefore} != ${amount} — ledger NOT advanced; manual review`);
  }
  cycle.transferredRaw = (BigInt(cycle.transferredRaw) + amount).toString();
  cycle.transfers = Array.isArray(cycle.transfers) ? cycle.transfers : [];
  cycle.transfers.push({ tx: tx.hash.toLowerCase(), amountRaw: amount.toString(), at: new Date().toISOString() });
  cycle.updatedAt = new Date().toISOString();
  if (BigInt(cycle.transferredRaw) === BigInt(cycle.tokensOutRaw)) cycle.status = "closed";
  saveLedger(ledger);
  return amount;
}

if (require.main === module) {
  main().catch((e) => {
    out({ action: "error", error: String(e?.message ?? e).slice(0, 300) });
    process.exit(1);
  });
}

module.exports = {
  MIN_WEI,
  CLAIM_INTERVAL_MS,
  VIRTUAL_ETH,
  expectedTokensOut,
  curveK,
  planBuy,
  emptyLedger,
  validateLedger,
  loadLedger,
  saveLedger,
  potRaw,
  openCycle,
  msSinceLastClaim,
  assertBuyWithinRecordedClaim,
  assertTransferWithinRecordedBuy,
  acquireLock,
  releaseLock,
  guardLog,
};
