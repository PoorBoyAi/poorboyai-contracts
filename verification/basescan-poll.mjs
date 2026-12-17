// Patient poller: check all GUIDs every 45s until every contract's
// getsourcecode shows a ContractName (verified) or a GUID resolves to a
// non-pending failure. Max ~30 rounds.
import fs from 'node:fs';

const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
if (!KEY) { console.log('NO KEY'); process.exit(1); }
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function apiGet(params) {
  const u = new URL(API);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('apikey', KEY);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30000);
  try {
    const r = await fetch(u, { headers: UA, signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}

const GUIDS = JSON.parse(fs.readFileSync(new URL('./basescan-guids.json', import.meta.url), 'utf8'));
const done = {};
for (let round = 0; round < 30; round++) {
  for (const g of GUIDS) {
    if (done[g.name]) continue;
    const src = await apiGet({ module: 'contract', action: 'getsourcecode', address: g.address });
    const r0 = src.result && src.result[0];
    if (r0 && r0.ContractName) {
      done[g.name] = { ContractName: r0.ContractName, CompilerVersion: r0.CompilerVersion, OptimizationUsed: r0.OptimizationUsed, Runs: r0.Runs, abiLen: r0.ABI ? r0.ABI.length : 0 };
      console.log(`round ${round}: ${g.name} VERIFIED`, JSON.stringify(done[g.name]));
      continue;
    }
    const chk = await apiGet({ module: 'contract', action: 'checkverifystatus', guid: g.guid });
    const st = String(chk.result || '');
    if (st && st !== 'Pending in queue') {
      done[g.name] = { guidStatus: st, verified: false };
      console.log(`round ${round}: ${g.name} GUID RESOLVED NON-PENDING:`, st);
    }
  }
  console.log(`round ${round}: done ${Object.keys(done).length}/${GUIDS.length}`);
  if (Object.keys(done).length === GUIDS.length) break;
  await sleep(45000);
}
console.log('FINAL:', JSON.stringify(done, null, 1));
