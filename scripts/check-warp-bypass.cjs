// Automatic anime3rb bypass (wireproxy + Cloudflare WARP), mobile parity:
// engages only after a confirmed ban, routes only anime3rb hosts, silent.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compile = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const globals = { require, URL, AbortSignal, Buffer, JSON, Date, Math, Number, Promise, Error };
const warp = {};
vm.runInNewContext(compile('electron/warp.ts'), { ...globals, exports: warp });
const bypassMod = {};
vm.runInNewContext(compile('electron/bypass.ts'), {
  ...globals, exports: bypassMod,
  require: (id) => (id === './warp' ? warp : require(id)),
});

const reg = {
  id: 'dev', token: 'tok',
  config: { peers: [{ public_key: 'PEER=', endpoint: { v4: '162.159.192.7:0' } }], interface: { addresses: { v4: '172.16.0.2', v6: '2606::2' } } },
};

function harness(opts = {}) {
  let clock = 1_000_000_000;
  const store = { state: opts.state ? { ...opts.state } : null, warp: null };
  const calls = { register: 0, spawn: [], kill: 0, routing: [], cleared: [], probes: 0 };
  let exitProc = () => {};
  const deps = {
    binary: opts.noBinary ? null : 'C:/app/warp-proxy/wireproxy.exe',
    generateKeyPair: () => ({ publicKey: 'PUB=', privateKey: 'PRIV=' }),
    fetcher: async (url, init) => {
      if (url.includes('cloudflareclient.com')) {
        calls.register++;
        if (opts.registerFailures && calls.register <= opts.registerFailures) return new Response('busy', { status: 503 });
        assert.ok(!String(init.body).includes('PRIV='), 'private key must never be sent');
        return new Response(JSON.stringify(reg));
      }
      if (url.endsWith('/metrics')) {
        const ep = calls.spawn.at(-1)?.endpoint;
        const ok = opts.handshake === false ? false : opts.handshakeFor ? opts.handshakeFor(ep) : true;
        return new Response(ok ? 'public_key=x\nlast_handshake_time_sec=1712796899\n' : 'last_handshake_time_sec=0\n');
      }
      throw new Error('unexpected ' + url);
    },
    readState: async () => store.state,
    writeState: async (s) => { store.state = s; },
    readWarp: async () => store.warp,
    writeWarp: async (j) => { store.warp = j; },
    freePort: (() => { let p = 40000; return async () => ++p; })(),
    probeSocks: async () => {
      calls.probes++;
      const ep = calls.spawn.at(-1)?.endpoint;
      return opts.probeFor ? opts.probeFor(ep, calls.probes) : true;
    },
    spawnProxy: (config, infoPort) => {
      if (opts.spawnThrows) throw new Error('ENOENT');
      calls.spawn.push({ config, infoPort, endpoint: config.match(/^Endpoint = (.+)$/m)?.[1] });
      let resolveExit;
      const exited = new Promise((r) => { resolveExit = r; });
      exitProc = resolveExit;
      return { kill: () => { calls.kill++; resolveExit(); }, exited };
    },
    applyRouting: async (port) => { calls.routing.push(port); },
    clearBlocks: (h) => calls.cleared.push(h),
    now: () => clock,
    // Handshake polling (400ms) elapses instantly; the 15s ensure timeout never fires.
    sleep: (ms) => (ms >= 10_000 ? new Promise(() => {}) : (clock += ms, Promise.resolve())),
  };
  return { b: bypassMod.createBypass(deps), calls, store, advance: (ms) => { clock += ms; }, exitProc: () => exitProc() };
}

