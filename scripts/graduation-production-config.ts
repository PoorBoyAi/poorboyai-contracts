/**
 * Configuration and pure validation helpers for the production graduation
 * runner. This module contains no provider, signer, or transaction logic.
 *
 * The factory does not store a lock duration per coin. A coin's lock value is
 * therefore an explicit operator configuration in the registry loaded by the
 * runner; the live locker's MIN_LOCK_DURATION is independently enforced by
 * the runner before it calls the existing graduation library.
 */
import { ethers } from "ethers";
import * as fs from "fs";

export const COLD_OWNER = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
export const MAINNET_GRADUATOR = "0xFE0312da11379e8e310a46303013a7E493845e64";
export const MAINNET_RECIPIENT = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";
export const SEPOLIA_REHEARSAL_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";

export interface GraduationProfile {
  name: string;
  chainId: number;
  factoryAddress: string;
  lockerAddress: string;
  v3FactoryAddress: string;
  positionManagerAddress: string;
  wethAddress: string;
  expectedOwner: string;
  expectedGraduator: string;
  expectedRecipient: string;
}

export const BASE_MAINNET_PROFILE: GraduationProfile = {
  name: "base-mainnet",
  chainId: 8453,
  factoryAddress: "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D",
  lockerAddress: "0xB49780a46339DeD5af83927b575Bd62135838b61",
  v3FactoryAddress: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
  positionManagerAddress: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
  wethAddress: "0x4200000000000000000000000000000000000006",
  expectedOwner: COLD_OWNER,
  expectedGraduator: MAINNET_GRADUATOR,
  expectedRecipient: MAINNET_RECIPIENT,
};

// H-01 patched factory (deployed 2026-12-06, PB-REV-2026-001 addendum).
// Coins created on the patched factory graduate under this profile —
// same locker, V3 stack and role expectations as the legacy profile.
// The production runner still defaults to BASE_MAINNET_PROFILE (the
// armed driver settles $PBLP, a legacy-factory coin); selecting this
// profile is an explicit arming-day step when the first patched-factory
// coin nears the threshold.
export const BASE_MAINNET_PROFILE_H01: GraduationProfile = {
  name: "base-mainnet-h01",
  chainId: 8453,
  factoryAddress: "0x953a8f76a2f190caaA9A35EC0655d9278136c834",
  lockerAddress: "0xB49780a46339DeD5af83927b575Bd62135838b61",
  v3FactoryAddress: "0x33128a8fC17869897dcE68Ed026d694621f6FDfD",
  positionManagerAddress: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
  wethAddress: "0x4200000000000000000000000000000000000006",
  expectedOwner: COLD_OWNER,
  expectedGraduator: MAINNET_GRADUATOR,
  expectedRecipient: MAINNET_RECIPIENT,
};

export const BASE_SEPOLIA_REHEARSAL_PROFILE: GraduationProfile = {
  name: "base-sepolia-rehearsal",
  chainId: 84532,
  factoryAddress: "0x871F2ebcf40762f60685a6B95e24c04377c5A93D",
  lockerAddress: "0x93671ACcDe20934725d007e9179D13b6652d93CD",
  v3FactoryAddress: "0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24",
  positionManagerAddress: "0x27F971cb582BF9E50F397e4d29a5C7A34f11faA2",
  wethAddress: "0x4200000000000000000000000000000000000006",
  expectedOwner: SEPOLIA_REHEARSAL_DEPLOYER,
  expectedGraduator: SEPOLIA_REHEARSAL_DEPLOYER,
  expectedRecipient: SEPOLIA_REHEARSAL_DEPLOYER,
};

export interface CoinGraduationConfig {
  chainId: number;
  token: string;
  lockDays: number;
  feeTier: number;
  creatorSliceBps: number;
  enabled: boolean;
}

interface CoinRegistryFile {
  version?: number;
  coins?: CoinGraduationConfig[];
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

export function requireAddress(value: string, label: string): string {
  if (!ethers.isAddress(value)) throw new Error(`${label} is not a valid address: ${value}`);
  return ethers.getAddress(value);
}

export function loadCoinRegistry(registryPath: string): CoinGraduationConfig[] {
  const parsed = JSON.parse(fs.readFileSync(registryPath, "utf8")) as CoinRegistryFile;
  if (!Array.isArray(parsed.coins)) throw new Error(`Coin registry ${registryPath} has no coins array`);
  return parsed.coins.map((coin) => ({
    chainId: Number(coin.chainId),
    token: requireAddress(String(coin.token), "registry token"),
    lockDays: Number(coin.lockDays),
    feeTier: Number(coin.feeTier),
    creatorSliceBps: Number(coin.creatorSliceBps),
    enabled: coin.enabled === true,
  }));
}

export function findCoinConfig(
  coins: CoinGraduationConfig[],
  chainId: number,
  tokenAddress: string,
): CoinGraduationConfig {
  const found = coins.find((coin) => coin.chainId === chainId && sameAddress(coin.token, tokenAddress));
  if (!found) {
    throw new Error(
      `No graduation configuration for chain ${chainId} token ${tokenAddress}; refusing to invent lock or fee settings`,
    );
  }
  validateCoinConfig(found, 0);
  return found;
}

export function validateCoinConfig(coin: CoinGraduationConfig, lockerFloorSeconds: number): void {
  if (!Number.isInteger(coin.lockDays) || coin.lockDays <= 0) {
    throw new Error(`Configured lockDays must be a positive integer; got ${coin.lockDays}`);
  }
  const floorDays = Math.ceil(lockerFloorSeconds / 86_400);
  if (lockerFloorSeconds > 0 && coin.lockDays < floorDays) {
    throw new Error(`Configured lockDays ${coin.lockDays} is below the locker floor ${floorDays} days`);
  }
  if (!Number.isInteger(coin.feeTier) || coin.feeTier <= 0) {
    throw new Error(`Configured feeTier must be a positive integer; got ${coin.feeTier}`);
  }
  if (!Number.isInteger(coin.creatorSliceBps) || coin.creatorSliceBps < 0 || coin.creatorSliceBps > 1000) {
    throw new Error(`Configured creatorSliceBps must be an integer in [0, 1000]; got ${coin.creatorSliceBps}`);
  }
}

export function deriveAddressFromMnemonic(mnemonic: string): string {
  // Wallet.fromPhrase uses the standard Ethereum account path
  // m/44'/60'/0'/0/0, matching the cold-wallet deploy-day rule.
  return ethers.Wallet.fromPhrase(mnemonic).address;
}

export function assertDerivedColdOwner(mnemonic: string): string {
  const derived = deriveAddressFromMnemonic(mnemonic);
  if (!sameAddress(derived, COLD_OWNER)) {
    throw new Error(`LP_COLD_OWNER_MNEMONIC derives ${derived}, not the cold owner ${COLD_OWNER}; refusing before broadcast`);
  }
  return derived;
}
