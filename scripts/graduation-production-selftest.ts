/**
 * Pure self-test for the production graduation runner's configuration and
 * signer-derivation gates. No network and no transactions.
 *
 * The mnemonic below is the public Hardhat documentation test mnemonic; it
 * is used only to prove that the derivation helper uses the standard
 * m/44'/60'/0'/0/0 account. It is not a PoorBoyAI key.
 */
import * as path from "path";
import {
  BASE_MAINNET_PROFILE,
  BASE_SEPOLIA_REHEARSAL_PROFILE,
  assertDerivedColdOwner,
  deriveAddressFromMnemonic,
  findCoinConfig,
  loadCoinRegistry,
  validateCoinConfig,
} from "./graduation-production-config";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

function expectThrow(fn: () => void, label: string): void {
  try {
    fn();
  } catch {
    console.log(`[selftest] ${label}: refused as expected`);
    return;
  }
  throw new Error(`ASSERT FAILED: ${label} did not refuse`);
}

function main(): void {
  assert(BASE_MAINNET_PROFILE.chainId === 8453, "mainnet profile chain");
  assert(BASE_MAINNET_PROFILE.factoryAddress === "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D", "mainnet factory");
  assert(BASE_MAINNET_PROFILE.lockerAddress === "0xB49780a46339DeD5af83927b575Bd62135838b61", "mainnet locker");
  assert(BASE_SEPOLIA_REHEARSAL_PROFILE.chainId === 84532, "sepolia profile chain");
  assert(BASE_SEPOLIA_REHEARSAL_PROFILE.factoryAddress === "0x871F2ebcf40762f60685a6B95e24c04377c5A93D", "sepolia variant factory");

  const derived = deriveAddressFromMnemonic("test test test test test test test test test test test junk");
  assert(derived === "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266", `standard derivation changed: ${derived}`);
  expectThrow(
    () => assertDerivedColdOwner("test test test test test test test test test test test junk"),
    "non-cold mnemonic cold-owner gate",
  );

  const registryPath = path.join(process.cwd(), "graduation-runner-coins.json");
  const pblp = findCoinConfig(loadCoinRegistry(registryPath), 8453, "0xfaecc885ab4a4604ac0d751bc911276d58276b44");
  assert(pblp.lockDays === 365, "$PBLP configured lock is 365 days");
  assert(pblp.feeTier === 10000, "$PBLP fee tier");
  assert(pblp.creatorSliceBps === 1000, "$PBLP creator slice");
  assert(pblp.enabled === false, "$PBLP mainnet registry entry remains disabled/disarmed");

  validateCoinConfig(pblp, 180 * 86400);
  expectThrow(
    () => validateCoinConfig({ ...pblp, lockDays: 179 }, 180 * 86400),
    "179-day lock below locker floor",
  );
  expectThrow(
    () => validateCoinConfig({ ...pblp, creatorSliceBps: 1001 }, 180 * 86400),
    "creator slice above hard cap",
  );

  console.log("GRADUATION_PRODUCTION_SELFTEST_PASSED");
}

main();
