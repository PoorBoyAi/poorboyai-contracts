import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * PS0 Base Sepolia deploy + smoke — LaunchPad presale module.
 *
 * TESTNET ONLY: refuses to run on any chain other than 84532.
 * Uses DEPLOYER_PRIVATE_KEY from .env — the same testnet-only key as
 * the token lane's W0 / NFT lane's N0 deploys (0xAD7A…90F1, see
 * BUILD_NOTES). No production key is involved, ever; the mainnet
 * presale deploy (PS6) runs from the cold LaunchPad owner key under
 * separate orders, not this script.
 *
 * Steps: deploy PBTokenFactory (with the presale delta) → deploy the
 * PBPresale implementation (born locked) → deploy PBPresaleFactory →
 * wire tokenFactory.setPresaleFactory → verify code + state on-chain →
 * smoke: create a presale probe token (20% allocation, config hash
 * computed exactly as PBPresale computes it) → deployPresale → verify
 * registration, the pointer lock, the clone's terms and fee snapshot.
 * (Contributions need the presale window, which starts ≥1h after
 * creation by contract — the live contribution/claim/refund rehearsal
 * is PS4's job, on top of this deployment.)
 * Writes deployments/base-sepolia-presale.json with every address and
 * transaction hash.
 *
 * FAIL-CLOSED: a zero deployer balance stops the run before any deploy
 * is attempted (fund the testnet deployer from a faucet first — the
 * same single drip the token W0 and NFT N0 deploys are waiting on).
 */
async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(
      `PS0 deploy is Base Sepolia ONLY. Refusing chain ${network.chainId}.`,
    );
  }
  const expected = process.env.BASE_SEPOLIA_DEPLOYER_ADDRESS;
  if (expected && deployer.address.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(
      `Deployer ${deployer.address} does not match BASE_SEPOLIA_DEPLOYER_ADDRESS ${expected}. Refusing.`,
    );
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH (testnet)");
  if (balance === 0n) {
    throw new Error(
      "Deployer has no Base Sepolia ETH. Fund it from a faucet first.",
    );
  }

  const record: Record<string, unknown> = {
    chainId: 84532,
    deployer: deployer.address,
    txs: {} as Record<string, string>,
  };
  const txs = record.txs as Record<string, string>;

  // ── Deploy token factory (presale delta included) ───────────────────
  const tokenFactory = await ethers.deployContract("PBTokenFactory");
  await tokenFactory.waitForDeployment();
  txs.tokenFactoryDeploy = tokenFactory.deploymentTransaction()!.hash;
  record.tokenFactory = await tokenFactory.getAddress();
  console.log("PBTokenFactory:", record.tokenFactory, txs.tokenFactoryDeploy);

  // ── Deploy presale implementation + presale factory ─────────────────
  const impl = await ethers.deployContract("PBPresale");
  await impl.waitForDeployment();
  txs.presaleImplementationDeploy = impl.deploymentTransaction()!.hash;
  record.presaleImplementation = await impl.getAddress();
  console.log("PBPresale implementation:", record.presaleImplementation, txs.presaleImplementationDeploy);
  if ((await impl.initialized()) !== true) {
    throw new Error("PBPresale implementation is not born initialized");
  }

  const presaleFactory = await ethers.deployContract("PBPresaleFactory", [
    record.presaleImplementation,
    record.tokenFactory,
  ]);
  await presaleFactory.waitForDeployment();
  txs.presaleFactoryDeploy = presaleFactory.deploymentTransaction()!.hash;
  record.presaleFactory = await presaleFactory.getAddress();
  console.log("PBPresaleFactory:", record.presaleFactory, txs.presaleFactoryDeploy);

  // On-chain existence proof.
  for (const [name, addr] of [
    ["tokenFactory", record.tokenFactory],
    ["presaleImplementation", record.presaleImplementation],
    ["presaleFactory", record.presaleFactory],
  ] as const) {
    const code = await ethers.provider.getCode(addr as string);
    if (code === "0x") throw new Error(`${name} has no code on-chain`);
    console.log(`${name} code bytes:`, (code.length - 2) / 2);
  }

  // ── Wire the registration pointer ───────────────────────────────────
  txs.setPresaleFactory = (
    await (await tokenFactory.setPresaleFactory(record.presaleFactory as string)).wait()
  )!.hash;
  if ((await tokenFactory.presaleFactory()) !== record.presaleFactory) {
    throw new Error("presaleFactory pointer not set on the token factory");
  }
  console.log("tokenFactory.presaleFactory wired:", txs.setPresaleFactory);

  // ── Smoke: presale probe token → clone → registration ───────────────
  const SUPPLY = 1_000_000_000n * 10n ** 18n;
  const VIRTUAL = ethers.parseEther("1.073");
  const allocation = 200_000_000n * 10n ** 18n; // 20%
  const startPrice = (VIRTUAL * 10n ** 18n) / (SUPPLY - allocation);
  const priceWeiPerToken = startPrice * 2n;
  const hardCapWei = (allocation * priceWeiPerToken) / 10n ** 18n;
  const now = BigInt(Math.floor(Date.now() / 1000));
  const params = {
    token: ethers.ZeroAddress,
    creator: deployer.address,
    allocation,
    priceWeiPerToken,
    softCapWei: ethers.parseEther("0.25"),
    minContributionWei: ethers.parseEther("0.01"),
    maxContributionWei: hardCapWei,
    whitelistRoot: ethers.ZeroHash,
    startTime: now + 7200n,
    endTime: now + 7200n + 259200n,
  };
  // The config hash, byte-for-byte as PBPresale._computeConfigHash.
  const configHash = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["address", "uint256", "uint256", "uint256", "uint256", "uint256", "bytes32", "uint64", "uint64", "uint256"],
      [
        params.creator,
        params.allocation,
        params.priceWeiPerToken,
        params.softCapWei,
        params.minContributionWei,
        params.maxContributionWei,
        params.whitelistRoot,
        params.startTime,
        params.endTime,
        300n, // presaleFeeBps snapshot (factory default)
      ],
    ),
  );

  const createTx = await tokenFactory.createTokenWithPresale(
    "PS0 Probe",
    "PS0P",
    "LaunchPad PS0 Sepolia presale smoke token",
    "",
    "",
    "",
    "",
    allocation,
    configHash,
  );
  const createReceipt = await createTx.wait();
  txs.createTokenWithPresale = createReceipt!.hash;
  const created = createReceipt!.logs
    .map((log) => {
      try {
        return tokenFactory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "TokenCreated");
  const tokenAddress = created.args.tokenAddress as string;
  record.probeToken = tokenAddress;
  console.log("Probe token:", tokenAddress, txs.createTokenWithPresale);

  params.token = tokenAddress;
  const deployTx = await presaleFactory.deployPresale(params, 300n);
  const deployReceipt = await deployTx.wait();
  txs.deployPresale = deployReceipt!.hash;
  record.cloneDeployGas = deployReceipt!.gasUsed.toString();
  const cloneAddress = await presaleFactory.presaleOf(tokenAddress);
  record.presaleClone = cloneAddress;
  console.log("Presale clone:", cloneAddress, txs.deployPresale, "gas:", deployReceipt!.gasUsed);

  // Verify the registered end state on-chain.
  const clone = await ethers.getContractAt("PBPresale", cloneAddress);
  const info = await tokenFactory.tokens(tokenAddress);
  const checks: Record<string, unknown> = {
    factoryCloneMatches: info.presaleClone === cloneAddress,
    presaleFactoryLocked: await tokenFactory.presaleFactoryLocked(),
    presaleReserved: info.presaleReserved.toString(),
    tokenReserve: info.tokenReserve.toString(),
    cloneFeeBps: (await clone.feeBps()).toString(),
    cloneConfigHashMatches: (await clone.configHash()) === configHash,
    cloneHardCapWei: (await clone.hardCapWei()).toString(),
  };
  record.finalState = checks;
  console.log("Final presale state:", checks);
  if (
    !checks.factoryCloneMatches ||
    !checks.presaleFactoryLocked ||
    !checks.cloneConfigHashMatches ||
    checks.cloneFeeBps !== "300"
  ) {
    throw new Error("Presale smoke state mismatch — see finalState");
  }

  const outDir = path.join(__dirname, "..", "deployments");
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(
    path.join(outDir, "base-sepolia-presale.json"),
    JSON.stringify(record, null, 2),
  );
  console.log("\nWrote deployments/base-sepolia-presale.json");
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
