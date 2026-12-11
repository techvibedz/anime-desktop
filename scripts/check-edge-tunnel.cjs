// Edge tunnel: a black-holed address must not stall a reachable one, and
// CONNECT must pipe bytes end to end.
const assert = require('node:assert/strict');
const net = require('node:net');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync('electron/edgeTunnel.ts', 'utf8');
const tunnel = {};
vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true } }).outputText,
  { exports: tunnel, require, setTimeout, clearTimeout, URL, AbortSignal, fetch, Date, Error, Promise, Number });

(async () => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  const port = echo.address().port;

  // A connect that never answers (TEST-NET-1 is unroutable) must be hedged past.
  const started = Date.now();
  const socket = await tunnel.connectHost('example.test', port, [Promise.resolve(['192.0.2.1']), Promise.resolve(['127.0.0.1'])]);
  assert.ok(Date.now() - started < 2000, 'black-holed edge did not stall the reachable one');
  assert.equal(socket.remoteAddress, '127.0.0.1');
  socket.destroy();

  // The last good address is tried first next time.
  const again = Date.now();
  (await tunnel.connectHost('example.test', port, [Promise.resolve(['192.0.2.1', '127.0.0.1'])])).destroy();
  assert.ok(Date.now() - again < 250, 'remembered good edge is tried first');

  await assert.rejects(tunnel.connectHost('nothing.test', port, [Promise.resolve([])]), /no reachable address/);

  // Cloudflare detection drives the edge fallback.
  for (const ip of ['188.114.96.5', '104.21.30.130', '172.67.172.239', '162.159.128.1', '2a06:98c1:3121::5']) assert.ok(tunnel.isCloudflareIp(ip), ip);
  for (const ip of ['127.0.0.1', '8.8.8.8', '192.0.2.1', '104.15.255.255']) assert.ok(!tunnel.isCloudflareIp(ip), ip);

  // CONNECT through the tunnel reaches the echo server.
  const tunnelPort = await tunnel.startEdgeTunnel();
  const reply = await new Promise((resolve, reject) => {
    const c = net.connect(tunnelPort, '127.0.0.1', () => c.write(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`));
    let buf = '';
    c.on('data', (d) => {
      buf += d;
      if (buf.includes('\r\n\r\n') && !buf.includes('ping')) c.write('ping');
      if (buf.endsWith('ping')) { c.destroy(); resolve(buf); }
    });
    c.on('error', reject);
  });
  assert.match(reply, /^HTTP\/1\.1 200/);
  echo.close();

  // Slow-lane retirement. A server answers each 'GET <ms>' with 1MB paced
  // over <ms>. A fast lane sets the host's best; a later lane far slower than
  // it is closed at the NEXT request (not mid-response), so the client resends
  // on a fresh connection.
  const pacer = net.createServer((s) => {
    s.on('data', (d) => {
      const m = /GET (\d+)/.exec(String(d));
      if (!m) return;
      const ms = Number(m[1]);
      const parts = 16, size = 64 * 1024;
      for (let i = 0; i < parts; i++) setTimeout(() => { if (!s.destroyed) s.write(Buffer.alloc(size, 1)); }, (ms / parts) * (i + 1));
    });
    s.on('error', () => {});
  });
  await new Promise((r) => pacer.listen(0, '127.0.0.1', r));
  const pport = pacer.address().port;
  const openTunnel = () => new Promise((resolve, reject) => {
    const c = net.connect(tunnelPort, '127.0.0.1', () => c.write(`CONNECT 127.0.0.1:${pport} HTTP/1.1\r\n\r\n`));
    c.once('data', (d) => (/^HTTP\/1\.1 200/.test(String(d)) ? resolve(c) : reject(new Error(String(d)))));
    c.on('error', () => {});
  });
  const fetchOver = (c, ms) => new Promise((resolve) => {
    let got = 0;
    const on = (d) => { got += d.length; if (got >= 1024 * 1024) { c.off('data', on); resolve(got); } };
    c.on('data', on);
    c.write(`GET ${ms} `.padEnd(200, 'x')); // a request-sized TLS record
  });
  const closedOnNext = async (c) => {
    await new Promise((r) => setTimeout(r, 5)); // back-to-back, like a browser
    const closed = new Promise((r) => { c.once('close', () => r(true)); setTimeout(() => r(false), 800); });
    c.write('GET 100 '.padEnd(200, 'x'));
    return closed;
  };
  assert.equal(typeof tunnel.laneIsSlow, 'function');
  const fast = await openTunnel();
  await fetchOver(fast, 500);   // ~2MB/s
  assert.equal(await closedOnNext(fast), false, 'a fast lane is kept');
  fast.destroy();
  const slowLane = await openTunnel();
  await fetchOver(slowLane, 3000); // ~350KB/s, far below the best lane
  // Flow-control-sized writes (HTTP/2 WINDOW_UPDATE) never retire mid-response.
  slowLane.write('x'.repeat(40));
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(slowLane.destroyed, false, 'small control writes pass through');
  assert.equal(await closedOnNext(slowLane), true, 'a slow lane is retired at the next request');
  assert.ok(tunnel.laneBest('127.0.0.1') > 1.5 * 1048576, 'best lane remembered');
  pacer.close();
  echo.close();
  console.log('PASS edge tunnel: hedged connect past black-holed edge, good-edge memory, Cloudflare detection, CONNECT piping, slow-lane retirement at request boundaries');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
