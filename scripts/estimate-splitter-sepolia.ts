import { ethers } from "hardhat";

// Read-only cost estimate for the Sepolia splitter proof: deploy
// gas + gas price, no deployment, no spend. Decides whether the
// deployer's balance covers the proof with margin.
async function main() {
  const [deployer] = await ethers.getSigners();
  const factory = await ethers.getContractFactory("PBTokenFactory");
  const deployTx = await factory.getDeployTransaction();
  const gas = await ethers.provider.estimateGas(deployTx);
  const fee = await ethers.provider.getFeeData();
  const price = fee.maxFeePerGas ?? fee.gasPrice ?? 0n;
  const deployCost = gas * price;
  // Rough ops budget: create + buy + sell + 2 funds + 3 claims,
  // ~1.5M gas total at the same price.
  const opsCost = 1_500_000n * price;
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("deploy gas:", gas.toString());
  console.log("gas price wei:", price.toString());
  console.log("deploy cost ETH:", ethers.formatEther(deployCost));
  console.log("ops budget ETH:", ethers.formatEther(opsCost));
  console.log("total ETH:", ethers.formatEther(deployCost + opsCost));
  console.log("balance ETH:", ethers.formatEther(balance));
  console.log("fits with 2x margin:", balance >= (deployCost + opsCost) * 2n);
}

main().catch((err) => {
  console.error("ESTIMATE FAIL", err);
  process.exit(1);
});
