import { ethers } from "hardhat";

const FACTORY = "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D";
const GRADUATOR = "0xFE0312da11379e8e310a46303013a7E493845e64";
const RECIPIENT = "0x5f4c52E1502166674C421b3220C80F4fCd0979D7";
const LAUNCH_FEE_WEI = 553000000000000n; // ≈ $1 at ETH $1,806.79 (2026-11-15)

async function main() {
  const [owner] = await ethers.getSigners();
  const factory = await ethers.getContractAt("PBTokenFactory", FACTORY, owner);
  console.log("owner signer:", owner.address);
  console.log("factory owner:", await factory.owner());
  const tx1 = await factory.setLaunchFeeWei(LAUNCH_FEE_WEI);
  await tx1.wait();
  console.log("SET_LAUNCH_FEE_TX", tx1.hash);
  const tx2 = await factory.setGraduator(GRADUATOR);
  await tx2.wait();
  console.log("SET_GRADUATOR_TX", tx2.hash);
  const tx3 = await factory.setGraduationRecipient(RECIPIENT);
  await tx3.wait();
  console.log("SET_RECIPIENT_TX", tx3.hash);
  console.log("READBACK launchFeeWei:", (await factory.launchFeeWei()).toString());
  console.log("READBACK graduator:", await factory.graduator());
  console.log("READBACK graduationRecipient:", await factory.graduationRecipient());
}

main().catch((err) => { console.error(err); process.exit(1); });
