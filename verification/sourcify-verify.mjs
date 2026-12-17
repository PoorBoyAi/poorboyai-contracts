// Sourcify API v2 verification for the $PBLP launch contracts (Base mainnet, 8453).
// Uses the exact solc standard-JSON input from the deployment build-info, so
// compiler settings (0.8.24, optimizer 200, viaIR) are byte-exact by construction.
// Off-chain submission only — no transactions, no account, no key.
import fs from 'node:fs';

const BUILD_INFO = new URL('../artifacts/build-info/cd67cd9fb6546ecb58f7d520d64912a5.json', import.meta.url);
const bi = JSON.parse(fs.readFileSync(BUILD_INFO, 'utf8'));
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)', 'Content-Type': 'application/json' };

const CONTRACTS = [
  { name: 'PBTokenFactory',    id: 'src/PBTokenFactory.sol:PBTokenFactory',       address: '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d', creationTx: '0x851192d689056a414798484f08fc0a72aa3591f555da7ab6cc8d0357673898c3' },
  { name: 'PBLiquidityLocker', id: 'src/PBLiquidityLocker.sol:PBLiquidityLocker', address: '0xB49780a46339DeD5af83927b575Bd62135838b61', creationTx: '0x3409ce979033e37a94684987cc685144d25a4e64438528f2c24db883f60dda66' },
  { name: 'PBToken',           id: 'src/PBToken.sol:PBToken',                     address: '0xfaecc885ab4a4604ac0d751bc911276d58276b44', creationTx: '0x7e9de7231c42eef51a015a2362d9fdf1d441a3d3b9feeae20ddcdd0ccf89f763' },
];

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

for (const c of CONTRACTS) {
  console.log(`\n=== ${c.name} ${c.address} ===`);
  const res = await fetch(`https://sourcify.dev/server/v2/verify/8453/${c.address}`, {
    method: 'POST', headers: UA,
    body: JSON.stringify({
      stdJsonInput: bi.input,
      compilerVersion: bi.solcLongVersion,
      contractIdentifier: c.id,
      creationTransactionHash: c.creationTx,
    }),
  });
  const j = await res.json();
  console.log('submit status:', res.status, JSON.stringify(j).slice(0, 400));
  const vid = j.verificationId;
  if (!vid) { console.log('NO verificationId — stopping on this contract'); continue; }
  for (let i = 0; i < 40; i++) {
    await sleep(5000);
    const pr = await fetch(`https://sourcify.dev/server/v2/verify/${vid}`, { headers: UA });
    const pj = await pr.json();
    const job = pj.jobs && pj.jobs[0];
    console.log(`poll ${i}: completed=${pj.isJobCompleted}`, job ? JSON.stringify(job).slice(0, 300) : '');
    if (pj.isJobCompleted) break;
  }
  const cr = await fetch(`https://sourcify.dev/server/v2/contract/8453/${c.address}`, { headers: UA });
  const cj = await cr.json();
  console.log('FINAL:', JSON.stringify({ match: cj.match, creationMatch: cj.creationMatch, runtimeMatch: cj.runtimeMatch, verifiedAt: cj.verifiedAt }));
}
