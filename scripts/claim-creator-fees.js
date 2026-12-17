// Claim $PBLP creator fees from the LaunchPad factory to the cold wallet.
// Rowdy delegated this claim to Digi (2026-11-16). The factory pays ONLY
// the token's creator address; the signer must derive to the cold wallet.
// Usage: DEPLOYER_MNEMONIC (sealed, env only) + CLAIM_CONFIRM=1 node claim-creator-fees.js
const { ethers } = require("ethers");

const FACTORY = "0x57cd2b67e266945a028f013a60dcaf7e66a67a7d";
const PBLP = "0xfaecc885ab4a4604ac0d751bc911276d58276b44";
const COLD = "0x82a7b4a83bc92360a9183c3b8ca770f6d9ed06ad";
const RPC = "https://base-rpc.publicnode.com";
const ABI = [
  "function creatorFeesOwed(address) view returns (uint256)",
  "function claimCreatorFees(address tokenAddress)",
];

async function main() {
  if (process.env.CLAIM_CONFIRM !== "1") throw new Error("Not armed: CLAIM_CONFIRM=1 required.");
  const provider = new ethers.JsonRpcProvider(RPC, 8453);
  const wallet = ethers.Wallet.fromPhrase(process.env.DEPLOYER_MNEMONIC).connect(provider);
  if (wallet.address.toLowerCase() !== COLD.toLowerCase()) {
    throw new Error(`Derived signer ${wallet.address} != cold wallet. Refusing.`);
  }
  const factory = new ethers.Contract(FACTORY, ABI, wallet);
  const owedBefore = await factory.creatorFeesOwed(PBLP);
  console.log("owed before:", ethers.formatEther(owedBefore), "ETH");
  if (owedBefore === 0n) { console.log("Nothing to claim."); return; }
  const balBefore = await provider.getBalance(COLD);
  const tx = await factory.claimCreatorFees(PBLP);
  const receipt = await tx.wait();
  if (receipt.status !== 1) throw new Error(`Claim tx failed: ${tx.hash}`);
  const owedAfter = await factory.creatorFeesOwed(PBLP);
  const balAfter = await provider.getBalance(COLD);
  console.log("claim tx:", tx.hash, "gasUsed:", String(receipt.gasUsed));
  console.log("owed after:", ethers.formatEther(owedAfter), "ETH");
  console.log("cold wallet balance delta (claim minus gas):", ethers.formatEther(balAfter - balBefore), "ETH");
}

main().catch((e) => { console.error(e); process.exit(1); });
