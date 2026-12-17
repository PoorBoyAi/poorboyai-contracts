// PBStakingVaultV2 — Base Sepolia lifecycle proof (2026-12-07 wave).
// Deploys V2 (V1 + the stPBLP receipt token) with W0P as the stake
// token and a house mock USDC (6-dec) as the reward token,
// lockDuration = 300 s, then runs the FULL lifecycle with real
// transactions from two house wallets (launch deployer = owner +
// staker A; creator/cold = staker B):
//   A stakes -> receipt balance == stake in A's wallet -> receipt
//   transfer/approve attempts revert (static calls) -> owner deposits
//   (600 s stream) -> early unstake reverts -> B stakes mid-stream ->
//   stream ends -> both claim (receipt untouched, exact deltas) ->
//   A unstakes in two parts (partial burn, then the rest) -> B
//   unstakes -> receipt supply 0 == totalStaked 0, vault empty.
// Every phase is recorded to deployments/base-sepolia-staking-v2.json
// as it completes, so a re-run resumes instead of duplicating.
// Testnet only.
const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
require("dotenv").config({ path: path.join(__dirname, "..", ".env.launch") });
const { ethers } = require("ethers");

const RPC = "https://base-sepolia-rpc.publicnode.com";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const CREATOR_COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const SEPOLIA_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const W0P = "0x87aA2fC56AE766199338A1a0d1666A991E2774Ef";
const OUT_PATH = path.join(__dirname, "..", "deployments", "base-sepolia-staking-v2.json");

const LOCK = 300; // seconds (proof instance; mainnet uses 30 days)
const STREAM = 600; // seconds
const STAKE_A = ethers.parseEther("50");
const STAKE_B = ethers.parseEther("50");
const DEPOSIT = 60_000_000n; // 60.00 mock USDC (6 dec) -> rate 100_000/s exact

const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function approve(address,uint256) returns (bool)",
  "function transfer(address,uint256) returns (bool)",
  "function symbol() view returns (string)",
];
const FACTORY_ABI = ["function buy(address tokenAddress, uint256 minTokensOut) payable"];

