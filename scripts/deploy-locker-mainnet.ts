import { ethers } from "hardhat";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 8453) throw new Error("mainnet only");
  console.log("Deploying PBLiquidityLocker with account:", deployer.address);
  console.log("Account balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH");
  const Locker = await ethers.getContractFactory("PBLiquidityLocker");
  const locker = await Locker.deploy();
  await locker.waitForDeployment();
  const address = await locker.getAddress();
  console.log("LOCKER_DEPLOYED", address);
  console.log("LOCKER_TX", locker.deploymentTransaction()?.hash ?? "");
}

main().catch((err) => { console.error(err); process.exit(1); });
