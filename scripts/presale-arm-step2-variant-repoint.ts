import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * ROUTE 1 — STEP 2: re-point the VARIANT factory's presaleFactory at the
 * NEW variant-bound factory (0x18AC…). Sepolia (84532) ONLY. Never the
 * production factory. Adapted from presale-arm-step1-variant.ts; the
 * difference: the variant pointer is currently the PS0 factory (not zero),
 * and the target is the new factory, which must prove it is bound to the
 * variant before the pointer moves. Fail-closed on every pre/post condition.
 */
const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PRODUCTION_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const OLD_PRESALE_FACTORY = "0x5f39dAC240359F84DDe79839eC3c55F1d6F7e4f2";
const NEW_PRESALE_FACTORY = "0x18ACaEac91f54EFe398759f5f30165c4FD3F349a";
const IMPL = "0xc27472429295Da59011D7DE5C6bEB57FB120d53d";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const ZERO = "0x0000000000000000000000000000000000000000";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Step 2 is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer ${EXPECTED_DEPLOYER}. Refusing.`);
  }
  const variant = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT_FACTORY);
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION_FACTORY);
  const next = await ethers.getContractAt("PBPresaleFactory", NEW_PRESALE_FACTORY);
  const old = await ethers.getContractAt("PBPresaleFactory", OLD_PRESALE_FACTORY);

  // Pre-state assertions (live).
  const preVariant = await variant.presaleFactory();
  const preVariantLocked = await variant.presaleFactoryLocked();
  const preProd = await prod.presaleFactory();
  const preOwner = await variant.owner();
  if (preVariant.toLowerCase() !== OLD_PRESALE_FACTORY.toLowerCase()) throw new Error(`Variant pointer is not the PS0 factory: ${preVariant} — ABORT`);
  if (preVariantLocked) throw new Error("Variant presale pointer already locked — ABORT");
  if (preProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error(`Production pointer NOT zero: ${preProd} — ABORT`);
  if (preOwner.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error(`Variant owner ${preOwner} is not deployer`);
  // The target must prove it is the variant-bound factory: tokenFactory == variant, impl matches, fee 300, zero presales yet.
  const nextTokenFactory = await next.tokenFactory();
  const nextImpl = await next.presaleImplementation();
  const nextFee = await next.presaleFeeBps();
  const nextTotal = await next.totalPresales();
  const nextOwner = await next.owner();
  const oldTotal = await old.totalPresales();
  console.log("Pre-state OK: variant->PS0 unlocked, production=0x0, owner=deployer");
  console.log(`New factory: tokenFactory=${nextTokenFactory} impl=${nextImpl} feeBps=${nextFee} totalPresales=${nextTotal} owner=${nextOwner}`);
  console.log(`Old (PS0) factory totalPresales=${oldTotal}`);
  if (nextTokenFactory.toLowerCase() !== VARIANT_FACTORY.toLowerCase()) throw new Error(`New factory tokenFactory is NOT the variant: ${nextTokenFactory} — ABORT`);
  if (nextImpl.toLowerCase() !== IMPL.toLowerCase()) throw new Error(`New factory impl mismatch: ${nextImpl} — ABORT`);
  if (nextFee !== 300n) throw new Error(`New factory feeBps ${nextFee} != 300 — ABORT`);
  if (nextTotal !== 0n) throw new Error(`New factory totalPresales ${nextTotal} != 0 — ABORT`);
  if (nextOwner.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error(`New factory owner ${nextOwner} is not deployer — ABORT`);
  if (oldTotal !== 2n) throw new Error(`PS0 totalPresales ${oldTotal} != 2 — ABORT`);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer balance ETH:", ethers.formatEther(balance));

  const tx = await variant.setPresaleFactory(NEW_PRESALE_FACTORY);
  console.log("setPresaleFactory tx sent:", tx.hash);
  const receipt = await tx.wait();
  console.log("setPresaleFactory receipt: block", receipt!.blockNumber, "status", receipt!.status);
  if (receipt!.status !== 1) throw new Error("setPresaleFactory tx FAILED on-chain");

  // Post-state verification (live reads).
  const postVariant = await variant.presaleFactory();
  const postProd = await prod.presaleFactory();
  const postLocked = await variant.presaleFactoryLocked();
  console.log("Post-state: variant presaleFactory =", postVariant);
  console.log("Post-state: production presaleFactory =", postProd);
  console.log("Post-state: variant presaleFactoryLocked =", postLocked);
  if (postVariant.toLowerCase() !== NEW_PRESALE_FACTORY.toLowerCase()) throw new Error("Variant pointer read-back MISMATCH");
  if (postProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error("Production pointer CHANGED — critical");
  if (postLocked) throw new Error("Variant pointer locked already — unexpected before any presale registration");

  const record = {
    step: 2,
    route: 1,
    chainId: 84532,
    variantFactory: VARIANT_FACTORY,
    productionFactory: PRODUCTION_FACTORY,
    oldPresaleFactory: OLD_PRESALE_FACTORY,
    newPresaleFactory: NEW_PRESALE_FACTORY,
    deployer: deployer.address,
    txHash: tx.hash,
    blockNumber: receipt!.blockNumber,
    status: receipt!.status,
    gasUsed: receipt!.gasUsed.toString(),
    preState: { variantPresaleFactory: preVariant, variantLocked: preVariantLocked, productionPresaleFactory: preProd },
    postState: { variantPresaleFactory: postVariant, variantLocked: postLocked, productionPresaleFactory: postProd },
    newFactory: { tokenFactory: nextTokenFactory, implementation: nextImpl, feeBps: nextFee.toString(), totalPresales: nextTotal.toString(), owner: nextOwner },
    deployerBalanceAfterEth: ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
  };
  const outPath = path.join(__dirname, "..", "state", "presale-arm-step2.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log("STEP2 DONE — wrote", outPath);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
