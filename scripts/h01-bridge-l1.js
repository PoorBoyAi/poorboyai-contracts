// H-01 rehearsal funding: bridge the Sepolia deployer's L1 Sepolia dust
// to Base Sepolia via the canonical L1StandardBridge (same bridge the
// W0P lane used, launch-run/w0p-bridge-l1.js). Deployer key only.
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", ".env") });
const { ethers } = require("ethers");

const BRIDGE = "0xfd0Bf71F60660E2f608ed56e1659C450eB113120";
const EXPECTED = "0xAD7A299803a78c02360D04ca15F184d47CC390F1";
const AMOUNT = ethers.parseEther("0.003");

(async () => {
  const l1 = new ethers.JsonRpcProvider("https://ethereum-sepolia-rpc.publicnode.com");
  const l2 = new ethers.JsonRpcProvider("https://sepolia.base.org");
  const w = new ethers.Wallet(process.env.DEPLOYER_PRIVATE_KEY, l1);
  if (w.address.toLowerCase() !== EXPECTED.toLowerCase()) throw new Error("wrong key: " + w.address);
  const balBefore = await l1.getBalance(w.address);
  const l2Before = await l2.getBalance(w.address);
  console.log("L1 bal:", ethers.formatEther(balBefore), "L2 bal:", ethers.formatEther(l2Before));
  const bridge = new ethers.Contract(BRIDGE, ["function bridgeETH(uint32 _minGasLimit, bytes _extraData) payable"], w);
  const tx = await bridge.bridgeETH(200000, "0x", { value: AMOUNT });
  console.log("BRIDGE TX:", tx.hash);
  const rc = await tx.wait();
  console.log("confirmed block", rc.blockNumber, "status", rc.status);
  for (let i = 0; i < 40; i++) {
    const b = await l2.getBalance(w.address);
    if (b > l2Before) { console.log("L2 bal now:", ethers.formatEther(b)); return; }
    await new Promise((r) => setTimeout(r, 15000));
  }
  throw new Error("L2 balance did not move within 10 minutes");
})().catch((e) => { console.error(e.message || e); process.exit(1); });
