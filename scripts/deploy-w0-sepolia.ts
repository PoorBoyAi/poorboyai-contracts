import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * W0 Base Sepolia deploy + smoke.
 *
 * TESTNET ONLY: refuses to run on any chain other than 84532.
 * Uses DEPLOYER_PRIVATE_KEY from .env — a fresh, testnet-only key created
 * for this build (see BUILD_NOTES). No production key is involved, ever.
 *
 * Steps: deploy factory + locker → wire the graduation roles (deployer
 * wears the graduator + recipient hats for the smoke only; real role
 * separation is a W6 custody matter) → create a probe token → one small
 * buy → one small sell → claim the accrued creator fee → verify state
 * on-chain. Writes deployments/base-sepolia.json with every address and
 * transaction hash.
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(
      `W0 deploy is Base Sepolia ONLY. Refusing chain ${network.chainId}.`,
    );
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH (testnet)");
  if (balance === 0n) {
    throw new Error("Deployer has no Base Sepolia ETH. Fund it from a faucet first.");
  }

  const record: Record<string, unknown> = {
    chainId: 84532,
    deployer: deployer.address,
    txs: {} as Record<string, string>,
  };
  const txs = record.txs as Record<string, string>;

  // ── Deploy ──────────────────────────────────────────────────────────────
  const factory = await ethers.deployContract("PBTokenFactory");
  await factory.waitForDeployment();
  txs.factoryDeploy = factory.deploymentTransaction()!.hash;
  record.factory = await factory.getAddress();
  console.log("PBTokenFactory:", record.factory, txs.factoryDeploy);

  const locker = await ethers.deployContract("PBLiquidityLocker");
  await locker.waitForDeployment();
  txs.lockerDeploy = locker.deploymentTransaction()!.hash;
  record.locker = await locker.getAddress();
  console.log("PBLiquidityLocker:", record.locker, txs.lockerDeploy);

  // On-chain existence proof.
  for (const [name, addr] of [
    ["factory", record.factory],
    ["locker", record.locker],
  ] as const) {
    const code = await ethers.provider.getCode(addr as string);
    if (code === "0x") throw new Error(`${name} has no code on-chain`);
    console.log(`${name} code bytes:`, (code.length - 2) / 2);
  }

  // ── Wire graduation roles (smoke hats; W6 splits these for real) ───────
  txs.setGraduator = (await (await factory.setGraduator(deployer.address)).wait())!.hash;
  txs.setGraduationRecipient = (
    await (await factory.setGraduationRecipient(deployer.address)).wait()
  )!.hash;
  console.log("graduator + graduationRecipient set to deployer (smoke only)");

  // ── Smoke: create → buy → sell → claim ──────────────────────────────────
  const createTx = await factory.createToken(
    "W0 Probe",
    "W0P",
    "LaunchPad W0 Sepolia smoke token",
    "",
    "",
    "",
    "",
  );
  const createReceipt = await createTx.wait();
  txs.createToken = createReceipt!.hash;
  const created = createReceipt!.logs
    .map((log) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "TokenCreated");
  const tokenAddress = created.args.tokenAddress as string;
  record.probeToken = tokenAddress;
  console.log("Probe token:", tokenAddress, txs.createToken);

  const buyValue = ethers.parseEther("0.01");
  const [quotedOut] = await factory.getBuyQuote(tokenAddress, buyValue);
  const buyTx = await factory.buy(tokenAddress, quotedOut, { value: buyValue });
  txs.buy = (await buyTx.wait())!.hash;
  console.log("Buy:", txs.buy, "tokens out:", ethers.formatEther(quotedOut));

  const sellAmount = quotedOut / 2n;
  const [quotedEth] = await factory.getSellQuote(tokenAddress, sellAmount);
  const sellTx = await factory.sell(tokenAddress, sellAmount, quotedEth);
  txs.sell = (await sellTx.wait())!.hash;
  console.log("Sell:", txs.sell, "ETH out:", ethers.formatEther(quotedEth));

  const owed = await factory.creatorFeesOwed(tokenAddress);
  console.log("Creator fees accrued (pull-based):", ethers.formatEther(owed));
  if (owed === 0n) throw new Error("Expected non-zero accrued creator fees");
  const claimTx = await factory.claimCreatorFees(tokenAddress);
  txs.claimCreatorFees = (await claimTx.wait())!.hash;
  console.log("Claim:", txs.claimCreatorFees);
  if ((await factory.creatorFeesOwed(tokenAddress)) !== 0n) {
    throw new Error("Creator fees not zeroed after claim");
  }

  const info = await factory.tokens(tokenAddress);
  record.finalState = {
    ethReserve: info.ethReserve.toString(),
    tokenReserve: info.tokenReserve.toString(),
    platformFeesAccrued: (await factory.platformFeesAccrued()).toString(),
    creatorFeesOwed: "0",
    graduated: info.graduated,
  };
  console.log("Final factory state:", record.finalState);

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "base-sepolia.json"),
    JSON.stringify(record, null, 2),
  );
  console.log("\nWrote deployments/base-sepolia.json");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
