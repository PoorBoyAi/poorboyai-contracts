// Creator fee route — host leg (2026-11-21, Rowdy's tap "Wire it:
// creator fees → revenue split"). Claims the $PBLP creator trading
// fees accrued in the LaunchPad factory to the creator/cold wallet,
// then forwards the claimed ETH to the master wallet, where the bot's
// creatorFeeRoute tick cycle splits it 20/40/30/10 into the revenue
// buckets (see PoorBoyAI_bot/CREATOR-FEE-ROUTE-PLAN-2026-11-21.md).
//
// The signer mnemonic arrives ONLY via the DEPLOYER_MNEMONIC env var
// (the launch-run/creator-fee-route.py wrapper loads it from the
// sealed contracts/.env.launch into the child env — the graduation
// runner pattern). It is never read from a file here, never printed,
// never persisted. The derived signer MUST equal the cold wallet or
// the script refuses before any broadcast.
//
// Modes: read-only by default (prints the would-be action, moves
// nothing). CREATOR_FEE_ROUTE_CONFIRM=1 arms claim/forward — the
// wrapper sets it only after the bot-side route flag check passes.
//
// Output: exactly one JSON line on stdout. A broadcast is never
// retried inside this script; partial states are reported, and the
// next run's stranded-forward path recovers a claim that landed
// without its forward.
//
// ── 2026-12-03 FIX (the sweep incident) ─────────────────────────────
// The original stranded path INFERRED a stranded claim from the live
// wallet balance: owed < threshold + balance above the gas float ⇒
// "a previous claim must be sitting here", and it forwarded
// balance − float. On 2026-12-03 that inference fired on Rowdy's own
// pool-seed ETH (the creator wallet had been funded for the Uniswap
// pool creation; owed fees were only 0.00008325 ETH and NO claim had
// ever landed) and swept 0.037969497 ETH to master.
//
// The fix: a forward is now bounded by a RECORDED CLAIM, never by
// the balance. Every successful claim appends a record to the host
// ledger (launch-run/creator-fee-claims.json) BEFORE its forward is
// attempted: { claimTx, claimedWei, forwardedWei }. The stranded
// path runs only when the ledger holds an open remainder
// (claimed − forwarded > 0), and every forward — claim path or
// stranded path — is planned as min(open recorded remainder,
// balance − reserve) and hard-asserted ≤ the recorded remainder
// immediately before broadcast. No record ⇒ no forward, at any
// balance. Capped or refused forwards are written to the guard log
// (launch-run/creator-fee-route-guard.log) and named in the JSON.
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const FACTORY = "0x57cd2b67e266945a028f013a60dcaf7e66a67a7d";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const MASTER = "0xEFa099590c45874e844dEc6FC862c7141ecF4139";
const RPC = "https://base-rpc.publicnode.com";
// Must match CREATOR_FEE_ROUTE_MIN_WEI in the bot's moneyguard.js:
// below this pile a claim+forward+4 split legs cost more (gas +
// attention) than the money is worth.
const MIN_WEI = 2000000000000000n; // 0.002 ETH
// Cold-wallet float that is never forwarded by the stranded path:
// it pays future claim gas.
const GAS_FLOAT_WEI = 200000000000000n; // 0.0002 ETH
const ABI = [
  "function creatorFeesOwed(address) view returns (uint256)",
  "function claimCreatorFees(address tokenAddress)",
];

// Host-side claim ledger + guard log + run lock. These live next to
// the wrapper in launch-run/ (persistent host state, NOT in the bot
// tree). Paths are env-overridable for the offline harness only.
const LEDGER_PATH = process.env.CREATOR_FEE_LEDGER_PATH ||
  path.join(__dirname, "..", "..", "launch-run", "creator-fee-claims.json");
const GUARD_LOG_PATH = process.env.CREATOR_FEE_GUARD_LOG_PATH ||
  path.join(__dirname, "..", "..", "launch-run", "creator-fee-route-guard.log");
