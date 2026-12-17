// Final proof pull: Sourcify v2 contract state + Blockscout state for all three contracts.
const UA = { 'User-Agent': 'PBLaunchPad-Verify/1.0 (+https://poorboyai.com)', 'Accept': 'application/json' };
const BH = { 'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36', 'Accept': 'application/json', 'Referer': 'https://base.blockscout.com/' };
const C = [
  ['PBTokenFactory', '0x57cd2b67e266945a028f013a60dcaf7e66a67a7d'],
  ['PBLiquidityLocker', '0xB49780a46339DeD5af83927b575Bd62135838b61'],
  ['PBToken ($PBLP)', '0xfaecc885ab4a4604ac0d751bc911276d58276b44'],
];
for (const [name, a] of C) {
  const s = await (await fetch(`https://sourcify.dev/server/v2/contract/8453/${a}`, { headers: UA })).json();
  const b = await (await fetch(`https://base.blockscout.com/api/v2/smart-contracts/${a}`, { headers: BH })).json();
  const g = await (await fetch(`https://base.blockscout.com/api?module=contract&action=getsourcecode&address=${a}`, { headers: BH })).json();
  const gr = (g.result || [])[0] || {};
  console.log(`\n### ${name} ${a}`);
  console.log('SOURCIFY:', JSON.stringify({ match: s.match, creationMatch: s.creationMatch, runtimeMatch: s.runtimeMatch, verifiedAt: s.verifiedAt, name: s.name, compilerVersion: s.compilation && s.compilation.compilerVersion }));
  console.log('BLOCKSCOUT v2:', JSON.stringify({ name: b.name, is_verified: b.is_verified, file_path: b.file_path, compiler_version: b.compiler_version, optimization_enabled: b.optimization_enabled, optimization_runs: b.optimization_runs, evm_version: b.evm_version, verified_at: b.verified_at, source_code_len: b.source_code ? b.source_code.length : 0 }));
  console.log('BLOCKSCOUT getsourcecode:', JSON.stringify({ ContractName: gr.ContractName, CompilerVersion: gr.CompilerVersion, SourceCode_len: gr.SourceCode ? gr.SourceCode.length : 0, ABI_len: gr.ABI ? gr.ABI.length : 0 }));
}
