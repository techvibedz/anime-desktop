import http from "node:http";
import net from "node:net";
import dns from "node:dns/promises";

// Chromium connects to whatever its DoH resolver answers, and on some ISPs a
// subset of Cloudflare's anycast edges (seen: 188.114.96.5, 188.114.97.5,
// 188.114.97.7) black-hole — the connect hangs instead of failing, and both
// Cloudflare and Google DoH rotate into them. That randomly timed out
// mp4upload / anime4up / anime3rb / streamwish CDNs in extraction AND playback.
// HTTPS goes through this local CONNECT tunnel instead: it resolves via system
// DNS + both DoH providers and races the candidates (happy eyeballs), so one
// dead edge never decides the request. TLS stays end-to-end in Chromium.

const DOH_JSON = ["https://dns.google/resolve", "https://cloudflare-dns.com/dns-query"];
const STAGGER_MS = 300;
const CONNECT_TIMEOUT_MS = 8000;
// ponytail: unbounded per-host maps; hosts seen per session are a few hundred.
const deadUntil = new Map<string, number>();
const lastGood = new Map<string, string>();
const resolved = new Map<string, { at: number; sources: Promise<string[]>[] }>();

// Cloudflare routes by SNI, so ANY reachable edge serves any proxied host.
// When every resolver answers only black-holed edges (the system resolver is
// ISP-blocked and both DoH providers rotate into the dead ones — seen for
// img.mangawy.org and w1.anime4up.rest), the tunnel also races edges that
// recently connected for other hosts plus a few seeds measured to work. A wrong
// edge can't serve the wrong site: TLS is still verified in Chromium.
const CF_RANGES = [
  "173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18",
  "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17",
  "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22",
].map((cidr) => {
  const [base, bits] = cidr.split("/");
  return { net: ipv4ToInt(base), mask: bits === "0" ? 0 : (~0 << (32 - Number(bits))) >>> 0 };
});
const CF_SEEDS = ["104.16.0.1", "104.18.0.1", "162.159.128.1", "188.114.96.12", "188.114.97.12"];
const goodCloudflare: string[] = [];

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((n, part) => ((n << 8) | Number(part)) >>> 0, 0);
}

export function isCloudflareIp(ip: string): boolean {
  if (net.isIPv4(ip)) {
    const n = ipv4ToInt(ip);
    return CF_RANGES.some((r) => ((n & r.mask) >>> 0) === r.net);
  }
  return /^2606:4700:|^2803:f800:|^2405:b500:|^2405:8100:|^2a06:98c1:|^2c0f:f248:/i.test(ip);
}

function cloudflareFallbacks(): string[] {
  return [...goodCloudflare, ...CF_SEEDS];
}

const capped = (p: Promise<string[]>, ms: number) =>
  Promise.race([p, new Promise<string[]>((r) => setTimeout(() => r([]), ms))]).catch(() => [] as string[]);

async function dohLookup(endpoint: string, host: string): Promise<string[]> {
  const res = await fetch(`${endpoint}?name=${encodeURIComponent(host)}&type=A`, {
    headers: { accept: "application/dns-json" },
    signal: AbortSignal.timeout(3000),
  });
  const json = (await res.json()) as { Answer?: { type: number; data: string }[] };
  return (json.Answer || []).filter((a) => a.type === 1 && net.isIP(a.data)).map((a) => a.data);
}

function sourcesFor(host: string): Promise<string[]>[] {
  if (net.isIP(host)) return [Promise.resolve([host])];
  const hit = resolved.get(host);
  if (hit && Date.now() - hit.at < 5 * 60_000) return hit.sources;
  const sources = [
    // Blocked names TIME OUT at the ISP resolver rather than NXDOMAIN.
    capped(dns.lookup(host, { all: true }).then((r) => r.map((a) => a.address)), 2500),
    ...DOH_JSON.map((endpoint) => capped(dohLookup(endpoint, host), 3500)),
  ];
  resolved.set(host, { at: Date.now(), sources });
  return sources;
}