const LOCK_PATH = LEDGER_PATH + ".lock";
const LOCK_STALE_MS = 20 * 60 * 1000; // a lock older than this is a crashed run's

function out(obj) {
  console.log(JSON.stringify(obj));
}

// ── Guard log ───────────────────────────────────────────────────────
// One JSON line per capped / refused / locked event. Best-effort:
// a guard-log write failure never blocks or enables a forward.
function guardLog(event, detail) {
  try {
    fs.appendFileSync(GUARD_LOG_PATH,
      JSON.stringify({ at: new Date().toISOString(), event, ...detail }) + "\n");
  } catch { /* best effort */ }
}

// ── Claim ledger ────────────────────────────────────────────────────
// Shape: { version: 1, claims: [{ claimTx, token, claimedWei,
// forwardedWei, status: "open"|"closed", createdAt, updatedAt,
// forwards: [{ tx, amountWei, at }] }] } — all wei values are
// decimal strings. The ledger is the ONLY source a forward may be
// sized from. Validation is fail-closed: any malformed record makes
// loadLedger throw, and a throw means NOTHING moves this run.
function emptyLedger() {
  return { version: 1, claims: [] };
}

function validateLedger(led) {
  if (!led || typeof led !== "object" || !Array.isArray(led.claims)) {
    throw new Error("claim ledger malformed: no claims array");
  }
  for (const c of led.claims) {
    if (!c || typeof c !== "object") throw new Error("claim ledger malformed: bad record");
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(c.claimTx ?? ""))) {
      throw new Error("claim ledger malformed: bad claimTx");
    }
    let claimed, forwarded;
    try { claimed = BigInt(c.claimedWei); } catch { throw new Error("claim ledger malformed: bad claimedWei"); }
    try { forwarded = BigInt(c.forwardedWei); } catch { throw new Error("claim ledger malformed: bad forwardedWei"); }
    if (claimed <= 0n) throw new Error("claim ledger malformed: claimedWei <= 0");
    if (forwarded < 0n || forwarded > claimed) {
      throw new Error("claim ledger malformed: forwardedWei outside [0, claimedWei]");
    }
    if (c.status !== "open" && c.status !== "closed") {
      throw new Error("claim ledger malformed: bad status");
    }
    if (c.status === "closed" && forwarded !== claimed) {
      throw new Error("claim ledger malformed: closed record with remainder");
    }
    if (c.status === "open" && forwarded === claimed) {
      throw new Error("claim ledger malformed: open record fully forwarded");
    }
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
  try { parsed = JSON.parse(raw); } catch { throw new Error("claim ledger unparseable — refusing to move funds"); }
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

// Total recorded claim remainder across open records. This — never
// the wallet balance — is the ceiling on every forward.
function openRemainderWei(led) {
  let total = 0n;
  for (const c of led.claims) {
    if (c.status === "open") total += BigInt(c.claimedWei) - BigInt(c.forwardedWei);
  }
  return total;
}

// Pure forward planner. amount = min(open recorded remainder,
// balance − reserve). capped = the recorded remainder could not be
// forwarded in full. blocked = nothing may move (no record, or the
// balance does not clear the reserve).
function planForward({ openWei, balanceWei, reserveWei }) {
  if (openWei <= 0n) return { amountWei: 0n, capped: false, blocked: true, reason: "no_recorded_claim" };
  const avail = balanceWei - reserveWei;
  if (avail <= 0n) return { amountWei: 0n, capped: true, blocked: true, reason: "balance_below_reserve" };
  const amount = openWei < avail ? openWei : avail;
  return { amountWei: amount, capped: amount < openWei, blocked: false, reason: null };
}

