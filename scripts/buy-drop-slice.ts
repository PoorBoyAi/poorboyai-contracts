import { ethers } from "hardhat";

const FACTORY = "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D";
const TOKEN = "0xFAECc885aB4A4604AC0d751bC911276D58276b44";
const TARGET = 300_000n * 10n ** 18n;

async function main() {
  const [buyer] = await ethers.getSigners();
  const factory = await ethers.getContractAt("PBTokenFactory", FACTORY, buyer);
  const balBefore = await ethers.provider.getBalance(buyer.address);
  console.log("buyer:", buyer.address, "ETH:", ethers.formatEther(balBefore));
  // Binary search the ETH in for >= TARGET tokens out (quote is monotone).
  let lo = 1n, hi = ethers.parseEther("0.2");
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    const [out] = await factory.getBuyQuote(TOKEN, mid);
    if (out >= TARGET) hi = mid; else lo = mid + 1n;
  }
  const ethIn = lo;
  const [quoted] = await factory.getBuyQuote(TOKEN, ethIn);
  console.log("ethIn:", ethers.formatEther(ethIn), "quotedOut:", ethers.formatEther(quoted));
  if (quoted < TARGET) throw new Error("quote below target — abort");
  if (ethIn + ethers.parseEther("0.001") > balBefore) throw new Error("insufficient ETH headroom — abort");
  const tx = await factory.buy(TOKEN, TARGET, { value: ethIn });
  console.log("BUY_TX_SENT", tx.hash);
  const receipt = await tx.wait();
  console.log("BUY_TX_CONFIRMED block", receipt?.blockNumber);
  const token = await ethers.getContractAt("PBToken", TOKEN, buyer);
  const bal = await token.balanceOf(buyer.address);
  console.log("PBLP_BALANCE_AFTER:", ethers.formatEther(bal));
  const balAfter = await ethers.provider.getBalance(buyer.address);
  console.log("ETH_AFTER:", ethers.formatEther(balAfter));
}

main().catch((err) => { console.error(err); process.exit(1); });
