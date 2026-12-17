// Submit locker + token verifications to Basescan (Etherscan v2), save GUIDs.
// Factory already submitted (GUID in basescan-guids.json). No polling here.
import fs from 'node:fs';

const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
if (!KEY) { console.log('NO KEY'); process.exit(1); }
const bi = JSON.parse(fs.readFileSync(new URL('../artifacts/build-info/cd67cd9fb6546ecb58f7d520d64912a5.json', import.meta.url), 'utf8'));
const compilerVersion = 'v' + bi.solcLongVersion;
const sourceJson = JSON.stringify(bi.input);
const tokenArgs = fs.readFileSync(new URL('./token-ctor-args.txt', import.meta.url), 'utf8').trim();
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' };

async function apiPost(params) {
  const body = new URLSearchParams({ ...params, apikey: KEY });
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 60000);
  try {
    const r = await fetch(API, { method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body, signal: ctl.signal });
    return await r.json();
  } finally { clearTimeout(t); }
}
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

const TODO = [
  { name: 'PBLiquidityLocker', id: 'src/PBLiquidityLocker.sol:PBLiquidityLocker', address: '0xB49780a46339DeD5af83927b575Bd62135838b61', args: '' },
  { name: 'PBToken', id: 'src/PBToken.sol:PBToken', address: '0xfaecc885ab4a4604ac0d751bc911276d58276b44', args: tokenArgs },
];
const guids = JSON.parse(fs.readFileSync(new URL('./basescan-guids.json', import.meta.url), 'utf8'));
for (const c of TODO) {
  const src = await apiGet({ module: 'contract', action: 'getsourcecode', address: c.address });
  const r0 = src.result && src.result[0];
  if (r0 && r0.ContractName) { console.log(c.name, 'ALREADY VERIFIED:', r0.ContractName); continue; }
  const sub = await apiPost({
    module: 'contract', action: 'verifysourcecode',
    contractaddress: c.address, sourceCode: sourceJson,
    codeformat: 'solidity-standard-json-input', contractname: c.id,
    compilerversion: compilerVersion,
    ...(c.args ? { constructorArguements: c.args } : {}),
  });
  console.log(c.name, 'submit:', JSON.stringify(sub).slice(0, 200));
  if (sub.status === '1') {
    guids.push({ name: c.name, address: c.address, guid: sub.result });
    fs.writeFileSync(new URL('./basescan-guids.json', import.meta.url), JSON.stringify(guids, null, 1));
  }
}
console.log('guids file now holds', guids.length, 'entries');
