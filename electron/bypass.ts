import {
  isUsableWarpConfig,
  registerWarp,
  warpEndpointCandidates,
  wireproxyConfig,
  type WarpConfig,
  type WarpKeyPair,
} from "./warp";

// Automatic anime3rb bypass (mobile lib/net/bypass.ts parity), desktop flavour.
//
// Engaged ONLY after a confirmed ban — noteHostHardBlock fires solely when the
// provider browser (a real browser) was refused. Users who can reach the site
// never start it. When engaged it runs wireproxy (userspace WireGuard, no VPN
// adapter, no admin rights, no dialog) against a Cloudflare WARP device and
// routes just the anime3rb hosts through its local SOCKS5 port; everything
// else keeps the normal network. Fully silent.
//
// Modes (persisted): "on" (default) or "off" (user disabled it in Settings).

export const BYPASS_HOSTS = ["anime3rb.com", "video.vid3rb.com"] as const;

export type BypassMode = "on" | "off";
export type BypassState = "unsupported" | "idle" | "starting" | "on" | "failed";
export type BypassFailure = "register" | "spawn" | "no-handshake" | "no-traffic" | "warp-blocked" | "error";

export type ProxyProcess = { kill(): void; exited: Promise<void> };
type SavedState = { mode?: string; lastBlockAt?: number; goodEndpoint?: string };
export type BypassDeps = {
  /** Path of the bundled wireproxy binary, or null when it isn't shipped. */
  binary: string | null;
  generateKeyPair(): WarpKeyPair;
  fetcher: typeof fetch;
  readState(): Promise<SavedState | null>;
  writeState(state: { mode: BypassMode; lastBlockAt: number; goodEndpoint?: string }): Promise<void>;
  readWarp(): Promise<string | null>;
  writeWarp(json: string): Promise<void>;
  freePort(): Promise<number>;
  /** Starts wireproxy with this config text; `infoPort` serves /metrics. */
  spawnProxy(config: string, infoPort: number): ProxyProcess;
  /** One SOCKS5 CONNECT through the tunnel (IP, then a hostname); true when both succeed. */
  probeSocks(socksPort: number): Promise<boolean>;
  /** Point the anime3rb hosts at this SOCKS5 port (null = normal routing). */
  applyRouting(socksPort: number | null): Promise<void>;
  clearBlocks(host: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
};

// A ban this recent re-arms the tunnel at the next anime3rb request; once it
// ages out the app tries without it again — "only when blocked".
const RECENT_BLOCK_MS = 24 * 60 * 60 * 1000;
// Measured: WARP's first handshake reply is sometimes lost; WireGuard retries
// at 5 s and completed at 6–7 s.
const HANDSHAKE_TIMEOUT_MS = 10_000;
// The first connections right after the handshake can fail; the probe both
// warms the tunnel and proves it carries traffic before anime3rb is routed.
const PROBE_ATTEMPTS = 3;
const PROBE_GAP_MS = 700;
const MAX_ENDPOINTS = 3;
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;
// A ban confirmed this soon after the tunnel came up means WARP is banned too.
const REBLOCK_WINDOW_MS = 2 * 60 * 1000;
const ENSURE_TIMEOUT_MS = 15_000;

export function isBypassHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === "anime3rb.com" || h.endsWith(".anime3rb.com") || h === "video.vid3rb.com";
}

/** wireproxy /metrics is `wg show` UAPI text; a handshake proves WARP answers. */
export function handshakeFromMetrics(text: string): number {
  let latest = 0;
  for (const m of text.matchAll(/last_handshake_time_sec=(\d+)/g)) latest = Math.max(latest, Number(m[1]));
  return latest;
}

