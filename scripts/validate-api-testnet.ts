import { ethers } from "hardhat";

const API_URL = process.env.API_TEST_URL ?? "http://127.0.0.1:8080";
const TOKEN_ADDRESS = process.env.TESTNET_TOKEN_ADDRESS;
const CREATION_TX_HASH = process.env.TESTNET_CREATION_TX_HASH;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function jsonFetch(path: string, init?: RequestInit) {
  const response = await fetch(`${API_URL}${path}`, init);
  const text = await response.text();
  let body: any;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { response, body };
}

async function main() {
  assert(TOKEN_ADDRESS && ethers.isAddress(TOKEN_ADDRESS), "TESTNET_TOKEN_ADDRESS is required.");
  assert(
    CREATION_TX_HASH && /^0x[a-fA-F0-9]{64}$/.test(CREATION_TX_HASH),
    "TESTNET_CREATION_TX_HASH is required.",
  );

  const [signer] = await ethers.getSigners();
  const wallet = (await signer.getAddress()).toLowerCase();
  const challenge = await jsonFetch("/api/auth/challenge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet }),
  });
  assert(challenge.response.ok, `Challenge failed: ${JSON.stringify(challenge.body)}`);

  const signature = await signer.signMessage(challenge.body.message);
  const verified = await jsonFetch("/api/auth/verify", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ wallet, signature }),
  });
  assert(verified.response.ok, `Wallet authorization failed: ${JSON.stringify(verified.body)}`);

  const coinName = "Live Sepolia Probe";
  const created = await jsonFetch("/api/coins", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${verified.body.token}`,
      "x-poorboy-wallet": wallet,
    },
    body: JSON.stringify({
      name: coinName,
      ticker: "LSP",
      description: "Disposable Base Sepolia API persistence validation token",
      creatorWallet: wallet,
      chainId: 84532,
      contractAddress: TOKEN_ADDRESS,
      creationTxHash: CREATION_TX_HASH,
    }),
  });
  assert(created.response.status === 201, `Coin persistence failed: ${JSON.stringify(created.body)}`);
  assert(created.body.creatorWallet === wallet, "Persisted creator wallet is incorrect.");
  assert(
    created.body.contractAddress === TOKEN_ADDRESS.toLowerCase(),
    "Persisted contract address was not normalized or is incorrect.",
  );
  assert(created.body.chainId === 84532, "Persisted chain ID is incorrect.");
  assert(created.body.creationTxHash === CREATION_TX_HASH, "Persisted creation transaction hash is incorrect.");

  const reread = await jsonFetch(`/api/coins/${created.body.id}`);
  assert(reread.response.ok, `Persisted coin could not be read back: ${JSON.stringify(reread.body)}`);
  assert(
    reread.body.contractAddress === TOKEN_ADDRESS.toLowerCase()
      && reread.body.chainId === 84532
      && reread.body.creationTxHash === CREATION_TX_HASH,
    "Read-back coin record does not match on-chain identity.",
  );

  console.log("API_TESTNET_PERSISTENCE_PASSED");
  console.log(`coinId=${created.body.id}`);
  console.log(`contractAddress=${created.body.contractAddress}`);
  console.log(`creationTxHash=${created.body.creationTxHash}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});