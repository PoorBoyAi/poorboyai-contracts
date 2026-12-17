import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PS6 — LaunchPad F8/F9/F16 fixes rehearsal, PHASE 2 (testnet only, chain 84532).
 * Runs after the presale window opens. Contributes to both presale clones.
 *
 * - Success buyers S1/S2 were funded exactly 0.0251 each in phase 1 — that
 *   covers the contribution but NOT gas. This script tops each up 0.00001
 *   from the deployer (balance ~0.00034) before they contribute. Resume-safe:
 *   a buyer whose contribution is already on-chain is skipped.
 * - FAILURE leg is conditional: the deployer needs >= 0.0012 ETH to fund the
 *   failure buyer (0.001 contribution + gas). That needs the faucet drip
 *   (Alchemy 0.1 ETH/24h, no account, captcha in browser) to the deployer.
 *   If the balance is short, the failure leg is SKIPPED and recorded as
 *   blocked-on-faucet — the success leg still runs. Phase 3 re-checks.
 * - Verifies on-chain: success totalRaised == 0.0502, failure totalRaised ==
 *   0.001 (if funded). Merges phase "phase2-done" into the rehearsal JSON.
 */
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer`);
  }
  const dir = path.join(__dirname, "..");
  const statePath = path.join(dir, "deployments", "base-sepolia-fixes-rehearsal.json");
  const rec: any = JSON.parse(fs.readFileSync(statePath, "utf8"));
  if (rec.phase !== "phase1-done") throw new Error(`Unexpected phase ${rec.phase} — expected phase1-done`);
  const startTime = BigInt(rec.window.startTime);
  const latest = await ethers.provider.getBlock("latest");
  if (BigInt(latest!.timestamp) < startTime) {
    throw new Error(`Too early — window opens ${rec.window.startISO} (now ${new Date(Number(latest!.timestamp) * 1000).toISOString()}). Re-run after the window opens.`);
  }
  const successClone = await ethers.getContractAt("PBPresale", rec.successClone);
  const failureClone = await ethers.getContractAt("PBPresale", rec.failureClone);
  const txs = rec.txs as Record<string, string>;

  const loadBuyer = (file: string, expected: string) => {
    const key = fs.readFileSync(path.join(dir, "state", file), "utf8").trim();
    const w = new ethers.Wallet(key, ethers.provider);
    if (w.address.toLowerCase() !== expected.toLowerCase()) throw new Error(`${file} key mismatch — ABORT`);
    return w;
  };
  const buyer1 = loadBuyer("ps6-success-buyer1.key", rec.buyers.successBuyer1);
  const buyer2 = loadBuyer("ps6-success-buyer2.key", rec.buyers.successBuyer2);
  const buyerF = loadBuyer("ps6-failure-buyer.key", rec.buyers.failureBuyer);

  // Gas top-ups for the success buyers (phase 1 funded exactly the contribution).
  const balBefore = await ethers.provider.getBalance(deployer.address);
  console.log("deployer balance:", ethers.formatEther(balBefore));
  for (const [name, b] of [["buyer1", buyer1], ["buyer2", buyer2]] as const) {
    const bal = await ethers.provider.getBalance(b.address);
    if (bal < ethers.parseEther("0.02511")) {
      const top = ethers.parseEther("0.00002") - bal + ethers.parseEther("0.0251");
      const topUp = top > 0n ? top : 0n;
      if (topUp > 0n) {
        const tx = await deployer.sendTransaction({ to: b.address, value: topUp });
        await tx.wait();
        console.log(`${name} topped up ${ethers.formatEther(topUp)} (tx ${tx.hash})`);
      }
    }
    console.log(`${name} balance:`, ethers.formatEther(await ethers.provider.getBalance(b.address)));
  }

  // Success contributions (resume-safe).
  const contrib = async (clone: any, buyer: any, amount: bigint, label: string) => {
    const already = await clone.contributions(buyer.address);
    if (already >= amount) {
      console.log(`${label}: already contributed ${ethers.formatEther(already)} — skipping`);
      return "already";
    }
    const tx = await clone.connect(buyer).contribute([], { value: amount });
    const r = await tx.wait();
    console.log(`${label}: contributed ${ethers.formatEther(amount)} (tx ${r!.hash})`);
    return r!.hash;
  };
  txs.contributeBuyer1 = await contrib(successClone, buyer1, ethers.parseEther("0.0251"), "S1");
  txs.contributeBuyer2 = await contrib(successClone, buyer2, ethers.parseEther("0.0251"), "S2");
  const raised = await successClone.totalRaised();
  console.log("success totalRaised:", ethers.formatEther(raised));
  if (raised !== ethers.parseEther("0.0502")) throw new Error(`Success raised ${ethers.formatEther(raised)} != 0.0502 — ABORT`);

  // Failure leg — only if the deployer can fund it (faucet drip).
  const balAfterS = await ethers.provider.getBalance(deployer.address);
  rec.failureLeg = { funded: false, reason: "" };
  if (balAfterS >= ethers.parseEther("0.0012")) {
    const fBal = await ethers.provider.getBalance(buyerF.address);
    if (fBal < ethers.parseEther("0.00101")) {
      const tx = await deployer.sendTransaction({ to: buyerF.address, value: ethers.parseEther("0.00101") - fBal });
      await tx.wait();
      txs.fundFailureBuyer = tx.hash;
      console.log("failure buyer funded 0.00101 (tx", tx.hash + ")");
    }
    txs.contributeFailureBuyer = await contrib(failureClone, buyerF, ethers.parseEther("0.001"), "F");
    const fRaised = await failureClone.totalRaised();
    console.log("failure totalRaised:", ethers.formatEther(fRaised));
    if (fRaised !== ethers.parseEther("0.001")) throw new Error(`Failure raised ${ethers.formatEther(fRaised)} != 0.001 — ABORT`);
    rec.failureLeg = { funded: true, reason: "faucet drip present (or balance allowed)" };
    rec.buyers.failureBuyerFunded = true;
  } else {
    rec.failureLeg = { funded: false, reason: `blocked-on-faucet: deployer balance ${ethers.formatEther(balAfterS)} < 0.0012 — drip ~0.005 Sepolia ETH to ${deployer.address} (Alchemy faucet, 0.1 ETH/24h, no account) and re-run phase 2 for the failure leg, or let phase 3 report it.` };
    console.log("FAILURE LEG SKIPPED:", rec.failureLeg.reason);
  }

  rec.phase = "phase2-done";
  fs.writeFileSync(statePath, JSON.stringify(rec, null, 2));
  console.log("\nPhase 2 done. State:", JSON.stringify({ phase: rec.phase, successRaised: ethers.formatEther(raised), failureLeg: rec.failureLeg }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
