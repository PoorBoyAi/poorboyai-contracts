// One-off spaced check for PBToken only (source + GUID status, 2s apart).
import fs from 'node:fs';
const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
async function get(params) {
  const u = new URL(API);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('apikey', KEY);
  const r = await fetch(u, { headers: { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' } });
  return r.json();
}
const src = await get({ module: 'contract', action: 'getsourcecode', address: '0xfaecc885ab4a4604ac0d751bc911276d58276b44' });
const r0 = src.result && src.result[0];
console.log('PBToken source:', JSON.stringify({ ContractName: r0?.ContractName || null, CompilerVersion: r0?.CompilerVersion || null, OptimizationUsed: r0?.OptimizationUsed || null, Runs: r0?.Runs || null, abiLen: r0?.ABI ? r0.ABI.length : 0 }));
await new Promise(r => setTimeout(r, 2000));
const chk = await get({ module: 'contract', action: 'checkverifystatus', guid: 'yqiufrzcdgjq3d2kzfzaw6mrvkiw1zventbpqfbuxbbswmj8pu' });
console.log('PBToken guid:', JSON.stringify(chk.result));