export function connectHost(host: string, port: number, sources = sourcesFor(host)): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const tried = new Set<string>();
    const queue: string[] = [];
    const sockets = new Set<net.Socket>();
    let pending = sources.length;
    let stagger: ReturnType<typeof setTimeout> | null = null;
    let done = false;
    const finish = (error?: Error, socket?: net.Socket) => {
      if (done) return;
      done = true;
      if (stagger) clearTimeout(stagger);
      clearTimeout(overall);
      for (const s of sockets) if (s !== socket) s.destroy();
      if (socket) resolve(socket);
      else reject(error);
    };
    const maybeFail = () => {
      if (!pending && !queue.length && !sockets.size) finish(Error(`no reachable address for ${host}`));
    };
    const next = () => {
      if (stagger) { clearTimeout(stagger); stagger = null; }
      const ip = queue.shift();
      if (!ip || done) { maybeFail(); return; }
      const socket = net.connect({ host: ip, port });
      sockets.add(socket);
      const dead = () => {
        sockets.delete(socket);
        socket.destroy();
        deadUntil.set(ip, Date.now() + 10 * 60_000);
        if (!done) next();
      };
      socket.setTimeout(CONNECT_TIMEOUT_MS, dead);
      socket.once("error", dead);
      socket.once("connect", () => {
        socket.setTimeout(0);
        socket.removeListener("error", dead);
        lastGood.set(host, ip);
        deadUntil.delete(ip);
        if (net.isIPv4(ip) && isCloudflareIp(ip)) {
          const at = goodCloudflare.indexOf(ip);
          if (at >= 0) goodCloudflare.splice(at, 1);
          goodCloudflare.unshift(ip);
          goodCloudflare.length = Math.min(goodCloudflare.length, 4);
        }
        finish(undefined, socket);
      });
      if (queue.length) stagger = setTimeout(next, STAGGER_MS);
    };
    const fallback = new Set<string>();
    const rank = (ip: string) =>
      ip === lastGood.get(host) ? 0 : (deadUntil.get(ip) ?? 0) > Date.now() ? 3 : fallback.has(ip) ? 2 : 1;
    const add = (ips: string[]) => {
      for (const ip of ips) if (!tried.has(ip)) { tried.add(ip); queue.push(ip); }
      if (!fallback.size && ips.some(isCloudflareIp)) {
        for (const ip of cloudflareFallbacks()) if (!tried.has(ip)) { tried.add(ip); fallback.add(ip); queue.push(ip); }
      }
      queue.sort((a, b) => rank(a) - rank(b));
      if (!done && !stagger) next();
    };
    const overall = setTimeout(() => finish(Error(`connect timeout for ${host}`)), 15000);
    for (const source of sources) {
      source.then(add, () => {}).finally(() => { pending--; maybeFail(); });
    }
  });
}

export function resetEdgeTunnel(): void {
  hostBest.clear();
  explored.clear();
  deadUntil.clear();
  lastGood.clear();
  goodCloudflare.length = 0;
  resolved.clear();
}

// ── Slow-lane retirement ─────────────────────────────────────────────────────
// Measured 2026-12-11 on the user's ISP: six parallel connections to the SAME
// server at the SAME moment ran at 0.4, 0.6, 0.6, 1.9, 3.2 and 19.7 MB/s. The
// ISP spreads TCP flows (by source port) over routes of wildly different
// speed, so "a server is slow" is often just "this connection drew a slow
// lane". hls.js reuses one keep-alive tunnel for every segment, so a slow draw
// used to throttle the whole episode.
//
// Each tunnel times its downstream bursts (only while the client is reading,
// so read-ahead backpressure doesn't read as slowness). A tunnel clearly
// slower than the best lane seen for its host is retired at the next request
// boundary: the client's next request is refused on the reused socket, and
// Chromium transparently resends it on a fresh connection, which means a new
// lane. Nothing in flight is ever cut.
const BURST_GAP_MS = 250;
const MIN_BURST_BYTES = 384 << 10;
const MIN_BURST_MS = 400;
const LANE_MEMORY_MS = 3 * 60_000;
const SLOW_VS_BEST = 0.45;          // retire below this fraction of the host's best lane
const EXPLORE_BELOW = 1.5 * 1048576; // with no better lane known, explore when under 1.5MB/s
const EXPLORE_BUDGET = 4;           // exploratory retirements per host per window
const EXPLORE_WINDOW_MS = 2 * 60_000;
const SAMPLE_BYTES = 1 << 20;       // judge a long download every ~1MB, not only at its end
const REQUEST_MIN_BYTES = 90;       // smallest client write that can be a new request