// Allocate a landed forward across open records, oldest first.
// Mutates the passed ledger object; caller persists it.
function applyForwardToLedger(led, amountWei, txHash, atIso) {
  let left = amountWei;
  for (const c of led.claims) {
    if (left <= 0n) break;
    if (c.status !== "open") continue;
    const rem = BigInt(c.claimedWei) - BigInt(c.forwardedWei);
    const take = rem < left ? rem : left;
    c.forwardedWei = (BigInt(c.forwardedWei) + take).toString();
    c.forwards = Array.isArray(c.forwards) ? c.forwards : [];
    c.forwards.push({ tx: txHash, amountWei: take.toString(), at: atIso });
    c.updatedAt = atIso;
    if (BigInt(c.forwardedWei) === BigInt(c.claimedWei)) c.status = "closed";
    left -= take;
  }
  if (left > 0n) throw new Error("forward exceeds recorded claim remainder — ledger inconsistency");
  return led;
}

// ── Run lock (armed runs only) ──────────────────────────────────────
// Serializes armed runs so two overlapping invocations can never
// both size a forward from the same open remainder.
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

// Hard pre-broadcast guard: the ONLY sizing rule that may reach a
// sendTransaction. Throws rather than sending one wei too many.
function assertWithinRecordedClaim(amountWei, openWei) {
  if (amountWei <= 0n) throw new Error("refusing non-positive forward");
  if (amountWei > openWei) {
    throw new Error(`refusing forward of ${amountWei} wei above recorded claim remainder ${openWei} wei`);
  }
}

