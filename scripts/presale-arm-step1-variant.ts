import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

/**
 * Presale Sepolia arming — STEP 1 (W5 audit §7.1).
 * Owner tx: setPresaleFactory(PS0 presale factory) on the VARIANT factory ONLY.
 * Sepolia (84532) only. Never the production factory. Fail-closed on every
 * pre/post condition; no key value is ever printed or stored.
 */
const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PRODUCTION_FACTORY = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const PS0_PRESALE_FACTORY = "0x5f39dAC240359F84DDe79839eC3c55F1d6F7e4f2";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const ZERO = "0x0000000000000000000000000000000000000000";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Step 1 is Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer ${EXPECTED_DEPLOYER}. Refusing.`);
  }
  const variant = await ethers.getContractAt("PBTokenFactory", VARIANT_FACTORY);
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION_FACTORY);
  const ps0 = await ethers.getContractAt("PBPresaleFactory", PS0_PRESALE_FACTORY);

  // Pre-state assertions (live).
  const preVariant = await variant.presaleFactory();
  const preVariantLocked = await variant.presaleFactoryLocked();
  const preProd = await prod.presaleFactory();
  const preOwner = await variant.owner();
  if (preVariant.toLowerCase() !== ZERO.toLowerCase()) throw new Error(`Variant pointer already set: ${preVariant}`);
  if (preVariantLocked) throw new Error("Variant presale pointer already locked");
  if (preProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error(`Production pointer NOT zero: ${preProd} — ABORT`);
  if (preOwner.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) throw new Error(`Variant owner ${preOwner} is not deployer`);
  // The target must be the real PS0 presale factory: fee 300 bps, impl matches deployment record.
  const feeBps = await ps0.presaleFeeBps();
  const impl = await ps0.presaleImplementation();
  const total = await ps0.totalPresales();
  console.log("Pre-state OK: variant=0x0 unlocked, production=0x0, owner=deployer");
  console.log(`PS0 presale factory: feeBps=${feeBps} impl=${impl} totalPresales=${total}`);
  if (feeBps !== 300n) throw new Error(`PS0 feeBps ${feeBps} != 300 — ABORT`);
  if (impl.toLowerCase() !== "0xc27472429295Da59011D7DE5C6bEB57FB120d53d".toLowerCase()) throw new Error(`PS0 impl mismatch: ${impl}`);
  if (total !== 2n) throw new Error(`PS0 totalPresales ${total} != 2 — ABORT`);

  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer balance ETH:", ethers.formatEther(balance));

  const tx = await variant.setPresaleFactory(PS0_PRESALE_FACTORY);
  console.log("setPresaleFactory tx sent:", tx.hash);
  const receipt = await tx.wait();
  console.log("setPresaleFactory receipt: block", receipt!.blockNumber, "status", receipt!.status);
  if (receipt!.status !== 1) throw new Error("setPresaleFactory tx FAILED on-chain");

  // Post-state verification (live reads).
  const postVariant = await variant.presaleFactory();
  const postProd = await prod.presaleFactory();
  console.log("Post-state: variant presaleFactory =", postVariant);
  console.log("Post-state: production presaleFactory =", postProd);
  if (postVariant.toLowerCase() !== PS0_PRESALE_FACTORY.toLowerCase()) throw new Error("Variant pointer read-back MISMATCH");
  if (postProd.toLowerCase() !== ZERO.toLowerCase()) throw new Error("Production pointer CHANGED — critical");

  const record = {
    step: 1,
    chainId: 84532,
    variantFactory: VARIANT_FACTORY,
    productionFactory: PRODUCTION_FACTORY,
    ps0PresaleFactory: PS0_PRESALE_FACTORY,
    deployer: deployer.address,
    txHash: tx.hash,
    blockNumber: receipt!.blockNumber,
    status: receipt!.status,
    gasUsed: receipt!.gasUsed.toString(),
    preState: { variantPresaleFactory: preVariant, variantLocked: preVariantLocked, productionPresaleFactory: preProd },
    postState: { variantPresaleFactory: postVariant, productionPresaleFactory: postProd },
    ps0: { feeBps: feeBps.toString(), implementation: impl, totalPresales: total.toString() },
  };
  const outPath = path.join(__dirname, "..", "state", "presale-arm-step1.json");
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(record, null, 2));
  console.log("STEP1 DONE — wrote", outPath);
  console.log(JSON.stringify(record, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
