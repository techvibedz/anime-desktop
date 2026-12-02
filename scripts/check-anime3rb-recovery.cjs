// anime3rb recovery (mobile 4.3.0/4.3.1 parity): vid3rb now serves qualities
// only from /player/<id>/sources after the page's own Turnstile check, anime3rb
// pages get a browser retry after a firewall page, and the Wayback fallback.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const compile = (file) => ts.transpileModule(fs.readFileSync(file, 'utf8'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const scripts = {};
vm.runInNewContext(compile('shared/scrape-scripts.ts'), { exports: scripts, require, JSON });
const archive = {};
vm.runInNewContext(compile('electron/a3rbArchive.ts'), { exports: archive, require, AbortSignal, encodeURIComponent, Date, Map, JSON });

function page(opts = {}) {
  class FakeXHR {
    constructor() { this.status = 0; this.responseText = ''; this.handlers = []; }
    open() {}
    send() {}
    addEventListener(ev, fn) { if (ev === 'load') this.handlers.push(fn); }
    finish(status, text) { this.status = status; this.responseText = text; this.handlers.forEach((h) => h()); }
  }
  class FakeMedia { constructor() { this.muted = false; this.paused = false; } pause() { this.paused = true; } play() { return 'REAL_PLAY'; } }
  const ctx = {
    XMLHttpRequest: FakeXHR, HTMLMediaElement: FakeMedia, Promise, Date, JSON, String, setTimeout,
    navigator: { userAgent: 'EdgeWebView2/1.0' },
    getComputedStyle: () => ({ display: opts.captchaDisplay || 'none' }),
    document: {
      title: opts.title || '[Anime3rb.com] Show - 1',
      readyState: 'complete',
      body: { innerText: opts.body || '' },
      documentElement: { outerHTML: opts.html || '<html><script>var video_sources = [];</script></html>' },
      querySelector: (sel) => (sel === '.captcha-wrapper' ? {} : null),
    },
  };
  ctx.window = ctx;
  ctx.top = opts.iframe ? {} : ctx;
  vm.createContext(ctx);
  vm.runInContext(scripts.HOOK_VID3RB_SOURCES_BEFORE, ctx);
  return {
    ctx,
    xhr(url) { const x = new ctx.XMLHttpRequest(); x.open('GET', url); x.send(); return x; },
    collect(ms = 6000) { return vm.runInContext(scripts.COLLECT_VID3RB_SOURCES_AFTER(ms), ctx); },
    render(ms = 3000) { return vm.runInContext(scripts.EXTRACT_A3RB_RENDERED(ms), ctx); },
  };
}

const reply = [
  { src: 'https://video.vid3rb.com/video/a?token=t1&expires=9', label: '1080p', res: '1080' },
  { src: 'https://video.vid3rb.com/video/b?token=t2&expires=9', label: '720p', res: '720' },
  { src: 'https://video.vid3rb.com/video/c?token=t3&expires=9', label: '480p', res: '480' },
  { src: '', label: '4K', res: '2160', premium: true },
];
const SOURCES = 'https://video.vid3rb.com/player/abc/sources?token=t&expires=9&cf_token=T&cf_token_type=invisible';

