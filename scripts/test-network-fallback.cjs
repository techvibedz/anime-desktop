const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

function run(source, context) {
  vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context);
}

(async () => {
  const scraper = fs.readFileSync('src/lib/scraper.ts', 'utf8');
  const gate = scraper.match(/let a3rbLastFetchAt = 0;[\s\S]*?(?=function a3rbSlugify)/)?.[0];
  assert.ok(gate, 'Anime3rb request gate found');
  const starts = [];
  const gateContext = {
    Date, Promise, setTimeout, A3RB_BASE: 'https://anime3rb.com',
    window: { pantoufa: { fetchHtml: async () => { starts.push(Date.now()); return 'ok'; } } },
  };
  // The gate slice carries exported helpers; vm scripts can't parse `export`.
  const gateSrc = gate.replace(/^export /gm, '');
  run(`${gateSrc}\nglobalThis.a3rbFetch = a3rbFetch;`, gateContext);
  await Promise.all([1, 2, 3].map((n) => gateContext.a3rbFetch(`https://anime3rb.com/episode/test/${n}`)));
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 650 && starts[2] - starts[1] >= 650, 'Anime3rb requests stay spaced');
  const blockedAsks = [];
  const blockedContext = {
    Date, Promise, setTimeout, A3RB_BASE: 'https://anime3rb.com',
    window: { pantoufa: { hostHardBlocked: async () => true, fetchHtml: async (url) => { blockedAsks.push(Date.now()); return 'archived:' + url; } } },
  };
  run(`${gateSrc}\nglobalThis.a3rbFetch = a3rbFetch;`, blockedContext);
  const blockedT0 = Date.now();
  const archived = await Promise.all([1, 2].map((n) => blockedContext.a3rbFetch(`https://anime3rb.com/titles/t${n}`)));
  assert.deepEqual(archived, ['archived:https://anime3rb.com/titles/t1', 'archived:https://anime3rb.com/titles/t2'], 'blocked anime3rb still asks main (Wayback)');
  assert.ok(Date.now() - blockedT0 < 400, 'blocked anime3rb skips the spacing queue');

  const main = fs.readFileSync('electron/main.ts', 'utf8');
  const fn = main.match(/async function probeVid3rbEdge[\s\S]*?(?=function registerVideoProxy)/)?.[0];
  const { isIP } = require('node:net');
  assert.ok(fn, 'Anime3rb player extractor found');
  // vid3rb gates its qualities behind Turnstile: they come from a provider-
  // browser job (mocked here), never from a GET of the player page.
  const browserReply = {
    sources: [
      { src: 'https://video.vid3rb.com/1080.mp4', res: '1080', label: '1080p' },
      { src: 'https://video.vid3rb.com/720.mp4', res: '720', label: '720p' },
      { src: '', res: '2160', premium: true },
    ],
    ua: 'EdgeWebView2/1.0',
  };
  const okProbe = (url) => Object.defineProperty(new Response(new Uint8Array(2), {status:206}), 'url', {value:url});
  const makePlayerContext = (opts = {}) => {
    const ctx = {
      ...require('./check-media-probe.cjs'), verifiedVidEdges: new Map(), jobs: [], probes: [], hardBlocked: [], throttled: [],
      session: { defaultSession: { fetch: async (url, init) => {
        ctx.probes.push({ url, ua: init.headers['User-Agent'] });
        if (opts.dead && opts.dead(url, ctx)) throw new Error('edge tarpit');
        if (/\.mp4/.test(url)) return okProbe(url);
        throw new Error('player page must not be fetched directly');
      } } },
      enqueue: async (job) => { ctx.jobs.push(job); return opts.reply ? opts.reply(ctx) : browserReply; },
      HOOK_VID3RB_SOURCES_BEFORE: 'HOOK', COLLECT_VID3RB_SOURCES_AFTER: () => 'COLLECT', EXTRACT_A3RB_RENDERED: () => 'RENDER',
      isHostHardBlocked: () => ctx.hardBlocked.length > 0 && !ctx.bypassUp, noteHostHardBlock: (url) => ctx.hardBlocked.push(url),
      firewallSeenRecently: () => false, clearHostHardBlock: () => {}, looksLikeCfHardBlock: () => false, fetchArchiveHtml: async () => null,
      // Throttle helpers live outside the slice (behavior: check-host-throttle.cjs).
      awaitHostCooldown: async () => {}, retryAfterMs: () => 0, hostFrom: (u) => new URL(u).hostname,
      noteHostThrottle: (host) => ctx.throttled.push(host),
      PLAYBACK_UA: 'test', AbortSignal, setTimeout, console, URL, Map, Promise, Date,
      // The slice also carries the WARP bypass wiring (behavior: check-warp-bypass.cjs).
      bypassStarts: 0, bypassUp: false,
      createBypass: () => ({
        ensureIfRecentlyBlocked: async () => {},
        awaitForBlockedFetch: async () => { ctx.bypassStarts++; ctx.bypassUp = !!opts.bypassWorks; return !!opts.bypassWorks; },
        socksPortFor: () => null,
        noteConfirmedBlock: async () => {},
        stop: async () => {},
      }),
      generateWarpKeyPair: () => ({}), bypassPacScript: () => '', setProviderProxyResolver: () => {},
      app: { on: () => {}, getPath: () => '/tmp', isPackaged: false },
      safeStorage: { isEncryptionAvailable: () => false },
      path: require('node:path'), fs: { existsSync: () => false, promises: {}, mkdirSync: () => {} },
      __dirname: '/app/dist-electron/electron', process,
    };
    run(`${fn}\nglobalThis.extractVid3rb = extractVid3rb;`, ctx);
    return ctx;
  };

  const player = makePlayerContext();
  const result = await player.extractVid3rb('https://video.vid3rb.com/player/test#vid3rb=720');
  assert.equal(result.url, 'https://video.vid3rb.com/720.mp4');
  assert.ok(player.verifiedVidEdges.get(result.url) > Date.now(), 'discovery can reuse the first-byte probe');
  assert.equal(player.jobs.length, 1);
  assert.equal(player.jobs[0].url, 'https://video.vid3rb.com/player/test', 'fragment never reaches the browser');
  assert.equal(player.jobs[0].injectBefore, 'HOOK');
  assert.equal(player.probes[0].ua, 'EdgeWebView2/1.0', 'CDN redirect resolved with the UA the sources were minted for');
  // Same player again (e.g. list-build then play): one browser load total.
  await player.extractVid3rb('https://video.vid3rb.com/player/test#vid3rb=1080');
  assert.equal(player.jobs.length, 1, 'sources reused from cache');

  // A dead requested quality must fall through to the next candidate instead
  // of being handed to the player (mobile parity edge validation).
  const dead720 = makePlayerContext({ dead: (url) => /720\.mp4/.test(url) });
  const fallbackResult = await dead720.extractVid3rb('https://video.vid3rb.com/player/test#vid3rb=720');
  assert.equal(fallbackResult.url, 'https://video.vid3rb.com/1080.mp4', 'dead quality falls to the next validated edge');

  // Cached tokens gone stale: one fresh browser load, then play.
  const stale = makePlayerContext({ dead: (_url, ctx) => ctx.jobs.length < 2 });
  await stale.extractVid3rb('https://video.vid3rb.com/player/s#vid3rb=720');
  const staleResult = await stale.extractVid3rb('https://video.vid3rb.com/player/s#vid3rb=720');
  assert.equal(stale.jobs.length, 2, 'stale cache reloads once');
  assert.equal(staleResult.url, 'https://video.vid3rb.com/720.mp4');

  // A firewall page in the real browser is a confirmed ban.
  const banned = makePlayerContext({ reply: () => ({ error: 'source firewall block (cf-hard-block)' }) });
  assert.equal(await banned.extractVid3rb('https://video.vid3rb.com/player/b'), null);
  assert.deepEqual(banned.hardBlocked.slice(0, 1), ['https://video.vid3rb.com/player/b']);

  // Confirmed ban on the player: the WARP bypass starts and the load is
  // retried once through it.
  const viaWarp = makePlayerContext({
    bypassWorks: true,
    reply: (ctx) => (ctx.jobs.length === 1 ? { error: 'source firewall block (cf-hard-block)' } : browserReply),
  });
  const warpResult = await viaWarp.extractVid3rb('https://video.vid3rb.com/player/w#vid3rb=720');
  assert.equal(viaWarp.bypassStarts, 1, 'confirmed ban engages the bypass');
  assert.equal(viaWarp.jobs.length, 2, 'player reloaded through the tunnel');
  assert.equal(warpResult.url, 'https://video.vid3rb.com/720.mp4');
  // Bypass unavailable (e.g. WARP down): no endless retries.
  const noWarp = makePlayerContext({ reply: () => ({ error: 'source firewall block (cf-hard-block)' }) });
  assert.equal(await noWarp.extractVid3rb('https://video.vid3rb.com/player/n'), null);
  assert.ok(noWarp.jobs.length <= 2, 'at most one extra attempt');

  // The page's /sources call throttled (429): cooldown recorded for the host.
  const throttled = makePlayerContext({ reply: () => ({ error: 'vid3rb turnstile rejected (429)', status: 429, retryAfter: '5' }) });
  assert.equal(await throttled.extractVid3rb('https://video.vid3rb.com/player/t'), null);
  assert.ok(throttled.throttled.includes('video.vid3rb.com'), '429 from /sources records a host cooldown');

  // Source-edge resolution: Google's answer for anime4up/anime3rb is the parked
  // black-hole anycast (188.114.96/97.x); Cloudflare's is the reachable edge.
  // The resolver must probe Cloudflare's answers first, step over a black-holed
  // candidate, and never waste a probe on the parked IP while a real edge answers.
  const edgeFn = main.match(/let sourceEdgeIpsPromise[\s\S]*?(?=\/\/ Pull the real \.mp4 URL)/)?.[0];
  assert.ok(edgeFn, 'Source edge resolver found');
  const { EventEmitter } = require('node:events');
  const probes = [];
  const edgeContext = {
    isIP, AbortSignal, Promise, Set, URL, Buffer, Math, console, setTimeout, clearTimeout,
    // anime4up mirror helpers live outside the extracted slice.
    isUp4Host: (host) => /anime4up/.test(host), noteUp4Mirror: () => {},
    fetch: async (url) => ({
      json: async () => (url.includes('cloudflare')
        ? { Answer: [{ data: '172.67.201.154' }, { data: '104.21.44.172' }] }
        : { Answer: [{ data: '188.114.96.7' }] }),
    }),
    https: {
      get: (url, opts, cb) => {
        let ip = null;
        if (opts.lookup) opts.lookup('host', {}, (_e, addr) => { ip = addr; });
        probes.push(ip);
        const req = new EventEmitter();
        req.destroy = () => req.emit('error', new Error('socket hang up'));
        if (ip === '104.21.44.172') {
          setImmediate(() => {
            const res = new EventEmitter();
            res.statusCode = 200;
            cb(res);
            res.emit('data', Buffer.from('EDGE-OK'));
            res.emit('end');
          });
        } else {
          setTimeout(() => req.emit('timeout'), 5);
        }
        return req;
      },
    },
  };
  run(`${edgeFn}\nglobalThis.fetchSourceViaWorkingEdge = fetchSourceViaWorkingEdge;`, edgeContext);
  const edgeBody = await edgeContext.fetchSourceViaWorkingEdge('https://w1.anime4up.rest/episode/', {}, 5000);
  assert.equal(edgeBody, 'EDGE-OK', 'reachable edge serves the request');
  assert.deepEqual(probes, ['172.67.201.154', '104.21.44.172'], 'Cloudflare answers probed first, parked IP never touched');
  // Self-calibration: the edge that answered goes to the front of the list.
  await edgeContext.fetchSourceViaWorkingEdge('https://w1.anime4up.rest/episode/', {}, 5000);
  assert.deepEqual(probes.slice(2), ['104.21.44.172'], 'working edge remembered');

  // All candidates black-holed: the hedged probe must settle null (not hang)
  // so the caller can fall back to the normal fetch path. Regression guard —
  // an earlier hedge only resolved on success and deadlocked this case.
  const deadProbes = [];
  const deadContext = {
    isIP, AbortSignal, Promise, Set, URL, Buffer, Math, console, setTimeout, clearTimeout,
    fetch: async () => ({ json: async () => ({ Answer: [{ data: '188.114.96.7' }] }) }),
    https: {
      get: (url, opts, cb) => {
        let ip = null;
        if (opts.lookup) opts.lookup('host', {}, (_e, addr) => { ip = addr; });
        deadProbes.push(ip);
        const req = new EventEmitter();
        req.destroy = () => req.emit('error', new Error('socket hang up'));
        setTimeout(() => req.emit('timeout'), 5);
        return req;
      },
    },
  };
  run(`${edgeFn}\nglobalThis.fetchSourceViaWorkingEdge = fetchSourceViaWorkingEdge;`, deadContext);
  const deadResult = await Promise.race([
    deadContext.fetchSourceViaWorkingEdge('https://w1.anime4up.rest/episode/', {}, 5000),
    new Promise((resolve) => setTimeout(() => resolve('HUNG'), 3000)),
  ]);
  assert.equal(deadResult, null, 'all-black-holed candidates settle null instead of hanging');
  console.log('PASS Anime3rb request spacing, vid3rb browser sources, and source-edge probing');
})().catch((error) => { console.error(error); process.exitCode = 1; });
