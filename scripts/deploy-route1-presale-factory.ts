import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * ROUTE 1 — deploy a NEW PBPresaleFactory bound to the VARIANT token factory.
 * Sepolia (84532) ONLY. Reuses the existing audited implementation
 * 0xc27472429295Da59011D7DE5C6bEB57FB120d53d — no new implementation code.
 * Does NOT touch the variant pointer (step 2 does that) and never touches
 * the production factory. Fail-closed on every pre/post condition.
 */
const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PRODUCTION_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const PS0_PRESALE_FACTORY = "0x5f39dAC240359F84DDe79839eC3c55F1d6F7e4f2";
const IMPL = "0xc27472429295Da59011D7DE5C6bEB57FB120d53d";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const ZERO = "0x0000000000000000000000000000000000000000";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Route 1 deploy is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer ${EXPECTED_DEPLOYER}. Refusing.`);
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address, "balance:", ethers.formatEther(balance), "ETH");
  if (balance < ethers.parseEther("0.005")) {
    throw new Error("Deployer balance too low for the factory deploy — STOP, report, no top-up without Rowdy's word.");
  }

  // Pre-state assertions (live).
  const variant = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT_FACTORY);
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION_FACTORY);
  const ps0 = await ethers.getContractAt("PBPresaleFactory", PS0_PRESALE_FACTORY);
  const preProd = await prod.presaleFactory();
  const preVariantPointer = await variant.presaleFactory();
  const preVariantLocked = await variant.presaleFactoryLocked();
  if (preProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error(`Production pointer NOT zero: ${preProd} — ABORT`);
  if (preVariantPointer.toLowerCase() !== PS0_PRESALE_FACTORY.toLowerCase()) throw new Error(`Variant pointer is not the PS0 factory: ${preVariantPointer} — ABORT`);
  if (preVariantLocked) throw new Error("Variant presale pointer already locked — ABORT");
  // The implementation + variant must both have code, and the impl must be the audited one.
  const implCode = await ethers.provider.getCode(IMPL);
  if (implCode === "0x") throw new Error("Implementation has no code on-chain — ABORT");
  const ps0Impl = await ps0.presaleImplementation();
  if (ps0Impl.toLowerCase() !== IMPL.toLowerCase()) throw new Error(`PS0 impl mismatch: ${ps0Impl} — ABORT`);
  const variantCode = await ethers.provider.getCode(VARIANT_FACTORY);
  if (variantCode === "0x") throw new Error("Variant factory has no code on-chain — ABORT");
  console.log("Pre-state OK: production=0x0, variant->PS0 unlocked, impl code present");

  // Deploy the new factory bound to the variant.
  const factory = await ethers.deployContract("PBPresaleFactory", [IMPL, VARIANT_FACTORY]);
  await factory.waitForDeployment();
  const factoryAddress = await factory.getAddress();
  const deployTx = factory.deploymentTransaction()!.hash;
  console.log("New PBPresaleFactory:", factoryAddress, deployTx);

  // Post-state verification (live reads).
  const code = await ethers.provider.getCode(factoryAddress);
  if (code === "0x") throw new Error("New factory has no code on-chain");
  const tokenFactory = await factory.tokenFactory();
  const presaleImplementation = await factory.presaleImplementation();
  const owner = await factory.owner();
  const feeBps = await factory.presaleFeeBps();
  const totalPresales = await factory.totalPresales();
  const postProd = await prod.presaleFactory();
  const postVariantPointer = await variant.presaleFactory();
  console.log("Post-state: tokenFactory =", tokenFactory);
  console.log("Post-state: presaleImplementation =", presaleImplementation);
  console.log("Post-state: owner =", owner, "feeBps =", feeBps.toString(), "totalPresales =", totalPresales.toString());
  console.log("Post-state: production presaleFactory =", postProd, "| variant presaleFactory =", postVariantPointer);
  if (tokenFactory.toLowerCase() !== VARIANT_FACTORY.toLowerCase()) throw new Error("New factory tokenFactory MISMATCH — not bound to the variant");
  if (presaleImplementation.toLowerCase() !== IMPL.toLowerCase()) throw new Error("New factory impl MISMATCH");
  if (owner.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error("New factory owner is not the deployer");
  if (feeBps !== 300n) throw new Error(`New factory feeBps ${feeBps} != 300`);
  if (totalPresales !== 0n) throw new Error(`New factory totalPresales ${totalPresales} != 0`);
  if (postProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error("Production pointer CHANGED — critical");
  if (postVariantPointer.toLowerCase() !== PS0_PRESALE_FACTORY.toLowerCase()) throw new Error("Variant pointer CHANGED before the re-point step — unexpected");

  const record = {
    chainId: 84532,
    route: 1,
    deployer: deployer.address,
    presaleImplementation: IMPL,
    variantFactory: VARIANT_FACTORY,
    productionFactory: PRODUCTION_FACTORY,
    ps0PresaleFactory: PS0_PRESALE_FACTORY,
    presaleFactory: factoryAddress,
    txs: { presaleFactoryDeploy: deployTx },
    finalState: {
      tokenFactory,
      presaleImplementation,
      owner,
      feeBps: feeBps.toString(),
      totalPresales: totalPresales.toString(),
      productionPresaleFactory: postProd,
      variantPresaleFactory: postVariantPointer,
    },
    deployerBalanceAfterEth: ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
  };
  const outPath = path.join(__dirname, "..", "deployments", "base-sepolia-presale-variant-factory.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log("ROUTE1 FACTORY DEPLOY DONE — wrote", outPath);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
