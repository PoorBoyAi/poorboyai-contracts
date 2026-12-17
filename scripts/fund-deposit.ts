import { ethers } from "hardhat";

const TOKEN = "0xFAECc885aB4A4604AC0d751bC911276D58276b44";
const DEPOSIT = "0x63abefb0f8b4b86cb0edbb0b4c15adc7e104c6ea";
const AMOUNT = 29_800_000n * 10n ** 18n;
const GAS_ETH = ethers.parseEther("0.0015");

async function main() {
  const [sender] = await ethers.getSigners();
  const token = await ethers.getContractAt("PBToken", TOKEN, sender);
  const t1 = await token.transfer(DEPOSIT, AMOUNT);
  console.log("TOKEN_TX", t1.hash);
  await t1.wait();
  const t2 = await sender.sendTransaction({ to: DEPOSIT, value: GAS_ETH });
  console.log("ETH_TX", t2.hash);
  await t2.wait();
  console.log("DEPOSIT_PBLP:", ethers.formatEther(await token.balanceOf(DEPOSIT)));
  console.log("DEPOSIT_ETH:", ethers.formatEther(await ethers.provider.getBalance(DEPOSIT)));
  console.log("COLD_PBLP_LEFT:", ethers.formatEther(await token.balanceOf(sender.address)));
  console.log("COLD_ETH_LEFT:", ethers.formatEther(await ethers.provider.getBalance(sender.address)));
}

main().catch((err) => { console.error(err); process.exit(1); });