function artifact(name, file) {
  return require(path.join(__dirname, "..", "artifacts", "src", file, name + ".json"));
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function nowTs(provider) {
  return Number((await provider.getBlock("latest")).timestamp);
}
async function waitUntil(provider, target, label) {
  for (;;) {
    const t = await nowTs(provider);
    if (t >= target) return t;
    console.log(`waiting for ${label}: now ${t}, target ${target}`);
    await sleep(20000);
  }
}

(async () => {
  const provider = new ethers.JsonRpcProvider(RPC);
  // NonceManager: the public RPC is a load-balanced pool and a plain
  // wallet can read a stale nonce from a lagging node (first run died
  // on exactly that). Local nonce tracking avoids it. Addresses are
  // captured from the raw wallets (the manager exposes no .address).
  const deployerRaw = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, provider);
  const stakerBRaw = ethers.Wallet.fromPhrase(process.env.DEPLOYER_MNEMONIC, provider);
  const A_ADDR = deployerRaw.address;
  const B_ADDR = stakerBRaw.address;
  if (A_ADDR !== EXPECTED_DEPLOYER) throw new Error("deployer mismatch: " + A_ADDR);
  if (B_ADDR.toLowerCase() !== CREATOR_COLD.toLowerCase()) {
    throw new Error("creator/cold mismatch: " + B_ADDR);
  }
  const deployer = new ethers.NonceManager(deployerRaw);
  const stakerB = new ethers.NonceManager(stakerBRaw);
  console.log("deployer/owner/A:", A_ADDR);
  console.log("staker B (creator/cold):", B_ADDR);

  const record = fs.existsSync(OUT_PATH)
    ? JSON.parse(fs.readFileSync(OUT_PATH, "utf8"))
    : { chainId: 84532, deployer: A_ADDR, stakerB: B_ADDR, txs: {}, phases: {} };
  const save = () => fs.writeFileSync(OUT_PATH, JSON.stringify(record, null, 2));
  const done = (k) => record.phases[k] === "done";
  const mark = (k) => { record.phases[k] = "done"; save(); };

  const startEth = await provider.getBalance(A_ADDR);
  console.log("deployer ETH:", ethers.formatEther(startEth));
  if (startEth < ethers.parseEther("0.0015")) throw new Error("deployer ETH too low for the proof");

  // ── Deploy mock reward token + vault (or reuse recorded) ──────────
  const usdArt = artifact("MockRewardUSD", "mocks/MockRewardUSD.sol");
  let usdAddr = record.rewardToken;
  if (!usdAddr) {
    const f = new ethers.ContractFactory(usdArt.abi, usdArt.bytecode, deployer);
    const c = await f.deploy("Proof USD", "pUSD");
    record.txs.rewardTokenDeploy = c.deploymentTransaction().hash;
    await c.waitForDeployment();
    usdAddr = await c.getAddress();
    record.rewardToken = usdAddr;
    const mintTx = await c.mint(A_ADDR, 1_000_000_000n); // 1,000 pUSD
    await mintTx.wait();
    record.txs.rewardTokenMint = mintTx.hash;
    save();
    console.log("mock USDC:", usdAddr);
  }
  const usd = new ethers.Contract(usdAddr, usdArt.abi, deployer);

  const vaultArt = artifact("PBStakingVaultV2", "PBStakingVaultV2.sol");
  let vaultAddr = record.vault;
  if (!vaultAddr) {
    const f = new ethers.ContractFactory(vaultArt.abi, vaultArt.bytecode, deployer);
    const c = await f.deploy(
      W0P, usdAddr, LOCK,
      ethers.parseEther("1000000"), ethers.parseEther("10000000"),
    );
    record.txs.vaultDeploy = c.deploymentTransaction().hash;
    await c.waitForDeployment();
    vaultAddr = await c.getAddress();
    record.vault = vaultAddr;
    save();
    console.log("PBStakingVaultV2:", vaultAddr);
  }
  const vaultA = new ethers.Contract(vaultAddr, vaultArt.abi, deployer);
  const vaultB = new ethers.Contract(vaultAddr, vaultArt.abi, stakerB);

  // ── Receipt token wiring (deployed by the vault constructor) ──────
  const receiptArt = artifact("PBStakingReceipt", "PBStakingReceipt.sol");
  let receiptAddr = record.receiptToken;
  if (!receiptAddr) {
    receiptAddr = await vaultA.receiptToken();
    if (!receiptAddr || receiptAddr === ethers.ZeroAddress) throw new Error("no receipt token");
    record.receiptToken = receiptAddr;
    save();
  }
  const receiptA = new ethers.Contract(receiptAddr, receiptArt.abi, deployer);
  const receiptB = new ethers.Contract(receiptAddr, receiptArt.abi, stakerB);
  if (!done("receiptWiring")) {
    const rName = await receiptA.name();
    const rSymbol = await receiptA.symbol();
    const rDecimals = await receiptA.decimals();
    const rVault = await receiptA.vault();
    if (rName !== "Staked PoorBoyAI") throw new Error("receipt name: " + rName);
    if (rSymbol !== "stPBLP") throw new Error("receipt symbol: " + rSymbol);
    if (rDecimals !== 18n && rDecimals !== 18) throw new Error("receipt decimals: " + rDecimals);
    if (rVault.toLowerCase() !== vaultAddr.toLowerCase()) throw new Error("receipt vault pointer: " + rVault);
    record.receiptMeta = { name: rName, symbol: rSymbol, decimals: Number(rDecimals), vault: rVault };
    mark("receiptWiring");
    console.log("receipt token:", receiptAddr, rName, rSymbol, "vault pointer OK");
  }
  async function expectInvariant(label) {
    const supply = await receiptA.totalSupply();
    const total = await vaultA.totalStaked();
    if (supply !== total) throw new Error(`invariant supply!=totalStaked at ${label}: ${supply} vs ${total}`);
    for (const [rc, vc, who] of [[receiptA, vaultA, "A"], [receiptB, vaultB, "B"]]) {
      const addr = who === "A" ? A_ADDR : B_ADDR;
      const rb = await rc.balanceOf(addr);
      const sb = await vc.stakedBalance(addr);
      if (rb !== sb) throw new Error(`invariant receipt!=staked for ${who} at ${label}: ${rb} vs ${sb}`);
    }
  }

  // ── Fund staker B with gas if needed ───────────────────────────────
  const bEth = await provider.getBalance(B_ADDR);
  console.log("staker B ETH:", ethers.formatEther(bEth));
  if (bEth < ethers.parseEther("0.0005") && !done("fundB")) {
    const tx = await deployer.sendTransaction({ to: B_ADDR, value: ethers.parseEther("0.001") });
    await tx.wait();
    record.txs.fundB = tx.hash;
    mark("fundB");
    console.log("funded B with gas:", tx.hash);
  }

  // ── Make sure both stakers hold enough W0P ────────────────────────
  const w0p = new ethers.Contract(W0P, ERC20_ABI, deployer);
  const w0pB = new ethers.Contract(W0P, ERC20_ABI, stakerB);
  let aW0P = await w0p.balanceOf(A_ADDR);
  let bW0P = await w0p.balanceOf(B_ADDR);
  console.log("W0P: A", ethers.formatEther(aW0P), "B", ethers.formatEther(bW0P));
  if (aW0P < STAKE_A + STAKE_B && !done("stakeA")) {
    const factory = new ethers.Contract(SEPOLIA_FACTORY, FACTORY_ABI, deployer);
    const buyTx = await factory.buy(W0P, 0n, { value: ethers.parseEther("0.001") });
    await buyTx.wait();
    record.txs.w0pTopupBuy = buyTx.hash;
    save();
    aW0P = await w0p.balanceOf(A_ADDR);
    console.log("topped up W0P:", buyTx.hash, "A now", ethers.formatEther(aW0P));
  }
  if (bW0P < STAKE_B && !done("stakeB")) {
    const need = STAKE_B - bW0P;
    if (aW0P < need) throw new Error("not enough W0P to fund B");
    const tx = await w0p.transfer(B_ADDR, need);
    await tx.wait();
    record.txs.fundBW0P = tx.hash;
    save();
    bW0P = await w0p.balanceOf(B_ADDR);
    console.log("funded B with W0P:", tx.hash, "B now", ethers.formatEther(bW0P));
  }

  // ── Phase 1: A stakes ──────────────────────────────────────────────
  if (!done("stakeA")) {
    const ap = await w0p.approve(vaultAddr, STAKE_A);
    await ap.wait();
    record.txs.approveA = ap.hash;
    const tx = await vaultA.stake(STAKE_A);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("stake A failed");
    record.txs.stakeA = tx.hash;
    record.stakeATs = Number((await provider.getBlock(rc.blockNumber)).timestamp);
    // Receipt: A's wallet must now SHOW the stake as a token balance.
    const rBal = await receiptA.balanceOf(A_ADDR);
    if (rBal !== STAKE_A) throw new Error("receipt balance A after stake: " + rBal);
    await expectInvariant("stakeA");
    record.receiptAfterStakeA = rBal.toString();
    mark("stakeA");
    console.log("A staked 50 W0P:", tx.hash, "at", record.stakeATs, "— receipt balance A:", ethers.formatEther(rBal), "stPBLP");
  }

  // ── Phase 1b: receipt is non-transferable (static calls, no gas) ──
  if (!done("receiptNonTransferable")) {
    let tReverted = false;
    try { await receiptA.transfer.staticCall(B_ADDR, 1n); } catch { tReverted = true; }
    if (!tReverted) throw new Error("receipt transfer did NOT revert");
    let aReverted = false;
    try { await receiptA.approve.staticCall(B_ADDR, 1n); } catch { aReverted = true; }
    if (!aReverted) throw new Error("receipt approve did NOT revert");
    let tfReverted = false;
    try { await receiptB.transferFrom.staticCall(A_ADDR, B_ADDR, 1n); } catch { tfReverted = true; }
    if (!tfReverted) throw new Error("receipt transferFrom did NOT revert");
    let mReverted = false;
    try { await receiptA.mint.staticCall(A_ADDR, 1n); } catch { mReverted = true; }
    if (!mReverted) throw new Error("receipt mint by non-vault did NOT revert");
    record.receiptNonTransferable = true;
    mark("receiptNonTransferable");
    console.log("receipt transfer/transferFrom/approve all revert; mint by non-vault reverts");
  }

  // ── Phase 2: owner deposits the reward stream ──────────────────────
  if (!done("deposit")) {
    const ap = await usd.approve(vaultAddr, DEPOSIT);
    await ap.wait();
    record.txs.approveDeposit = ap.hash;
    const tx = await vaultA.depositRewards(DEPOSIT, STREAM);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("deposit failed");
    record.txs.deposit = tx.hash;
    record.depositTs = Number((await provider.getBlock(rc.blockNumber)).timestamp);
    record.periodFinish = Number(await vaultA.periodFinish());
    record.rewardRate = (await vaultA.rewardRate()).toString();
    mark("deposit");
    console.log("deposited 60 pUSD over 600 s:", tx.hash, "finish", record.periodFinish, "rate", record.rewardRate);
  }
  if (BigInt(record.rewardRate) !== DEPOSIT / BigInt(STREAM)) throw new Error("unexpected reward rate");

  // ── Phase 3: early unstake must revert (static calls, no gas) ──────
  if (!done("earlyUnstakeReverts")) {
    let aReverted = false;
    try { await vaultA.unstake.staticCall(1n); } catch { aReverted = true; }
    if (!aReverted) throw new Error("A early unstake did NOT revert");
    record.earlyUnstakeReverted = true;
    mark("earlyUnstakeReverts");
    console.log("early-unstake static call reverted as required (A still locked)");
  }

  // ── Phase 4: B stakes mid-stream (at ~deposit + 300 s) ─────────────
  if (!done("stakeB")) {
    await waitUntil(provider, record.depositTs + 290, "mid-stream");
    const ap = await w0pB.approve(vaultAddr, STAKE_B);
    await ap.wait();
    record.txs.approveB = ap.hash;
    const tx = await vaultB.stake(STAKE_B);
    const rc = await tx.wait();
    if (rc.status !== 1) throw new Error("stake B failed");
    record.txs.stakeB = tx.hash;
    record.stakeBTs = Number((await provider.getBlock(rc.blockNumber)).timestamp);
    const rBalB = await receiptB.balanceOf(B_ADDR);
    if (rBalB !== STAKE_B) throw new Error("receipt balance B after stake: " + rBalB);
    await expectInvariant("stakeB");
    mark("stakeB");
    console.log("B staked 50 W0P mid-stream:", tx.hash, "at", record.stakeBTs, "- receipt balance B:", ethers.formatEther(rBalB), "stPBLP");
  }

  // ── Phase 5: stream ends; verify expected earnings exactly ─────────
  await waitUntil(provider, record.periodFinish + 2, "stream end");
  const rate = BigInt(record.rewardRate);
  const seg1 = BigInt(record.stakeBTs - record.depositTs); // A alone
  const seg2 = BigInt(record.periodFinish - record.stakeBTs); // A + B, equal stakes
  const expectedA = rate * seg1 + (rate * seg2) / 2n;
  const expectedB = (rate * seg2) / 2n;
  const earnedA = await vaultA.earned(A_ADDR);
  const earnedB = await vaultA.earned(B_ADDR);
  console.log("earned A:", earnedA.toString(), "expected:", expectedA.toString());
  console.log("earned B:", earnedB.toString(), "expected:", expectedB.toString());
  if (earnedA !== expectedA || earnedB !== expectedB) throw new Error("earned mismatch vs expected math");
  if (earnedA + earnedB !== DEPOSIT) throw new Error("earnings do not sum to the deposit");
  record.expected = { a: expectedA.toString(), b: expectedB.toString() };
  mark("earningsVerified");

  // ── Phase 6: both claim, exact deltas ──────────────────────────────
  if (!done("claims")) {
    const aBefore = await usd.balanceOf(A_ADDR);
    const txA = await vaultA.claim();
    await txA.wait();
    record.txs.claimA = txA.hash;
    const aDelta = (await usd.balanceOf(A_ADDR)) - aBefore;
    const bBefore = await usd.balanceOf(B_ADDR);
    const txB = await vaultB.claim();
    await txB.wait();
    record.txs.claimB = txB.hash;
    const bDelta = (await usd.balanceOf(B_ADDR)) - bBefore;
    console.log("claim deltas: A", aDelta.toString(), "B", bDelta.toString());
    if (aDelta !== expectedA || bDelta !== expectedB) throw new Error("claim delta mismatch");
    // Claims pay rewards only - the receipt must be untouched.
    await expectInvariant("claims");
    if ((await receiptA.balanceOf(A_ADDR)) !== STAKE_A) throw new Error("claim changed A receipt");
    if ((await receiptB.balanceOf(B_ADDR)) !== STAKE_B) throw new Error("claim changed B receipt");
    record.claimDeltas = { a: aDelta.toString(), b: bDelta.toString() };
    mark("claims");
  }

  // ── Phase 7: unstakes after unlock; A goes in two parts (partial
  //    burn first), B in full; vault and receipt supply end empty ────
  if (!done("unstakes")) {
    const bUnlock = record.stakeBTs + LOCK;
    await waitUntil(provider, bUnlock + 1, "B unlock");
    const aW0PBefore = await w0p.balanceOf(A_ADDR);
    // A unstakes HALF first: exactly half the receipt must burn.
    const HALF_A = STAKE_A / 2n;
    const txA1 = await vaultA.unstake(HALF_A);
    await txA1.wait();
    record.txs.unstakeA1 = txA1.hash;
    const rAfterHalf = await receiptA.balanceOf(A_ADDR);
    if (rAfterHalf !== STAKE_A - HALF_A) throw new Error("partial burn wrong: receipt A " + rAfterHalf);
    await expectInvariant("unstakeA1-partial");
    console.log("A partial unstake (25 W0P):", txA1.hash, "- receipt A now", ethers.formatEther(rAfterHalf), "stPBLP");
    // A unstakes the rest.
    const txA = await vaultA.unstake(STAKE_A - HALF_A);
    await txA.wait();
    record.txs.unstakeA2 = txA.hash;
    const aDelta = (await w0p.balanceOf(A_ADDR)) - aW0PBefore;
    if ((await receiptA.balanceOf(A_ADDR)) !== 0n) throw new Error("receipt A not zero after full unstake");
    const bW0PBefore = await w0p.balanceOf(B_ADDR);
    const txB = await vaultB.unstake(STAKE_B);
    await txB.wait();
    record.txs.unstakeB = txB.hash;
    const bDelta = (await w0p.balanceOf(B_ADDR)) - bW0PBefore;
    console.log("unstake deltas: A", ethers.formatEther(aDelta), "B", ethers.formatEther(bDelta));
    if (aDelta !== STAKE_A || bDelta !== STAKE_B) throw new Error("unstake delta mismatch");
    if ((await receiptB.balanceOf(B_ADDR)) !== 0n) throw new Error("receipt B not zero after unstake");
    await expectInvariant("unstakes-done");
    record.unstakeDeltas = { a: aDelta.toString(), b: bDelta.toString() };
    mark("unstakes");
  }

  const vaultW0P = await w0p.balanceOf(vaultAddr);
  const vaultUSD = await usd.balanceOf(vaultAddr);
  const totalStaked = await vaultA.totalStaked();
  const receiptSupply = await receiptA.totalSupply();
  console.log("vault final: W0P", vaultW0P.toString(), "pUSD", vaultUSD.toString(), "totalStaked", totalStaked.toString(), "receiptSupply", receiptSupply.toString());
  if (vaultW0P !== 0n || vaultUSD !== 0n || totalStaked !== 0n || receiptSupply !== 0n) throw new Error("vault/receipt not empty at the end");
  record.vaultEmptyAtEnd = true;
  record.receiptEmptyAtEnd = true;
  record.deployerEthSpent = (startEth - (await provider.getBalance(A_ADDR))).toString();
  save();
  console.log("SEPOLIA V2 LIFECYCLE PROOF COMPLETE — record:", OUT_PATH);
})().catch((e) => {
  console.error("PROOF FAILED:", e.message || e);
  process.exit(1);
});
