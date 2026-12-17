// Blockscout API v2 standard-input verification for PBLiquidityLocker.
// (The Etherscan-compat route refuses: Blockscout's address index has not yet
// flagged the locker as a contract — is_contract=false — so try the native v2 route.)
import fs from 'node:fs';

const ADDRESS = '0xB49780a46339DeD5af83927b575Bd62135838b61';
const headers = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json',
  'Referer': 'https://base.blockscout.com/',
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

const inputJson = fs.readFileSync(new URL('../artifacts/build-info/cd67cd9fb6546ecb58f7d520d64912a5.json', import.meta.url), 'utf8');
const bi = JSON.parse(inputJson);
const fd = new FormData();
fd.append('file', new Blob([JSON.stringify(bi.input)], { type: 'application/json' }), 'standard-input.json');
fd.append('license_type', 'mit');

const res = await fetch(`https://base.blockscout.com/api/v2/smart-contracts/${ADDRESS}/verification/via/standard-input`, { method: 'POST', headers, body: fd });
const t = await res.text();
console.log('submit:', res.status, t.slice(0, 500));

for (let i = 0; i < 12; i++) {
  await sleep(10000);
  const vr = await fetch(`https://base.blockscout.com/api/v2/smart-contracts/${ADDRESS}`, { headers });
  const vj = await vr.json();
  console.log(`poll ${i}:`, JSON.stringify({ name: vj.name, is_verified: vj.is_verified, verified_at: vj.verified_at, source_code_len: vj.source_code ? vj.source_code.length : 0 }));
  if (vj.is_verified) break;
}
