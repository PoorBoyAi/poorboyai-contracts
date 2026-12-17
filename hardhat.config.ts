import { HardhatUserConfig } from "hardhat/config";
import "@nomicfoundation/hardhat-toolbox";
import * as dotenv from "dotenv";

dotenv.config();

const DEPLOYER_PRIVATE_KEY = process.env.DEPLOYER_PRIVATE_KEY ?? "";
const DEPLOYER_MNEMONIC = process.env.DEPLOYER_MNEMONIC ?? "";
// Deployer accounts: private key first (existing shape, unchanged); a 12-word
// mnemonic only when no private key is set (cold-owner wallets whose app only
// shows the recovery phrase — W6, 2026-11-11). Hardhat derives the first
// account (m/44'/60'/0'/0/0) from the mnemonic.
const deployerAccounts = DEPLOYER_PRIVATE_KEY
  ? [DEPLOYER_PRIVATE_KEY]
  : DEPLOYER_MNEMONIC
    ? { mnemonic: DEPLOYER_MNEMONIC }
    : [];
const BASESCAN_API_KEY     = process.env.BASESCAN_API_KEY ?? "";
const HARDHAT_FORK_RPC_URL =
  process.env.BASE_FORK_RPC_URL ??
  process.env.BLOCKCHAIN_RPC_URL ??
  "https://mainnet.base.org";

const hardhatNetwork = {
  chainId: process.env.HARDHAT_FORK === "1" ? 8453 : 31337,
  ...(process.env.HARDHAT_FORK === "1"
    ? { forking: { url: HARDHAT_FORK_RPC_URL } }
    : {}),
};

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
  },
  networks: {
    hardhat: hardhatNetwork,
    // Base Sepolia testnet — free to test, no real money
    // URL overridable via BASE_SEPOLIA_RPC_URL (W0 finding: public RPC
    // reachability from any given egress is intermittent; sepolia.base.org
    // is the default and was live-verified — see BUILD_NOTES).
    "base-sepolia": {
      url: process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org",
      accounts: deployerAccounts,
      chainId: 84532,
    },
    // Base mainnet — real money, deploy when ready
    base: {
      url: "https://mainnet.base.org",
      accounts: deployerAccounts,
      chainId: 8453,
    },
  },
  etherscan: {
    apiKey: {
      "base-sepolia": BASESCAN_API_KEY,
      "base":         BASESCAN_API_KEY,
    },
    customChains: [
      {
        network: "base-sepolia",
        chainId: 84532,
        urls: {
          apiURL:     "https://api.etherscan.io/v2/api?chainid=84532",
          browserURL: "https://sepolia.basescan.org",
        },
      },
      {
        network: "base",
        chainId: 8453,
        urls: {
          apiURL:     "https://api.etherscan.io/v2/api?chainid=8453",
          browserURL: "https://basescan.org",
        },
      },
    ],
  },
};

export default config;
