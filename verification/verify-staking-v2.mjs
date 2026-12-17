// Verification for PBStakingVaultV2 + PBStakingReceipt (stPBLP) — Base mainnet 8453.
// Filed 2026-12-16 to clear the Coinbase Wallet "flagged as a scam" banner on
// stPBLP: the root cause is an UNVERIFIED contract (GoPlus is_open_source=0).
// Uses the exact solc standard-JSON input from the staking build-info
// (0.8.24, optimizer 200, viaIR) — byte-exact by construction.
// Lanes: (1) Sourcify v2 (permissionless), (2) BaseScan via Etherscan v2 API
// (BASESCAN_API_KEY from contracts/.env — never printed).
import fs from 'node:fs';

const bi = JSON.parse(fs.readFileSync(new URL('../artifacts/build-info/a6ab39859a1af2a168f4456d366718d9.json', import.meta.url), 'utf8'));
const CREATION_TX = '0xc9c2df5a81255d8e899188b50bf2d4f730e03829b44a553d8a75074cb118e591';
// Vault ctor: (address stakeToken, address rewardToken, uint256 lock, uint256 perWalletCap, uint256 totalCap)
const pad = (h) => h.replace(/^0x/, '').padStart(64, '0');
const VAULT_ARGS =
  pad('faecc885ab4a4604ac0d751bc911276d58276b44') +
  pad('833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'.toLowerCase()) +
  pad('278d00') +                 // 2592000
  pad('56bc75e2d63100000') +       // 100000e18 = 1e23
  pad('d3c21bccecceda1000000');    // 1000000e18 = 1e24

const CONTRACTS = [
  { name: 'PBStakingReceipt', id: 'src/PBStakingReceipt.sol:PBStakingReceipt', address: '0x39888960A1Fb8077e572B65ecfe0554b415A1af8', args: '' },
  { name: 'PBStakingVaultV2', id: 'src/PBStakingVaultV2.sol:PBStakingVaultV2', address: '0x10a455D461867357c30b73332839c385995eDEB3', args: VAULT_ARGS },
];
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)', 'Content-Type': 'application/json' };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ── Lane 1: Sourcify v2 ──────────────────────────────────────────────
for (const c of CONTRACTS) {
  console.log(`\n=== SOURCIFY ${c.name} ${c.address} ===`);
  try {
    const res = await fetch(`https://sourcify.dev/server/v2/verify/8453/${c.address}`, {
      method: 'POST', headers: UA,
      body: JSON.stringify({ stdJsonInput: bi.input, compilerVersion: bi.solcLongVersion, contractIdentifier: c.id, creationTransactionHash: CREATION_TX }),
    });
    const j = await res.json();
    console.log('submit:', res.status, JSON.stringify(j).slice(0, 300));
    const vid = j.verificationId;
    if (vid) {
      for (let i = 0; i < 24; i++) {
        await sleep(5000);
        const pr = await fetch(`https://sourcify.dev/server/v2/verify/${vid}`, { headers: { 'User-Agent': UA['User-Agent'] } });
        const pj = await pr.json();
        if (pj.isJobCompleted) { console.log('job done:', JSON.stringify(pj.jobs?.[0] || {}).slice(0, 300)); break; }
        if (i === 23) console.log('job still pending after 2 min');
      }
    }
    const cr = await fetch(`https://sourcify.dev/server/v2/contract/8453/${c.address}`, { headers: { 'User-Agent': UA['User-Agent'] } });
    const cj = await cr.json();
    console.log('SOURCIFY FINAL:', JSON.stringify({ match: cj.match, creationMatch: cj.creationMatch, runtimeMatch: cj.runtimeMatch }));
  } catch (e) { console.log('SOURCIFY ERROR:', e.message); }
}

// ── Lane 2: BaseScan via Etherscan v2 API ────────────────────────────
const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
if (!KEY) { console.log('\nNO BASESCAN_API_KEY in .env — skipping BaseScan lane'); process.exit(0); }
console.log('\nBaseScan key loaded, length:', KEY.length);
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
async function apiGet(params) {
  const u = new URL(API);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set('apikey', KEY);
  const r = await fetch(u, { headers: { 'User-Agent': UA['User-Agent'] } });
  return r.json();
}
async function apiPost(params) {
  const body = new URLSearchParams({ ...params, apikey: KEY });
  const r = await fetch(API, { method: 'POST', headers: { 'User-Agent': UA['User-Agent'], 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  return r.json();
}
for (const c of CONTRACTS) {
  console.log(`\n=== BASESCAN ${c.name} ${c.address} ===`);
  const before = await apiGet({ module: 'contract', action: 'getsourcecode', address: c.address });
  const b0 = before.result && before.result[0];
  if (b0 && b0.ContractName) { console.log('already verified as', b0.ContractName); continue; }
  const sub = await apiPost({
    module: 'contract', action: 'verifysourcecode',
    contractaddress: c.address,
    sourceCode: JSON.stringify(bi.input),
    codeformat: 'solidity-standard-json-input',
    contractname: c.id,
    compilerversion: 'v' + bi.solcLongVersion,
    constructorArguements: c.args,
  });
  console.log('submit:', JSON.stringify(sub).slice(0, 300));
  const guid = sub.result;
  if (sub.status !== '1' || !guid) continue;
  for (let i = 0; i < 24; i++) {
    await sleep(5000);
    const chk = await apiGet({ module: 'contract', action: 'checkverifystatus', guid });
    console.log(`poll ${i}:`, JSON.stringify(chk.result).slice(0, 160));
    if (/Pass|Fail/i.test(String(chk.result))) break;
  }
  const after = await apiGet({ module: 'contract', action: 'getsourcecode', address: c.address });
  const a0 = after.result && after.result[0];
  console.log('BASESCAN FINAL:', JSON.stringify({ ContractName: a0?.ContractName, abiLen: a0?.ABI?.length }));
}
