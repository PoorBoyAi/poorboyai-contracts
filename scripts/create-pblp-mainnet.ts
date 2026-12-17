import { ethers } from "hardhat";

const FACTORY = "0x57cd2B67e266945A028f013a60dCaf7E66A67A7D";

async function main() {
  const [creator] = await ethers.getSigners();
  const factory = await ethers.getContractAt("PBTokenFactory", FACTORY, creator);
  const fee = await factory.launchFeeWei();
  console.log("creator:", creator.address);
  console.log("launchFeeWei:", fee.toString());
  const tx = await factory.createToken(
    "PoorBoyAI",
    "PBLP",
    "$PBLP is the first coin launched on the PoorBoy LaunchPad — the launch coin of the PoorBoyAI platform, created by the PoorBoyAI team. It launches straight onto the bonding curve with no presale: trading is open from the first block. Trades carry a 1% platform fee and a 0.5% creator fee, and when the curve raises 4.2 ETH the coin graduates to Uniswap with its liquidity locked.",
    "https://poorboyai.com/api/storage/launchpad/pblp-token-image.png",
    "https://poorboyai.com",
    "https://x.com/Poorboyai",
    "https://t.me/poorboyai",
    { value: fee },
  );
  console.log("CREATE_TX_SENT", tx.hash);
  const receipt = await tx.wait();
  console.log("CREATE_TX_CONFIRMED block", receipt?.blockNumber);
  for (const log of receipt?.logs ?? []) {
    try {
      const parsed = factory.interface.parseLog({ topics: [...log.topics], data: log.data });
      if (parsed?.name === "TokenCreated") {
        console.log("TOKEN_CREATED", parsed.args[0]);
        console.log("TOKEN_CREATOR", parsed.args[1]);
        console.log("TOKEN_NAME", parsed.args[2]);
        console.log("TOKEN_SYMBOL", parsed.args[3]);
      }
    } catch { /* not a factory log */ }
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
