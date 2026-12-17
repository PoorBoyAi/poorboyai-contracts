// Token-only patient poller: getsourcecode every 60s until ContractName
// appears (verified) or 20 rounds pass. One call per round (rate-limit safe).
import fs from 'node:fs';
const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
const ADDR = '0xfaecc885ab4a4604ac0d751bc911276d58276b44';
const GUID = 'yqiufrzcdgjq3d2kzfzaw6mrvkiw1zventbpqfbuxbbswmj8pu';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
async function get(params) {
  const u = new URL(API);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('apikey', KEY);
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 30000);
  try {
    const r = await fetch(u, { headers: { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' }, signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}
for (let round = 0; round < 20; round++) {
  const src = await get({ module: 'contract', action: 'getsourcecode', address: ADDR });
  const r0 = src.result && src.result[0];
  if (r0 && r0.ContractName) {
    console.log('PBToken VERIFIED:', JSON.stringify({ ContractName: r0.ContractName, CompilerVersion: r0.CompilerVersion, OptimizationUsed: r0.OptimizationUsed, Runs: r0.Runs, abiLen: r0.ABI ? r0.ABI.length : 0 }));
    process.exit(0);
  }
  if (round % 4 === 3) {
    const chk = await get({ module: 'contract', action: 'checkverifystatus', guid: GUID });
    console.log(`round ${round}: guid =`, JSON.stringify(chk.result));
    if (chk.result && chk.result !== 'Pending in queue' && !String(chk.result).includes('rate limit')) {
      console.log('GUID RESOLVED NON-PENDING:', chk.result);
      process.exit(2);
    }
  } else {
    console.log(`round ${round}: not yet verified`);
  }
  await sleep(60000);
}
console.log('PBToken still pending after 20 rounds');
