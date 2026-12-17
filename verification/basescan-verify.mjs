// Basescan verification via Etherscan v2 API (chainid 8453) for the $PBLP
// launch contracts. Key read from contracts/.env — never printed.
// Uses the exact solc standard-JSON input from the deployment build-info.
// Proof per contract: getsourcecode returns ContractName + real ABI.
import fs from 'node:fs';

const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
if (!KEY) { console.log('NO KEY in .env — abort'); process.exit(1); }
console.log('key loaded, length:', KEY.length);

const bi = JSON.parse(fs.readFileSync(new URL('../artifacts/build-info/cd67cd9fb6546ecb58f7d520d64912a5.json', import.meta.url), 'utf8'));
const compilerVersion = 'v' + bi.solcLongVersion;
console.log('compiler:', compilerVersion);
const sourceJson = JSON.stringify(bi.input);
const tokenArgs = fs.readFileSync(new URL('./token-ctor-args.txt', import.meta.url), 'utf8').trim();

const API = 'https://api.etherscan.io/v2/api?chainid=8453';
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function apiGet(params) {
  const u = new URL(API);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('apikey', KEY);
  const r = await fetch(u, { headers: UA });
  return r.json();
}
async function apiPost(params) {
  const body = new URLSearchParams({ ...params, apikey: KEY });
  const r = await fetch(API, { method: 'POST', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  return r.json();
}
async function getSource(address) {
  const j = await apiGet({ module: 'contract', action: 'getsourcecode', address });
  return j.result && j.result[0];
}

// Probe: key validity via a plain account call.
const probe = await apiGet({ module: 'account', action: 'balance', address: '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d' });
console.log('probe:', JSON.stringify({ status: probe.status, message: probe.message }));

const CONTRACTS = [
  { name: 'PBTokenFactory', id: 'src/PBTokenFactory.sol:PBTokenFactory', address: '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d', args: '' },
  { name: 'PBLiquidityLocker', id: 'src/PBLiquidityLocker.sol:PBLiquidityLocker', address: '0xB49780a46339DeD5af83927b575Bd62135838b61', args: '' },
  { name: 'PBToken', id: 'src/PBToken.sol:PBToken', address: '0xfaecc885ab4a4604ac0d751bc911276d58276b44', args: tokenArgs },
];

for (const c of CONTRACTS) {
  console.log(`\n=== ${c.name} ${c.address} ===`);
  const before = await getSource(c.address);
  if (before && before.ContractName) {
    console.log('ALREADY VERIFIED:', before.ContractName);
    continue;
  }
  const sub = await apiPost({
    module: 'contract', action: 'verifysourcecode',
    contractaddress: c.address, sourceCode: sourceJson,
    codeformat: 'solidity-standard-json-input', contractname: c.id,
    compilerversion: compilerVersion,
    ...(c.args ? { constructorArguements: c.args } : {}),
  });
  console.log('submit:', JSON.stringify(sub).slice(0, 300));
  if (sub.status !== '1') { console.log('SUBMIT FAILED for', c.name); continue; }
  const guid = sub.result;
  let status = '';
  for (let i = 0; i < 36; i++) {
    await sleep(5000);
    const chk = await apiGet({ module: 'contract', action: 'checkverifystatus', guid });
    status = chk.result || '';
    console.log(`poll ${i}: ${status}`);
    if (status !== 'Pending in queue') break;
  }
  const after = await getSource(c.address);
  console.log('PROOF:', JSON.stringify({
    ContractName: after?.ContractName || null,
    CompilerVersion: after?.CompilerVersion || null,
    OptimizationUsed: after?.OptimizationUsed || null,
    Runs: after?.Runs || null,
    abiLen: after?.ABI ? after.ABI.length : 0,
  }));
}
