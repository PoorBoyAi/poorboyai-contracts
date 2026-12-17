import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";
async function main() {
  const [deployer] = await ethers.getSigners();
  const ps0 = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-presale.json"), "utf8"));
  const tf = await ethers.getContractAt("PBTokenFactory", ps0.tokenFactory);
  const pf = await ethers.getContractAt("PBPresaleFactory", ps0.presaleFactory);
  const tokenAddress = "0x6728d9C3FA16E6F3C9EF9557aB1e12849Dd0cAa6";
  const cloneAddress = "0x77174CF02CAc87E8A5Ce8733CC1eBAE9eb1FC6ec";
  const clone = await ethers.getContractAt("PBPresale", cloneAddress);
  const prod = await ethers.getContractAt("PBTokenFactory", "0xDcBde31F2D9284640657851B4C3E3A805360334f");
  const variant = await ethers.getContractAt("PBTokenFactory", "0x871F2ebcf40762f60685a6B95e24c04377c5A93D");
  const prodPointer = await prod.presaleFactory();
  const variantPointer = await variant.presaleFactory();
  const info = await tf.tokens(tokenAddress);
  const revertReceipt = await ethers.provider.getTransactionReceipt("0x97d4d889e34d191ebdbb2d33e6ba8f66965bd3ab3a77ddc61605d9c9641e6c8e");
  console.log("prodPointer", prodPointer, "variantPointer", variantPointer);
  console.log("info presaleResolved", info.presaleResolved, "tokenReserve", info.tokenReserve.toString(), "presaleReserved", info.presaleReserved.toString(), "clone", info.presaleClone);
  console.log("revert receipt status", revertReceipt?.status, "block", revertReceipt?.blockNumber);
  console.log("clone terms: alloc", (await clone.allocation()).toString(), "price", (await clone.priceWeiPerToken()).toString(), "soft", (await clone.softCapWei()).toString(), "hard", (await clone.hardCapWei()).toString(), "min", (await clone.minContributionWei()).toString(), "max", (await clone.maxContributionWei()).toString(), "feeBps", (await clone.feeBps()).toString(), "start", (await clone.startTime()).toString(), "end", (await clone.endTime()).toString());
  // Event tx hashes via filters
  const latestBlock = await ethers.provider.getBlockNumber();
  async function chunked(c: any, f: any) {
    const out: any[] = [];
    for (let to = latestBlock; to > latestBlock - 5000 && out.length === 0; to -= 150) {
      const from = Math.max(to - 149, 0);
      const ev = await c.queryFilter(f, from, to);
      out.push(...ev);
    }
    return out;
  }
  const createdEv = await chunked(tf, tf.filters.TokenCreated(tokenAddress, null));
  const deployedEv = await chunked(pf, pf.filters.PresaleDeployed(tokenAddress, null));
  console.log("create events", createdEv.map(e => e.transactionHash));
  console.log("deploy events", deployedEv.map(e => e.transactionHash));
  const buyer = ethers.Wallet.createRandom();
  const fundTx = await deployer.sendTransaction({ to: buyer.address, value: ethers.parseEther("0.002") });
  const fundReceipt = await fundTx.wait();
  console.log("buyer", buyer.address, "fundTx", fundTx.hash);
  const keyPath = path.join(__dirname, "..", "state", "ps3-buyer.key");
  fs.writeFileSync(keyPath, buyer.privateKey, { mode: 0o600 });
  const record = {
    chainId: 84532, ps0Factory: ps0.tokenFactory, ps0PresaleFactory: ps0.presaleFactory, ps0Implementation: ps0.presaleImplementation, deployer: deployer.address,
    productionFactoryPresalePointer: prodPointer, variantFactoryPresalePointer: variantPointer,
    token: tokenAddress, clone: cloneAddress,
    allocation: (await clone.allocation()).toString(), priceWeiPerToken: (await clone.priceWeiPerToken()).toString(),
    hardCapWei: (await clone.hardCapWei()).toString(), softCapWei: (await clone.softCapWei()).toString(),
    startTime: (await clone.startTime()).toString(), endTime: (await clone.endTime()).toString(),
    startTimeISO: new Date(Number(await clone.startTime()) * 1000).toISOString(),
    endTimeISO: new Date(Number(await clone.endTime()) * 1000).toISOString(),
    buyer: buyer.address, plannedContributionWei: ethers.parseEther("0.0015").toString(),
    txs: { createTokenWithPresale: createdEv[0]?.transactionHash ?? "", deployPresale: deployedEv[0]?.transactionHash ?? "", curveBuyRevert: "0x97d4d889e34d191ebdbb2d33e6ba8f66965bd3ab3a77ddc61605d9c9641e6c8e", curveBuyRevertBlock: revertReceipt?.blockNumber, fundBuyer: fundTx.hash },
    curveBuyRevertStatus: revertReceipt?.status, tokenReserveBeforeFinalize: info.tokenReserve.toString(), presaleReservedBeforeFinalize: info.presaleReserved.toString(),
    phase: "phase1-done",
  };
  fs.writeFileSync(path.join(__dirname, "..", "deployments", "base-sepolia-presale-lifecycle.json"), JSON.stringify(record, null, 2));
  console.log(JSON.stringify(record, null, 2));
}
main().catch((e) => { console.error(e); process.exit(1); });