async function main() {
  const armed = process.env.CREATOR_FEE_ROUTE_CONFIRM === "1";
  // The ledger loads before anything else, armed or not. A corrupt
  // ledger is a hard stop (action "error" via the catch below):
  // with the claim record unreadable, no forward may be sized.
  const ledger = loadLedger();

  let locked = false;
  if (armed) {
    if (!acquireLock()) {
      guardLog("forward_refused_locked", {});
      out({ action: "locked", error: "another armed creator-fee run holds the lock; nothing moved" });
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
    const factory = new ethers.Contract(FACTORY, ABI, wallet);
    const owed = await factory.creatorFeesOwed(PBLP);
    const bal = await provider.getBalance(COLD);
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice ?? 0n;

    if (owed >= MIN_WEI) {
      // Pre-claim gas gate: the cold float must cover claim + forward
      // gas at 2x estimates, or nothing moves at all this run.
      const claimGas = await factory.claimCreatorFees.estimateGas(PBLP).catch(() => 90000n);
      const need = (BigInt(claimGas) + 21000n) * gasPrice * 2n;
      if (bal < need) {
        out({ action: "cold_gas_low", owedWei: owed.toString(), balanceWei: bal.toString(), needWei: need.toString() });
        return;
      }
      if (!armed) {
        out({ action: "would_claim", owedWei: owed.toString(), balanceWei: bal.toString() });
        return;
      }
      const claimTx = await factory.claimCreatorFees(PBLP);
      const claimReceipt = await claimTx.wait();
      if (claimReceipt.status !== 1) throw new Error(`Claim tx reverted: ${claimTx.hash}`);
      const owedAfter = await factory.creatorFeesOwed(PBLP);
      const claimed = owed - owedAfter;
      if (claimed <= 0n) throw new Error("Claim landed but owed did not decrease.");
      // Record the claim BEFORE any forward is attempted. From this
      // line on, the claimed amount exists as a recorded claim; a
      // crash anywhere below leaves an open record the stranded
      // path can recover — sized by this record, never by balance.
      const nowIso = new Date().toISOString();
      ledger.claims.push({
        claimTx: claimTx.hash.toLowerCase(),
        token: PBLP.toLowerCase(),
        claimedWei: claimed.toString(),
        forwardedWei: "0",
        status: "open",
        createdAt: nowIso,
        updatedAt: nowIso,
        forwards: [],
      });
      saveLedger(ledger);
      const openWei = openRemainderWei(ledger);
      const balNow = await provider.getBalance(COLD);
      const plan = planForward({ openWei, balanceWei: balNow, reserveWei: 21000n * gasPrice * 2n });
      if (plan.blocked) {
        // Claimed but cannot forward safely: reported; the record
        // stays open and the next run's stranded path forwards it.
        // The ETH sits in the cold wallet.
        out({ action: "claimed_unforwarded", claimTx: claimTx.hash, amountWei: claimed.toString(), balanceWei: balNow.toString(), openWei: openWei.toString() });
        return;
      }
      assertWithinRecordedClaim(plan.amountWei, openWei);
      if (plan.capped) {
        guardLog("forward_capped", { path: "claim", openWei: openWei.toString(), amountWei: plan.amountWei.toString(), claimTx: claimTx.hash });
      }
      const fwdTx = await wallet.sendTransaction({ to: MASTER, value: plan.amountWei });
      const fwdReceipt = await fwdTx.wait();
      if (fwdReceipt.status !== 1) throw new Error(`Forward tx reverted: ${fwdTx.hash}`);
      applyForwardToLedger(ledger, plan.amountWei, fwdTx.hash.toLowerCase(), new Date().toISOString());
      saveLedger(ledger);
      out({ action: "routed", claimTx: claimTx.hash, forwardTx: fwdTx.hash, amountWei: plan.amountWei.toString(), ...(plan.capped ? { capped: true, openWei: openWei.toString() } : {}) });
      return;
    }

    // Nothing to claim. Stranded path: a previous run claimed but
    // its forward never landed in full. Recovery is sized ONLY by
    // the ledger's open remainder — the live balance can cap the
    // forward DOWN (never below the gas float), never size it UP.
    // No open record ⇒ no forward, whatever the balance holds.
    const openWei = openRemainderWei(ledger);
    if (openWei > 0n) {
      const plan = planForward({ openWei, balanceWei: bal, reserveWei: GAS_FLOAT_WEI });
      if (plan.blocked) {
        guardLog("forward_refused", { path: "stranded", reason: plan.reason, openWei: openWei.toString(), balanceWei: bal.toString() });
        out({ action: "stranded_blocked", owedWei: owed.toString(), openWei: openWei.toString(), balanceWei: bal.toString(), guard: plan.reason });
        return;
      }
      if (!armed) {
        out({ action: "would_forward_stranded", owedWei: owed.toString(), amountWei: plan.amountWei.toString(), openWei: openWei.toString(), balanceWei: bal.toString(), ...(plan.capped ? { capped: true } : {}) });
        return;
      }
      assertWithinRecordedClaim(plan.amountWei, openWei);
      if (plan.capped) {
        guardLog("forward_capped", { path: "stranded", openWei: openWei.toString(), amountWei: plan.amountWei.toString() });
      }
      const oldestOpen = ledger.claims.find((c) => c.status === "open");
      const fwdTx = await wallet.sendTransaction({ to: MASTER, value: plan.amountWei });
      const fwdReceipt = await fwdTx.wait();
      if (fwdReceipt.status !== 1) throw new Error(`Stranded forward tx reverted: ${fwdTx.hash}`);
      applyForwardToLedger(ledger, plan.amountWei, fwdTx.hash.toLowerCase(), new Date().toISOString());
      saveLedger(ledger);
      out({ action: "routed_stranded", claimTx: oldestOpen ? oldestOpen.claimTx : null, forwardTx: fwdTx.hash, amountWei: plan.amountWei.toString(), ...(plan.capped ? { capped: true, openWei: openWei.toString() } : {}) });
      return;
    }

    out({ action: "below_threshold", owedWei: owed.toString(), balanceWei: bal.toString(), minWei: MIN_WEI.toString() });
  } finally {
    if (locked) releaseLock();
  }
}

if (require.main === module) {
  main().catch((e) => {
    out({ action: "error", error: String(e?.message ?? e).slice(0, 300) });
    process.exit(1);
  });
}

module.exports = {
  MIN_WEI,
  GAS_FLOAT_WEI,
  emptyLedger,
  validateLedger,
  loadLedger,
  saveLedger,
  openRemainderWei,
  planForward,
  applyForwardToLedger,
  assertWithinRecordedClaim,
  acquireLock,
  releaseLock,
  guardLog,
};