(async () => {
  // The page's own /sources reply is captured, with the browser's UA.
  {
    const p = page();
    p.xhr(SOURCES).finish(200, JSON.stringify(reply));
    const r = await p.collect();
    assert.equal(r.ua, 'EdgeWebView2/1.0');
    assert.deepEqual(r.sources.map((s) => s.res), ['1080', '720', '480', '2160']);
  }
  // Reply arriving after the collector started is still picked up.
  {
    const p = page();
    const pending = p.collect();
    setTimeout(() => p.xhr(SOURCES).finish(200, JSON.stringify(reply)), 300);
    assert.equal((await pending).sources.length, 4);
  }
  // Unrelated XHRs are ignored (collector times out instead of misreporting).
  {
    const p = page();
    p.xhr('https://video.vid3rb.com/analytics?e=1').finish(200, '[1,2,3]');
    assert.match((await p.collect(5000)).error, /timed out/);
  }
  // Rejected token / firewall page / visible checkbox fail fast with a reason.
  {
    const p = page();
    p.xhr(SOURCES).finish(422, '{}');
    assert.match((await p.collect()).error, /turnstile rejected \(422\)/);
    assert.match((await page({ title: 'Attention Required! | Cloudflare', body: 'Sorry, you have been blocked' }).collect()).error, /cf-hard-block/);
    const started = Date.now();
    assert.match((await page({ captchaDisplay: 'flex' }).collect()).error, /needs interaction/);
    assert.ok(Date.now() - started < 4000, 'visible challenge fails fast');
  }
  // Legacy inline page still yields its HTML.
  {
    const inline = `<script>var video_sources = ${JSON.stringify(reply)};</script>`;
    const r = await page({ html: inline }).collect();
    assert.ok(r.html.includes('video_sources = [{'));
  }
  // Hidden player stays silent; the hook never installs inside Turnstile's iframe.
  {
    const p = page();
    const media = new p.ctx.HTMLMediaElement();
    assert.notEqual(media.play(), 'REAL_PLAY');
    assert.ok(media.muted && media.paused);
    const frame = page({ iframe: true });
    assert.equal(frame.ctx.__pfVid3rbHook, undefined, 'hook must stay out of sub-frames');
    assert.equal(new frame.ctx.HTMLMediaElement().play(), 'REAL_PLAY');
  }

  // anime3rb page render: firewall page answers at once, real page returns HTML.
  {
    const started = Date.now();
    assert.equal(JSON.stringify(await page({ title: 'Attention Required!', body: 'Sorry, you have been blocked' }).render()), '{"blocked":true}');
    assert.ok(Date.now() - started < 1000, 'firewall page must not wait out the timeout');
    const r = await page({ html: '<html><a href="/titles/one-piece">x</a> anime3rb</html>' }).render();
    assert.ok(r.html.includes('/titles/one-piece'));
    assert.equal(JSON.stringify(await page({ title: 'Just a moment...', html: '<html></html>' }).render(3000)), '{"html":null}');
  }

  // Wayback: raw id_ capture, 200-only, cached, validated.
  {
    assert.equal(archive.rawSnapshotUrl('https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/x'),
      'https://web.archive.org/web/20250101120000id_/https://anime3rb.com/titles/x');
    let calls = 0;
    const fetcher = async (url) => {
      calls++;
      if (url.startsWith('https://archive.org/wayback/available')) {
        const status = url.includes('blocked') ? '403' : '200';
        return new Response(JSON.stringify({ archived_snapshots: { closest: { available: true, status, url: 'https://web.archive.org/web/20250101120000/https://anime3rb.com/titles/x' } } }));
      }
      assert.ok(url.includes('id_/'), 'page fetch must use the raw capture');
      return new Response('<html>anime3rb /titles/x</html>');
    };
    const ok = (h) => /anime3rb/.test(h);
    assert.ok((await archive.fetchArchiveHtml('https://anime3rb.com/titles/x', ok, fetcher)).includes('/titles/x'));
    const before = calls;
    await archive.fetchArchiveHtml('https://anime3rb.com/titles/x', ok, fetcher);
    assert.equal(calls, before, 'cached page must not refetch');
    assert.equal(await archive.fetchArchiveHtml('https://anime3rb.com/titles/blocked', ok, fetcher), null, 'non-200 capture rejected');
    archive._resetArchive();
    assert.equal(await archive.fetchArchiveHtml('https://anime3rb.com/titles/x', () => false, fetcher), null, 'invalid body rejected');
  }

  console.log('anime3rb recovery checks passed');
})().catch((e) => { console.error(e); process.exit(1); });
