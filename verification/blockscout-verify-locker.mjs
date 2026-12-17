// Direct Blockscout verification for PBLiquidityLocker via the Etherscan-compatible
// API (the hardhat-verify route; any non-empty apiKey string works on Blockscout).
// Standard-JSON-input submission using the deployment build-info — settings byte-exact.
import fs from 'node:fs';

const bi = JSON.parse(fs.readFileSync(new URL('../artifacts/build-info/cd67cd9fb6546ecb58f7d520d64912a5.json', import.meta.url), 'utf8'));
const ADDRESS = '0xB49780a46339DeD5af83927b575Bd62135838b61';
const headers = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Referer': 'https://base.blockscout.com/',
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const form = new URLSearchParams({
  apikey: 'poorboyai-no-key-blockscout',
  module: 'contract',
  action: 'verifysourcecode',
  contractaddress: ADDRESS,
  sourceCode: JSON.stringify(bi.input),
  codeformat: 'solidity-standard-json-input',
  contractname: 'src/PBLiquidityLocker.sol:PBLiquidityLocker',
  compilerversion: 'v' + bi.solcLongVersion,
  constructorArguements: '',
  licenseType: '3', // MIT
});
const res = await fetch('https://base.blockscout.com/api', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' }, body: form });
const j = await res.json();
console.log('submit:', res.status, JSON.stringify(j).slice(0, 300));
const guid = j.result;
if (j.status === '1' && guid) {
  for (let i = 0; i < 24; i++) {
    await sleep(5000);
    const cr = await fetch(`https://base.blockscout.com/api?module=contract&action=checkverifystatus&guid=${guid}&apikey=poorboyai-no-key-blockscout`, { headers });
    const cj = await cr.json();
    console.log(`poll ${i}:`, JSON.stringify(cj).slice(0, 200));
    if (cj.result && !/pending/i.test(cj.result)) break;
  }
}
const vr = await fetch(`https://base.blockscout.com/api/v2/smart-contracts/${ADDRESS}`, { headers });
const vj = await vr.json();
console.log('FINAL v2:', JSON.stringify({ name: vj.name, is_verified: vj.is_verified, file_path: vj.file_path, verified_at: vj.verified_at, compiler_version: vj.compiler_version, source_code_len: vj.source_code ? vj.source_code.length : 0 }));
