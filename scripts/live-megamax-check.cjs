// Live (network) check of the main-process megamax / mixdrop / XFS resolvers.
// Runs the REAL functions out of electron/main.ts with Node fetch standing in
// for session.defaultSession.fetch. Not part of `npm test`.
// Usage: node scripts/live-megamax-check.cjs <megamax url> [uqload url] [mixdrop url]
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const src = fs.readFileSync('electron/main.ts', 'utf8');
const ast = ts.createSourceFile('main.ts', src, ts.ScriptTarget.Latest, true);
const NAMES = ['unpackPacked', 'unpackAllPacked', 'fetchEmbedNode', 'firstMediaUrl', 'extractPackedNode', 'extractMixdrop',
  'extractXfs', 'probeMirrorMedia', 'withDeadline', 'firstFulfilled', 'resolveMegamaxMirror', 'extractShare4max'];
const parts = [];
ts.forEachChild(ast, function visit(n) {
  if (ts.isFunctionDeclaration(n) && NAMES.includes(n.name?.text)) parts.push(n.getText(ast));
  if (ts.isVariableStatement(n) && /\bDECOY_RE\b/.test(n.getText(ast).slice(0, 40))) parts.push(n.getText(ast));
  ts.forEachChild(n, visit);
});
const js = ts.transpileModule(parts.join('\n') + '\nObject.assign(globalThis,{extractShare4max,extractXfs,extractMixdrop});',
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const ctx = { URL, AbortSignal, console, setTimeout, clearTimeout, fetch, Response, URLSearchParams,
  PLAYBACK_UA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  session: { defaultSession: { fetch } }, allowHost: () => {},
  extractMp4upload: async () => null, extractViaHtml: async () => null };
vm.runInNewContext(js, ctx);
(async () => {
  const [mm, uq, md] = process.argv.slice(2);
  for (const [label, fn, url] of [['megamax', ctx.extractShare4max, mm], ['uqload', ctx.extractXfs, uq], ['mixdrop', ctx.extractMixdrop, md]]) {
    if (!url) continue;
    const t = Date.now();
    const r = await fn(url).catch((e) => String(e));
    console.log(label, Date.now() - t + 'ms', r && r.url ? `${r.type} ${r.url.slice(0, 90)}` : r);
  }
})();