/** PAC routing anime3rb hosts to the tunnel, other HTTPS to the edge tunnel. */
export function bypassPacScript(socksPort: number, edgePort: number | null): string {
  return [
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    `  if (host === "anime3rb.com" || dnsDomainIs(host, ".anime3rb.com") || host === "video.vid3rb.com") return "SOCKS5 127.0.0.1:${socksPort}";`,
    '  if (isPlainHostName(host) || host === "localhost" || shExpMatch(host, "127.*")) return "DIRECT";',
    edgePort ? `  if (url.substring(0, 6) === "https:") return "PROXY 127.0.0.1:${edgePort}";` : "",
    '  return "DIRECT";',
    "}",
  ].filter(Boolean).join("\n");
}

export function createBypass(deps: BypassDeps) {
  let loaded: Promise<void> | null = null;
  let mode: BypassMode = "on";
  let lastBlockAt = 0;
  let goodEndpoint: string | undefined;
  let state: BypassState = deps.binary ? "idle" : "unsupported";
  let reason: BypassFailure | undefined;
  let failedUntil = 0;
  let upAt = 0;
  let socksPort: number | null = null;
  let endpoint: string | null = null;
  let proc: ProxyProcess | null = null;
  let starting: Promise<boolean> | null = null;

  const load = () => (loaded ??= (async () => {
    try {
      const s = await deps.readState();
      if (s?.mode === "off") mode = "off";
      if (typeof s?.lastBlockAt === "number" && s.lastBlockAt > 0) lastBlockAt = s.lastBlockAt;
      if (typeof s?.goodEndpoint === "string") goodEndpoint = s.goodEndpoint;
    } catch { /* defaults */ }
  })());
  const save = () => deps.writeState({ mode, lastBlockAt, goodEndpoint }).catch(() => {});
  const recentlyBlocked = () => lastBlockAt > 0 && deps.now() - lastBlockAt < RECENT_BLOCK_MS;
  const coolingDown = () => deps.now() < failedUntil;

  function killProc(): void {
    const p = proc;
    proc = null;
    try { p?.kill(); } catch {}
  }

  async function teardown(): Promise<void> {
    killProc();
    socksPort = null;
    endpoint = null;
    await deps.applyRouting(null).catch(() => {});
  }

  async function fail(why: BypassFailure): Promise<false> {
    failedUntil = deps.now() + FAIL_COOLDOWN_MS;
    state = "failed";
    reason = why;
    await teardown();
    return false;
  }

  async function loadOrRegister(): Promise<WarpConfig | null> {
    try {
      const raw = await deps.readWarp();
      const parsed = raw ? JSON.parse(raw) : null;
      if (isUsableWarpConfig(parsed)) return parsed;
    } catch { /* re-register */ }
    const cfg = await registerWarp(deps.generateKeyPair(), deps.fetcher, deps.sleep);
    if (cfg) await deps.writeWarp(JSON.stringify(cfg)).catch(() => {});
    return cfg;
  }

  async function waitForHandshake(infoPort: number, exited: { done: boolean }): Promise<boolean> {
    const deadline = deps.now() + HANDSHAKE_TIMEOUT_MS;
    while (deps.now() < deadline && !exited.done) {
      try {
        const res = await deps.fetcher(`http://127.0.0.1:${infoPort}/metrics`, { signal: AbortSignal.timeout(1500) });
        if (res.ok && handshakeFromMetrics(await res.text()) > 0) return true;
      } catch { /* not listening yet */ }
      await deps.sleep(400);
    }
    return false;
  }

  /** Bring a tunnel up on one endpoint; leaves `proc` running on success. */
  async function tryEndpoint(cfg: WarpConfig, candidate: string): Promise<"ok" | "no-handshake" | "no-traffic" | "spawn"> {
    const port = await deps.freePort();
    const infoPort = await deps.freePort();
    let p: ProxyProcess;
    try {
      p = deps.spawnProxy(wireproxyConfig({ ...cfg, endpoint: candidate }, port), infoPort);
    } catch {
      return "spawn";
    }
    proc = p;
    const exited = { done: false };
    void p.exited.then(async () => {
      exited.done = true;
      // Proxy died while routing to it: restore normal routing at once.
      if (proc === p && state === "on") {
        await teardown();
        state = "idle";
      }
    });
    if (!(await waitForHandshake(infoPort, exited))) {
      killProc();
      return exited.done ? "spawn" : "no-handshake";
    }
    for (let i = 0; i < PROBE_ATTEMPTS; i++) {
      if (i > 0) await deps.sleep(PROBE_GAP_MS);
      if (await deps.probeSocks(port).catch(() => false)) {
        socksPort = port;
        endpoint = candidate;
        return "ok";
      }
    }
    killProc();
    return "no-traffic";
  }

  function start(): Promise<boolean> {
    if (!deps.binary) return Promise.resolve(false);
    if (state === "on") return Promise.resolve(true);
    return (starting ??= (async () => {
      state = "starting";
      reason = undefined;
      try {
        await load();
        const cfg = await loadOrRegister();
        if (!cfg) return fail("register");
        let worst: BypassFailure = "no-handshake";
        for (const candidate of warpEndpointCandidates(cfg, goodEndpoint).slice(0, MAX_ENDPOINTS)) {
          const outcome = await tryEndpoint(cfg, candidate);
          if (outcome === "ok") {
            goodEndpoint = candidate;
            void save();
            await deps.applyRouting(socksPort);
            upAt = deps.now();
            // Hosts the live paths gave up on are worth retrying right away.
            for (const host of BYPASS_HOSTS) deps.clearBlocks(host);
            state = "on";
            return true;
          }
          if (outcome === "no-traffic" || (outcome === "spawn" && worst === "no-handshake")) worst = outcome;
        }
        return fail(worst);
      } catch {
        return fail("error");
      }
    })().finally(() => { starting = null; }));
  }

  async function stop(): Promise<void> {
    await teardown();
    if (state === "on" || state === "starting") state = "idle";
  }

  async function noteConfirmedBlock(host: string): Promise<void> {
    if (!isBypassHost(host)) return;
    await load();
    lastBlockAt = deps.now();
    void save();
    if (state === "on") {
      // Routing is by hostname, so a ban through the tunnel means WARP itself
      // is banned: give up for a while instead of looping.
      if (deps.now() - upAt <= REBLOCK_WINDOW_MS) await fail("warp-blocked");
      return;
    }
    if (mode === "on" && state !== "starting" && !coolingDown()) void start();
  }

  /** Before an anime3rb request: re-arm the tunnel for a recently banned user. */
  async function ensureIfRecentlyBlocked(): Promise<void> {
    if (!deps.binary) return;
    await load();
    if (mode !== "on" || state === "on" || coolingDown() || !recentlyBlocked()) return;
    await Promise.race([start(), deps.sleep(ENSURE_TIMEOUT_MS)]);
  }

  /** After a confirmed ban in a fetch: true when the tunnel is up and a retry is worth it. */
  async function awaitForBlockedFetch(): Promise<boolean> {
    if (!deps.binary) return false;
    await load();
    if (mode === "off" || state === "on" || coolingDown()) return false;
    return start();
  }

  async function setMode(next: BypassMode): Promise<void> {
    await load();
    mode = next;
    await save();
    if (next === "off") await stop();
    else failedUntil = 0;
  }

  return {
    load,
    start,
    stop,
    setMode,
    getMode: async () => { await load(); return mode; },
    noteConfirmedBlock,
    ensureIfRecentlyBlocked,
    awaitForBlockedFetch,
    /** SOCKS5 port while the tunnel is up and routing this URL's host. */
    socksPortFor(url: string): number | null {
      if (state !== "on" || socksPort == null) return null;
      try { return isBypassHost(new URL(url).hostname) ? socksPort : null; } catch { return null; }
    },
    snapshot: () => ({
      supported: !!deps.binary,
      mode,
      state,
      reason,
      socksPort,
      endpoint,
      lastBlockMinAgo: lastBlockAt ? Math.round((deps.now() - lastBlockAt) / 60_000) : null,
    }),
  };
}

export type Bypass = ReturnType<typeof createBypass>;
