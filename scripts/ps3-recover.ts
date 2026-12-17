import { ethers } from "hardhat";
async function main() {
  const ps0 = JSON.parse(require("fs").readFileSync("deployments/base-sepolia-presale.json", "utf8"));
  const tf = await ethers.getContractAt("PBTokenFactory", ps0.tokenFactory);
  const pf = await ethers.getContractAt("PBPresaleFactory", ps0.presaleFactory);
  const n = await pf.totalPresales();
  console.log("totalPresales:", n.toString());
  for (let i = 0; i < Number(n); i++) {
    const clone = await pf.allPresales(i);
    const c = await ethers.getContractAt("PBPresale", clone);
    console.log(i, "clone", clone, "token", await c.token(), "creator", await c.creator(), "start", (await c.startTime()).toString(), "end", (await c.endTime()).toString(), "alloc", (await c.allocation()).toString());
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
