const assert = require('node:assert/strict');
const ts = require('typescript');
const source = require('node:fs').readFileSync('electron/mediaProbe.ts', 'utf8');
const { outputText } = ts.transpileModule(source, { compilerOptions: {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
}});
new Function('exports', 'require', outputText)(module.exports, require);

async function test({ probeStream }) {
  const raw = 'https://media.example/watch?id=1';
  const calls = [];
  const open = async (url, range) => {
    calls.push([url, range]);
    if (url === raw) {
      const response = new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=123\nchild?sig=abc%2B');
      Object.defineProperty(response, 'url', { value: 'https://cdn.example/path/master' });
      return response;
    }
    if (!range) return new Response('#EXTM3U\n#EXTINF:6,\n../clip.ts');
    return new Response('media', { status: 206 });
  };
  assert.ok((await probeStream(raw, open, 1000, true)).ok);
  assert.deepEqual(calls, [[raw, null], ['https://cdn.example/path/child?sig=abc%2B', null],
    ['https://cdn.example/clip.ts', 'bytes=0-511']]);
  for (const status of [403, 404, 429]) {
    const result = await probeStream(raw, (url, range) => range ? new Response(null, { status }) : open(url, range), 1000, true);
    assert.deepEqual(result, { ok: false, status });
  }
  for (const headers of [{ 'content-type': 'text/html' }, { 'content-length': '0' }, { 'content-type': 'application/json' }]) {
    assert.equal((await probeStream(raw, async () => new Response(null, { headers }))).ok, false);
  }
  for (const uri of [raw, 'http://localhost/foo', 'https://127.0.0.1/']) {
    let requests = 0;
    assert.equal((await probeStream(raw, async () => {
      requests++;
      return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n' + uri);
    }, 1000, true)).ok, false);
    assert.equal(requests, 1);
  }
  const slow = (_, range, signal) => new Promise((_, reject) => signal.addEventListener('abort', reject));
  assert.equal((await probeStream(raw, slow, 20)).ok, false);
  console.log('Media checks passed');
}
if (require.main === module) test(module.exports).catch(e => { console.error(e); process.exitCode = 1; });
