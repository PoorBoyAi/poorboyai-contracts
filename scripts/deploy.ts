import { ethers } from "hardhat";

async function main() {
  if (!process.env.DEPLOYER_PRIVATE_KEY && !process.env.DEPLOYER_MNEMONIC) {
    throw new Error("DEPLOYER_PRIVATE_KEY or DEPLOYER_MNEMONIC is required. Add a dedicated key through the secure secrets manager.");
  }

  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  const expectedAddress = process.env.BASE_SEPOLIA_DEPLOYER_ADDRESS;
  if (
    Number(network.chainId) === 84532 &&
    expectedAddress &&
    deployer.address.toLowerCase() !== expectedAddress.toLowerCase()
  ) {
    throw new Error(
      `Configured Base Sepolia deployer address does not match the signer (${deployer.address}).`,
    );
  }

  console.log("Deploying PBTokenFactory with account:", deployer.address);
  console.log("Network chain ID:", network.chainId.toString());
  console.log("Account balance:", ethers.formatEther(await ethers.provider.getBalance(deployer.address)), "ETH");

  const Factory = await ethers.getContractFactory("PBTokenFactory");
  const factory = await Factory.deploy();
  await factory.waitForDeployment();

  const address = await factory.getAddress();
  let lockerAddress = "";
  if (process.env.LIQUIDITY_POSITION_MANAGER_ADDRESS) {
    const Locker = await ethers.getContractFactory("PBLiquidityLocker");
    const locker = await Locker.deploy();
    await locker.waitForDeployment();
    lockerAddress = await locker.getAddress();
  }

  console.log("\n✅ PBTokenFactory deployed to:", address);
  if (lockerAddress) {
    console.log("✅ PBLiquidityLocker deployed to:", lockerAddress);
    console.log("   Set LIQUIDITY_LOCKER_ADDRESS to this address for the API worker.");
  } else {
    console.log("ℹ️  PBLiquidityLocker was not deployed; set LIQUIDITY_POSITION_MANAGER_ADDRESS before deploying the locker.");
  }
  console.log("\nNext steps:");
  console.log("1. Copy the address above");
  console.log("2. Set VITE_BASE_SEPOLIA_MODE=true in the frontend environment");
  console.log("3. Set VITE_BASE_SEPOLIA_FACTORY_ADDRESS to the address above");
  console.log("4. Verify on Basescan:");
  console.log(`   npx hardhat verify --network base ${address}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
