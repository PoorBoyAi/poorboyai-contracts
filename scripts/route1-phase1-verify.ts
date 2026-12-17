import { ethers } from "hardhat";

// READ-ONLY: verify the Route 1 phase1 on-chain state after the wait() throw.
// Reads the new factory's presales, the clone, and the token registration.
const NEW_FACTORY = "0x18ACaEac91f54EFe398759f5f30165c4FD3F349a";
const VARIANT = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";

async function main() {
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  const factory = await ethers.getContractAt("PBPresaleFactory", NEW_FACTORY);
  const variant = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT);
  const total = await factory.totalPresales();
  console.log("new factory totalPresales:", total.toString());
  console.log("variant presaleFactoryLocked:", await variant.presaleFactoryLocked());
  console.log("variant presaleFactory:", await variant.presaleFactory());
  if (total > 0n) {
    const cloneAddr = await factory.allPresales(0);
    console.log("clone[0]:", cloneAddr);
    const clone = await ethers.getContractAt("PBPresale", cloneAddr);
    const token = await clone.token();
    console.log("clone token:", token);
    console.log("clone startTime:", (await clone.startTime()).toString(), "endTime:", (await clone.endTime()).toString());
    console.log("clone softCapWei:", (await clone.softCapWei()).toString(), "hardCapWei:", (await clone.hardCapWei()).toString(), "feeBps:", (await clone.feeBps()).toString());
    console.log("clone configHash:", await clone.configHash());
    const info = await variant.tokens(token);
    console.log("token presaleClone:", info.presaleClone, "presaleReserved:", info.presaleReserved.toString(), "tokenReserve:", info.tokenReserve.toString());
    console.log("variant presaleConfigHashOf(token):", await variant.presaleConfigHashOf(token));
    console.log("clone totalRaised:", (await clone.totalRaised()).toString(), "finalized:", await clone.finalized());
  }
  const [deployer] = await ethers.getSigners();
  console.log("deployer balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
