// Multi-chain USDC LaunchPad — phase-1 subproject config.
// Self-contained: sources/tests live in this folder; node_modules resolve
// upward into ../node_modules (the parent LaunchPad tree's install).
// Accounts are loaded from the parent tree's env files IN-PROCESS ONLY
// (../.env holds DEPLOYER_PRIVATE_KEY; ../.env.launch holds
// DEPLOYER_MNEMONIC whose account 0 is the house testnet buyer/creator).
// Nothing secret is ever printed by this config.
import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";

function envVal(file: string, key: string): string {
  try {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(new RegExp("^" + key + "=(.*)$"));
      if (m) return m[1].trim();
    }
  } catch (_) {}
  return "";
}

const parent = path.join(__dirname, "..");
const pk = envVal(path.join(parent, ".env"), "DEPLOYER_PRIVATE_KEY");
const mnemonic = envVal(path.join(parent, ".env.launch"), "DEPLOYER_MNEMONIC");
const mnemonicKey = mnemonic ? ethers.Wallet.fromPhrase(mnemonic).privateKey : "";
const testnetAccounts = [pk, mnemonicKey].filter(Boolean);

const config: HardhatUserConfig = {
  solidity: {
    version: "0.8.24",
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
  },
  paths: {
    sources: "./src",
    tests: "./test",
    artifacts: "./artifacts",
    cache: "./cache",
  },
  networks: {
    hardhat: { chainId: 31337 },
    "base-sepolia": {
      url: process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org",
      accounts: testnetAccounts,
      chainId: 84532,
    },
    "arbitrum-sepolia": {
      url: process.env.ARB_SEPOLIA_RPC_URL ?? "https://sepolia-rollup.arbitrum.io/rpc",
      accounts: testnetAccounts,
      chainId: 421614,
    },
  },
};

export default config;
