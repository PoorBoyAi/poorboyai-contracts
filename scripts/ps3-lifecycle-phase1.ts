import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

// Task 3 phase 1 (testnet only, chain 84532, fresh PS0 factory):
// create a fresh presale token on the PS0 factory, deploy its clone,
// prove the curve is CLOSED during the presale (on-chain revert tx),
// fund an ephemeral non-creator buyer wallet for the later window.
// Writes deployments/base-sepolia-presale-lifecycle.json (state, no keys)
// and state/ps3-buyer.key (ephemeral testnet buyer key, 0600, never reported).
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const ps0 = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-presale.json"), "utf8"));
  const tokenFactory = await ethers.getContractAt("PBTokenFactory", ps0.tokenFactory);
  const presaleFactory = await ethers.getContractAt("PBPresaleFactory", ps0.presaleFactory);
  if ((await tokenFactory.presaleFactory()) !== ps0.presaleFactory) throw new Error("PS0 factory pointer mismatch");

  // Read-only proof that PS0 touched neither production nor variant factory.
  const prod = await ethers.getContractAt("PBTokenFactory", "0xDcBde31F2D9284640657851B4C3E3A805360334f");
  const variant = await ethers.getContractAt("PBTokenFactory", "0x871F2ebcf40762f60685a6B95e24c04377c5A93D");
  const prodPointer = await prod.presaleFactory();
  const variantPointer = await variant.presaleFactory();
  console.log("production factory presaleFactory pointer:", prodPointer);
  console.log("variant factory presaleFactory pointer:", variantPointer);

  const SUPPLY = 1_000_000_000n * 10n ** 18n;
  const VIRTUAL = ethers.parseEther("1.073");
  const allocation = 200_000_000n * 10n ** 18n; // 20% — within 1–30% cap
  const startPrice = (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
  const priceWeiPerToken = startPrice * 2n; // 2x curve start, inside 0.25x–6x band
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
  const latest = await ethers.provider.getBlock("latest");
  const startTime = BigInt(latest!.timestamp) + 3750n; // >1h after deploy, margin for mining
  const endTime = startTime + 3600n; // minimum 1h duration
  const params = {
    token: ethers.ZeroAddress,
    creator: deployer.address,
    allocation,
    priceWeiPerToken,
    softCapWei: ethers.parseEther("0.05"), // contract minimum soft cap
    minContributionWei: ethers.parseEther("0.001"),
    maxContributionWei: hardCapWei,
    whitelistRoot: ethers.ZeroHash,
    startTime,
    endTime,
  };
  const configHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
      [params.creator, params.allocation, params.priceWeiPerToken, params.softCapWei, params.minContributionWei, params.maxContributionWei, params.whitelistRoot, params.startTime, params.endTime, 300n],
    ),
  );
  const launchFee = await tokenFactory.launchFeeWei();
  console.log("launchFeeWei:", launchFee.toString(), "start:", startTime.toString(), "end:", endTime.toString(), "hardCap:", ethers.formatEther(hardCapWei));

  const createTx = await tokenFactory.createTokenWithPresale("PS3 Lifecycle", "PS3L", "Task 3 Sepolia presale lifecycle test token", "", "", "", "", allocation, configHash, { value: launchFee });
  const createReceipt = await createTx.wait();
  const created = createReceipt!.logs.map((log) => { try { return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data }); } catch { return null; } }).find((e) => e?.name === "TokenCreated");
  const tokenAddress = created!.args.tokenAddress as string;
  console.log("Lifecycle token:", tokenAddress, createReceipt!.hash);

  params.token = tokenAddress;
  const deployTx = await presaleFactory.deployPresale(params, 300n);
  const deployReceipt = await deployTx.wait();
  const cloneAddress = await presaleFactory.presaleOf(tokenAddress);
  console.log("Lifecycle clone:", cloneAddress, deployReceipt!.hash);

  const infoBefore = await tokenFactory.tokens(tokenAddress);
  console.log("presaleResolved before finalize:", infoBefore.presaleResolved, "tokenReserve:", infoBefore.tokenReserve.toString(), "presaleReserved:", infoBefore.presaleReserved.toString());

  // Curve-closed proof: a real on-chain buy tx must revert (status 0).
  const buyData = tokenFactory.interface.encodeFunctionData("buy", [tokenAddress, 0n]);
  const revertTx = await deployer.sendTransaction({ to: ps0.tokenFactory, data: buyData, value: ethers.parseEther("0.0001"), gasLimit: 300000n });
  const revertReceipt = await revertTx.wait();
  console.log("curve-buy-during-presale tx:", revertTx.hash, "status:", revertReceipt!.status);
  if (revertReceipt!.status !== 0) throw new Error("Curve buy during presale did NOT revert — aborting");

  // Ephemeral non-creator buyer (testnet only): funded 0.002 ETH, will
  // contribute 0.0015 ETH in the window (< 0.05 soft cap => honest failure leg).
  const buyer = ethers.Wallet.createRandom();
  const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.002") });
  await fundTx.wait();
  console.log("Buyer wallet:", buyer.address, "fund tx:", fundTx.hash);
  const keyPath = path.join(__dirname, "..", "state", "ps3-buyer.key");
  fs.writeFileSync(keyPath, buyer.privateKey, { mode: 0o600 });
  try { fs.chmodSync(keyPath, 0o600); } catch {}

  const record = {
    chainId: 84532, ps0Factory: ps0.tokenFactory, ps0PresaleFactory: ps0.presaleFactory,
    ps0Implementation: ps0.presaleImplementation, deployer: deployer.address,
    productionFactoryPresalePointer: prodPointer, variantFactoryPresalePointer: variantPointer,
    token: tokenAddress, clone: cloneAddress, allocation: allocation.toString(),
    priceWeiPerToken: priceWeiPerToken.toString(), startPrice: startPrice.toString(),
    hardCapWei: hardCapWei.toString(), softCapWei: params.softCapWei.toString(),
    startTime: startTime.toString(), endTime: endTime.toString(),
    startTimeISO: new Date(Number(startTime) * 1000).toISOString(),
    endTimeISO: new Date(Number(endTime) * 1000).toISOString(),
    buyer: buyer.address, plannedContributionWei: ethers.parseEther("0.0015").toString(),
    txs: { createTokenWithPresale: createReceipt!.hash, deployPresale: deployReceipt!.hash, curveBuyRevert: revertTx.hash, fundBuyer: fundTx.hash },
    phase: "phase1-done",
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-presale-lifecycle.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 2));
}
main().catch((err) => { console.error(err); process.exit(1); });
