import { ethers } from "hardhat";

// Route 1 preconditions — READ-ONLY live check on Base Sepolia (chain 84532).
// Verifies variant pointer/lock/owner, production pointer, PS0 factory identity,
// impl + fee, and deployer balance. No tx sent, no key value printed.
const VARIANT = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const PRODUCTION = "0xDcBde31F2D9284640657851B4C3E3A805360334f";
const PS0_FACTORY = "0x5f39dAC240359F84DDe79839eC3c55F1d6F7e4f2";
const EXPECTED_IMPL = "0xc27472429295Da59011D7DE5C6bEB57FB120d53d";
const EXPECTED_DEPLOYER = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) throw new Error(`Refusing chain ${network.chainId}`);
  if (deployer.address.toLowerCase() !== EXPECTED_DEPLOYER.toLowerCase()) {
    throw new Error(`Signer ${deployer.address} is not the expected deployer`);
  }
  const latest = await ethers.provider.getBlock("latest");
  const variant = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT);
  const prod = await ethers.getContractAt("PBTokenFactory", PRODUCTION);
  const ps0 = await ethers.getContractAt("PBPresaleFactory", PS0_FACTORY);
  const out: Record<string, unknown> = {
    chainId: Number(network.chainId),
    blockNumber: latest!.number,
    blockTimestamp: latest!.timestamp,
    deployer: deployer.address,
    deployerBalanceEth: ethers.formatEther(await ethers.provider.getBalance(deployer.address)),
    variant: {
      presaleFactory: await variant.presaleFactory(),
      presaleFactoryLocked: await variant.presaleFactoryLocked(),
      owner: await variant.owner(),
      launchFeeWei: (await variant.launchFeeWei()).toString(),
      graduationThresholdWei: (await variant.GRADUATION_THRESHOLD()).toString(),
    },
    production: { presaleFactory: await prod.presaleFactory() },
    ps0Factory: {
      tokenFactory: await ps0.tokenFactory(),
      presaleImplementation: await ps0.presaleImplementation(),
      presaleFeeBps: (await ps0.presaleFeeBps()).toString(),
      owner: await ps0.owner(),
      totalPresales: (await ps0.totalPresales()).toString(),
    },
  };
  const ps0f = out.ps0Factory as Record<string, unknown>;
  if ((ps0f.presaleImplementation as string).toLowerCase() !== EXPECTED_IMPL.toLowerCase()) {
    throw new Error(`PS0 impl mismatch: ${ps0f.presaleImplementation}`);
  }
  console.log(JSON.stringify(out, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
