import { ethers } from "hardhat";
import * as fs from "fs";

/**
 * Fresh variant graduation rehearsal, step 1: create + buy to threshold.
 * TESTNET ONLY (Base Sepolia, chain 84532). Uses DEPLOYER_PRIVATE_KEY
 * from .env. Targets the REHEARSAL variant factory only — never the
 * production factory. Writes contracts/state/variant-grad-cycle2.json.
 */
const VARIANT_FACTORY = "0x871F2ebcf40762f60685a6B95e24c04377c5A93D";
const BUY_VALUE = ethers.parseEther("0.0102");

async function main() {
  const [deployer] = await ethers.getSigners();
  const network = await ethers.provider.getNetwork();
  if (Number(network.chainId) !== 84532) {
    throw new Error(`Base Sepolia ONLY. Refusing chain ${network.chainId}.`);
  }
  const balance = await ethers.provider.getBalance(deployer.address);
  console.log("Deployer:", deployer.address);
  console.log("Balance:", ethers.formatEther(balance), "ETH (testnet)");
  const factory = await ethers.getContractAt("PBTokenFactoryVariant", VARIANT_FACTORY);
  const launchFee = await factory.launchFeeWei();
  console.log("launchFeeWei:", launchFee.toString());
  const createTx = await factory.createToken(
    "Variant Rehearsal 2",
    "VREH2",
    "Second variant graduation rehearsal - fresh cycle",
    "",
    "",
    "",
    "",
    { value: launchFee },
  );
  const createReceipt = await createTx.wait();
  console.log("createToken tx:", createReceipt!.hash);
  const created = createReceipt!.logs
    .map((log) => {
      try {
        return factory.interface.parseLog({ topics: log.topics, data: log.data });
      } catch {
        return null;
      }
    })
    .find((event) => event?.name === "TokenCreated");
  if (!created) throw new Error("TokenCreated event not found");
  const tokenAddress = created.args.tokenAddress as string;
  console.log("Token:", tokenAddress);
  const [quotedOut] = await factory.getBuyQuote(tokenAddress, BUY_VALUE);
  const buyTx = await factory.buy(tokenAddress, quotedOut, { value: BUY_VALUE });
  const buyReceipt = await buyTx.wait();
  console.log("buy tx:", buyReceipt!.hash, "tokens out:", ethers.formatEther(quotedOut));
  const info = await factory.tokens(tokenAddress);
  console.log("ethReserve:", ethers.formatEther(info.ethReserve), "graduationReady:", info.graduationReady, "graduated:", info.graduated);
  if (!info.graduationReady) throw new Error("Token NOT graduationReady after buy - aborting before worker");
  const record = {
    chainId: 84532,
    factory: VARIANT_FACTORY,
    token: tokenAddress,
    txs: { createToken: createReceipt!.hash, buy: buyReceipt!.hash },
    ethReserve: info.ethReserve.toString(),
    graduationReady: true,
  };
  fs.writeFileSync("state/variant-grad-cycle2.json", JSON.stringify(record, null, 2));
  console.log("Wrote state/variant-grad-cycle2.json");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
