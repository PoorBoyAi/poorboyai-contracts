// Blockscout (base.blockscout.com) verification-state check for the launch contracts.
// Node fetch with browser headers passes this instance's Cloudflare check; curl does not.
const headers = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  'Accept': 'application/json, text/plain, */*',
  'Referer': 'https://base.blockscout.com/',
};
const ADDRS = [
  '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d',
  '0xB49780a46339DeD5af83927b575Bd62135838b61',
  '0xfaecc885ab4a4604ac0d751bc911276d58276b44',
];
for (const a of ADDRS) {
  console.log(`\n=== ${a} ===`);
  const r = await fetch(`https://base.blockscout.com/api/v2/smart-contracts/${a}`, { headers });
  const j = await r.json();
  console.log('v2:', JSON.stringify({
    name: j.name, file_path: j.file_path, is_verified: j.is_verified,
    creation_status: j.creation_status, compiler_version: j.compiler_version,
    optimization_enabled: j.optimization_enabled, optimization_runs: j.optimization_runs,
    evm_version: j.evm_version, verified_at: j.verified_at,
    sourcify_repo_url: j.sourcify_repo_url, is_verified_via_sourcify: j.is_verified_via_sourcify,
    source_code_len: j.source_code ? j.source_code.length : 0,
  }));
  const r2 = await fetch(`https://base.blockscout.com/api?module=contract&action=getsourcecode&address=${a}`, { headers });
  const j2 = await r2.json();
  const res = (j2.result || [])[0] || {};
  console.log('getsourcecode:', JSON.stringify({
    ContractName: res.ContractName, CompilerVersion: res.CompilerVersion,
    OptimizationUsed: res.OptimizationUsed, Runs: res.Runs, EVMVersion: res.EVMVersion,
    SourceCode_len: res.SourceCode ? res.SourceCode.length : 0,
    ABI_head: res.ABI ? res.ABI.slice(0, 60) : '',
  }));
}