(async () => {
  // Pure helpers.
  assert.ok(bypassMod.isBypassHost('anime3rb.com') && bypassMod.isBypassHost('images.anime3rb.com') && bypassMod.isBypassHost('video.vid3rb.com'));
  assert.ok(!bypassMod.isBypassHost('witanime.site') && !bypassMod.isBypassHost('files-5.vid3rb.com'), 'other sources and the video CDN stay off the tunnel');
  assert.equal(bypassMod.handshakeFromMetrics('a=1\nlast_handshake_time_sec=0\nlast_handshake_time_sec=1712\n'), 1712);
  const pac = bypassMod.bypassPacScript(41001, 39000);
  const FindProxyForURL = new Function('dnsDomainIs', 'isPlainHostName', 'shExpMatch',
    `${pac}; return FindProxyForURL;`)(
    (h, d) => h.endsWith(d), (h) => !h.includes('.'), (h, p) => new RegExp('^' + p.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$').test(h));
  assert.equal(FindProxyForURL('https://anime3rb.com/', 'anime3rb.com'), 'SOCKS5 127.0.0.1:41001');
  assert.equal(FindProxyForURL('https://images.anime3rb.com/', 'images.anime3rb.com'), 'SOCKS5 127.0.0.1:41001');
  assert.equal(FindProxyForURL('https://video.vid3rb.com/', 'video.vid3rb.com'), 'SOCKS5 127.0.0.1:41001');
  assert.equal(FindProxyForURL('https://files-5.vid3rb.com/', 'files-5.vid3rb.com'), 'PROXY 127.0.0.1:39000', 'video files keep the edge tunnel');
  assert.equal(FindProxyForURL('https://witanime.site/', 'witanime.site'), 'PROXY 127.0.0.1:39000');
  assert.equal(FindProxyForURL('http://127.0.0.1:5000/x', '127.0.0.1'), 'DIRECT');
  assert.equal(FindProxyForURL('http://example.com/', 'example.com'), 'DIRECT');

  // WARP: keys, registration, config text.
  const keys = warp.generateWarpKeyPair();
  assert.equal(Buffer.from(keys.privateKey, 'base64').length, 32);
  assert.equal(Buffer.from(keys.publicKey, 'base64').length, 32);
  assert.equal(warp.normalizeWarpEndpoint('162.159.192.7:0'), '162.159.192.7:2408');
  assert.equal(warp.normalizeWarpEndpoint('engage.cloudflareclient.com:2408'), warp.WARP_DEFAULT_ENDPOINT);
  let attempts = 0;
  const flaky = async () => (++attempts === 1 ? new Response('gone', { status: 410 }) : new Response(JSON.stringify(reg)));
  const instant = async () => {};
  assert.equal((await warp.registerWarp(keys, flaky, instant)).endpoint, '162.159.192.7:2408', 'a failed attempt is retried');
  assert.equal(attempts, 2);
  let tries = 0;
  assert.equal(await warp.registerWarp(keys, async () => { tries++; throw new Error('offline'); }, instant), null);
  assert.equal(tries, 4, 'each API version gets a retry');
  const conf = warp.wireproxyConfig(warp.parseWarpRegistration(reg, { publicKey: 'P', privateKey: 'K' }), 41001);
  assert.match(conf, /Address = 172\.16\.0\.2\/32, 2606::2\/128/);
  assert.match(conf, /\[Socks5\]\nBindAddress = 127\.0\.0\.1:41001/);
  assert.match(conf, /Endpoint = 162\.159\.192\.7:2408/);
  assert.match(conf, /DNS = 1\.1\.1\.1, 1\.0\.0\.1/);
  const regCfg = warp.parseWarpRegistration(reg, { publicKey: 'P', privateKey: 'K' });
  assert.equal(JSON.stringify(warp.warpEndpointCandidates(regCfg, null)), JSON.stringify(['188.114.98.224:2408', '162.159.192.7:2408', '162.159.192.1:2408', '162.159.192.1:500']));
  assert.equal(warp.warpEndpointCandidates(regCfg, '162.159.192.1:500')[0], '162.159.192.1:500', 'last good endpoint leads');
  assert.ok(!warp.warpEndpointCandidates(regCfg, 'bogus').includes('bogus'));

  // 1) No bundled binary: inert.
  { const h = harness({ noBinary: true }); assert.equal(await h.b.awaitForBlockedFetch(), false); assert.equal(h.b.snapshot().state, 'unsupported'); }

  // 2) Never banned → nothing starts; other sources never trigger it.
  {
    const h = harness();
    assert.equal(await h.b.getMode(), 'on', 'automatic by default');
    await h.b.ensureIfRecentlyBlocked();
    await h.b.noteConfirmedBlock('witanime.site');
    assert.equal(h.calls.spawn.length, 0);
    assert.equal(h.calls.routing.length, 0, 'routing untouched for users who were never banned');
  }

  // 3) Confirmed ban → silent start: register, spawn, route, clear blocks.
  {
    const h = harness();
    assert.equal(await h.b.awaitForBlockedFetch(), true);
    const snap = h.b.snapshot();
    assert.equal(snap.state, 'on');
    assert.equal(h.calls.register, 1);
    assert.match(h.calls.spawn[0].config, /PrivateKey = PRIV=/);
    assert.match(h.calls.spawn[0].config, new RegExp(`BindAddress = 127\\.0\\.0\\.1:${snap.socksPort}`));
    assert.deepEqual(h.calls.routing, [snap.socksPort]);
    assert.deepEqual([...h.calls.cleared].sort(), ['anime3rb.com', 'video.vid3rb.com']);
    assert.equal(h.b.socksPortFor('https://anime3rb.com/titles/x'), snap.socksPort);
    assert.equal(h.b.socksPortFor('https://witanime.site/'), null);
    assert.ok(JSON.parse(h.store.warp).privateKey === 'PRIV=', 'registration persisted');
  }

  // 4) A ban noticed anywhere (e.g. vid3rb player) starts it too.
  { const h = harness(); await h.b.noteConfirmedBlock('video.vid3rb.com'); await h.b.start(); assert.equal(h.b.snapshot().state, 'on'); }

  // 5) Mode off is respected; turning it back on clears a cooldown.
  {
    const off = harness({ state: { mode: 'off' } });
    await off.b.noteConfirmedBlock('anime3rb.com');
    assert.equal(await off.b.awaitForBlockedFetch(), false);
    assert.equal(off.calls.spawn.length, 0);
    const failed = harness({ handshake: false });
    await failed.b.start();
    assert.equal(await failed.b.awaitForBlockedFetch(), false, 'cooldown after a failure');
    await failed.b.setMode('on');
    assert.equal(failed.b.snapshot().mode, 'on');
  }

  // 6) Recently banned → re-armed; ban older than 24h → not.
  {
    const recent = harness({ state: { lastBlockAt: 1_000_000_000 - 60_000 } });
    await recent.b.ensureIfRecentlyBlocked();
    assert.equal(recent.b.snapshot().state, 'on');
    const old = harness({ state: { lastBlockAt: 1_000_000_000 - 25 * 3600_000 } });
    await old.b.ensureIfRecentlyBlocked();
    assert.equal(old.calls.spawn.length, 0, 'after 24h the app tries without the tunnel again');
  }

  // 7) No handshake / spawn failure → torn down, routing restored.
  {
    const h = harness({ handshake: false });
    assert.equal(await h.b.start(), false);
    assert.equal(h.b.snapshot().reason, 'no-handshake');
    assert.ok(h.calls.kill >= 1, 'dead tunnel process is killed');
    assert.equal(h.calls.routing.at(-1), null);
    const s = harness({ spawnThrows: true });
    assert.equal(await s.b.start(), false);
    assert.equal(s.b.snapshot().reason, 'spawn');
  }

  // 8) Banned again through WARP → give up (routing restored, no loop).
  {
    const h = harness();
    await h.b.start();
    await h.b.noteConfirmedBlock('anime3rb.com');
    assert.equal(h.b.snapshot().state, 'failed');
    assert.equal(h.b.snapshot().reason, 'warp-blocked');
    assert.equal(h.calls.routing.at(-1), null);
    assert.equal(h.b.socksPortFor('https://anime3rb.com/'), null);
  }

  // 9) wireproxy dies while routing → normal routing restored immediately.
  {
    const h = harness();
    await h.b.start();
    h.exitProc();
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
    assert.equal(h.calls.routing.at(-1), null);
    assert.equal(h.b.socksPortFor('https://anime3rb.com/'), null);
    assert.equal(h.b.snapshot().state, 'idle');
  }

  // 10) Registration reused across starts.
  { const h = harness(); await h.b.start(); await h.b.stop(); await h.b.start(); assert.equal(h.calls.register, 1); assert.equal(h.calls.spawn.length, 2); }

  // 11) Endpoint fallback: first candidate handshakes but carries nothing.
  {
    const h = harness({ probeFor: (ep) => ep !== '188.114.98.224:2408' });
    assert.equal(await h.b.start(), true);
    assert.deepEqual(h.calls.spawn.map((s) => s.endpoint), ['188.114.98.224:2408', '162.159.192.7:2408']);
    assert.equal(h.b.snapshot().endpoint, '162.159.192.7:2408');
    assert.equal(h.calls.kill, 1, 'the dead candidate is killed');
    assert.equal(h.store.state.goodEndpoint, '162.159.192.7:2408', 'working endpoint remembered');
    await h.b.stop();
    await h.b.start();
    assert.equal(h.calls.spawn.at(-1).endpoint, '162.159.192.7:2408', 'next start leads with it');
  }
  // 12) Probe retried before giving up on an endpoint (first connections can fail).
  { const h = harness({ probeFor: (_ep, n) => n >= 2 }); assert.equal(await h.b.start(), true); assert.equal(h.calls.spawn.length, 1); }
  // 13) No endpoint carries traffic → no-traffic, never routed through a dead tunnel.
  {
    const h = harness({ probeFor: () => false });
    assert.equal(await h.b.start(), false);
    assert.equal(h.b.snapshot().reason, 'no-traffic');
    assert.equal(h.calls.spawn.length, 3, 'at most three endpoints tried');
    assert.ok(!h.calls.routing.some((p) => p != null));
  }
  // 14) A registration hiccup is absorbed by the retry.
  { const h = harness({ registerFailures: 1 }); assert.equal(await h.b.start(), true); assert.equal(h.calls.register, 2); }

  console.log('warp bypass checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