const hostBest = new Map<string, { rate: number; at: number }>();
const explored = new Map<string, number[]>();

/** Best recent lane throughput to this host (bytes/s), 0 when unknown. */
export function laneBest(host: string): number {
  const b = hostBest.get(host);
  return b && Date.now() - b.at < LANE_MEMORY_MS ? b.rate : 0;
}

function noteLane(host: string, rate: number): void {
  const b = hostBest.get(host);
  if (!b || Date.now() - b.at >= LANE_MEMORY_MS || rate >= b.rate) hostBest.set(host, { rate, at: Date.now() });
}

/** Should a tunnel whose burst ran at `rate` be swapped for a fresh lane? */
export function laneIsSlow(host: string, rate: number): boolean {
  const best = laneBest(host);
  if (best > 0 && rate < best * SLOW_VS_BEST) return true;
  if (rate >= EXPLORE_BELOW) return false;
  // No better lane known yet: look for one, within a budget, so a host that is
  // slow on every lane doesn't pay a reconnect per request forever.
  const now = Date.now();
  const recent = (explored.get(host) || []).filter((t) => now - t < EXPLORE_WINDOW_MS);
  if (recent.length >= EXPLORE_BUDGET) { explored.set(host, recent); return false; }
  recent.push(now);
  explored.set(host, recent);
  return true;
}

function forward(host: string, client: net.Socket, upstream: net.Socket): void {
  let lastDown = 0;
  let markAt = 0;          // start of the current measuring window
  let markBytes = 0;
  let pausedAt = 0;        // client not reading: that time is not the lane's fault
  let retire = false;
  const measure = (now: number, final: boolean) => {
    if (!markAt) return;
    const ms = lastDown - markAt;
    if (markBytes >= MIN_BURST_BYTES && ms >= MIN_BURST_MS && (final || markBytes >= SAMPLE_BYTES)) {
      const rate = markBytes / (ms / 1000);
      noteLane(host, rate);
      if (!retire && laneIsSlow(host, rate)) retire = true;
      markAt = final ? 0 : now;
      markBytes = 0;
    } else if (final) {
      markAt = 0; markBytes = 0;
    }
  };
  upstream.on("data", (chunk: Buffer) => {
    const now = Date.now();
    if (markAt && now - lastDown > BURST_GAP_MS) measure(now, true);
    if (!markAt) markAt = now;
    markBytes += chunk.length;
    lastDown = now;
    measure(now, false);
    if (!client.write(chunk)) {
      upstream.pause();
      pausedAt = Date.now();
    }
  });
  client.on("drain", () => {
    if (pausedAt) {
      // Slide the window past the pause so it neither ends the burst nor
      // counts as slow time.
      const paused = Date.now() - pausedAt;
      pausedAt = 0;
      if (markAt) { markAt += paused; lastDown += paused; }
    }
    upstream.resume();
  });
  client.on("data", (chunk: Buffer) => {
    // A retired lane and the client starts a new request: refuse it. Chromium
    // resends a request that failed on a reused socket before any reply, on a
    // new connection (= a new lane). A request is a TLS record of 100+ bytes;
    // the only mid-response client writes (HTTP/2 WINDOW_UPDATE / PING / SETTINGS
    // acks) are records under ~60 bytes, and HTTP/1.1 never writes mid-response.
    if (retire && !pausedAt && lastDown && chunk.length >= REQUEST_MIN_BYTES) {
      client.destroy();
      upstream.destroy();
      return;
    }
    if (!upstream.write(chunk)) {
      client.pause();
      upstream.once("drain", () => client.resume());
    }
  });
  upstream.on("end", () => { measure(Date.now(), true); client.end(); });
  client.on("end", () => upstream.end());
}

export async function startEdgeTunnel(): Promise<number> {
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on("connect", (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    client.on("error", () => {});
    let target: URL;
    try { target = new URL(`http://${req.url}`); } catch { client.destroy(); return; }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    connectHost(host, Number(target.port) || 443).then((upstream) => {
      if (client.destroyed) { upstream.destroy(); return; }
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.setNoDelay(true);
      upstream.on("error", () => client.destroy());
      upstream.on("close", () => client.destroy());
      client.on("close", () => upstream.destroy());
      forward(host, client, upstream);
    }, () => client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n"));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}
