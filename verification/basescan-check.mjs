// Lean Basescan status checker: one pass over GUIDs + getsourcecode proofs.
// Key from contracts/.env, never printed. Per-request 30s timeout.
import fs from 'node:fs';

const envText = fs.readFileSync(new URL('../.env', import.meta.url), 'utf8');
const KEY = (envText.match(/^BASESCAN_API_KEY=(.*)$/m) || [])[1]?.trim();
if (!KEY) { console.log('NO KEY'); process.exit(1); }
const API = 'https://api.etherscan.io/v2/api?chainid=8453';
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)' };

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
for (const g of GUIDS) {
  const chk = await apiGet({ module: 'contract', action: 'checkverifystatus', guid: g.guid });
  console.log(`${g.name} guid-status:`, JSON.stringify(chk.result));
  const src = await apiGet({ module: 'contract', action: 'getsourcecode', address: g.address });
  const r0 = src.result && src.result[0];
  console.log(`${g.name} source:`, JSON.stringify({
    ContractName: r0?.ContractName || null,
    CompilerVersion: r0?.CompilerVersion || null,
    OptimizationUsed: r0?.OptimizationUsed || null,
    Runs: r0?.Runs || null,
    abiLen: r0?.ABI ? r0.ABI.length : 0,
  }));
}
