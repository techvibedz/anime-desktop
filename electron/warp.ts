import { generateKeyPairSync } from "node:crypto";

// Cloudflare WARP device registration (mobile lib/net/warp.ts parity).
// WARP is Cloudflare's free VPN; its client registers a device by POSTing a
// fresh WireGuard public key to api.cloudflareclient.com and gets back the
// peer key, endpoint and interface addresses — the same flow the open-source
// `wgcf` tool uses. The API is unofficial, so version-specific values live in
// WARP_API_VERSIONS and are tried in order. The private key never leaves the
// machine.

export type WarpKeyPair = { publicKey: string; privateKey: string };
export type WarpConfig = {
  id: string;
  token: string;
  privateKey: string;
  peerPublicKey: string;
  /** host:port the tunnel dials — a raw IP so DNS blocks can't stop it. */
  endpoint: string;
  addressV4: string;
  addressV6: string | null;
  registeredAt: number;
};

export const WARP_API_VERSIONS: readonly { path: string; clientVersion: string }[] = [
  { path: "v0a2158", clientVersion: "a-6.11-2158" },
  { path: "v0a1922", clientVersion: "a-6.3-1922" },
];
const API_BASE = "https://api.cloudflareclient.com";
export const WARP_DEFAULT_PEER_KEY = "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=";
export const WARP_DEFAULT_ENDPOINT = "162.159.192.1:2408";
const WARP_PORT = 2408;

/** A WireGuard (X25519) keypair as the base64 raw keys WireGuard configs use. */
export function generateWarpKeyPair(): WarpKeyPair {
  const jwk = generateKeyPairSync("x25519").privateKey.export({ format: "jwk" }) as { d: string; x: string };
  const b64 = (v: string) => Buffer.from(v, "base64url").toString("base64");
  return { publicKey: b64(jwk.x), privateKey: b64(jwk.d) };
}

/** The reply's v4 endpoint is "ip:0"; WARP listens on 2408. */
export function normalizeWarpEndpoint(v4: string | undefined): string {
  const host = (v4 || "").replace(/:\d+$/, "").trim();
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) ? `${host}:${WARP_PORT}` : WARP_DEFAULT_ENDPOINT;
}

type RegResponse = {
  id?: string;
  token?: string;
  config?: {
    peers?: { public_key?: string; endpoint?: { v4?: string } }[];
    interface?: { addresses?: { v4?: string; v6?: string } };
  };
};

export function parseWarpRegistration(body: unknown, keys: WarpKeyPair, now = Date.now()): WarpConfig | null {
  const r = body as RegResponse | null;
  const iface = r?.config?.interface?.addresses;
  const peer = r?.config?.peers?.[0];
  if (!r?.id || !r?.token || !iface?.v4) return null;
  return {
    id: r.id,
    token: r.token,
    privateKey: keys.privateKey,
    peerPublicKey: peer?.public_key || WARP_DEFAULT_PEER_KEY,
    endpoint: normalizeWarpEndpoint(peer?.endpoint?.v4),
    addressV4: iface.v4,
    addressV6: iface.v6 || null,
    registeredAt: now,
  };
}

// Registration fails intermittently (measured: 2 in 5 calls returned nothing
// usable, the next call succeeded), so each API version gets a retry.
const REGISTER_ATTEMPTS = 2;
const REGISTER_BACKOFF_MS = 1500;

export async function registerWarp(
  keys: WarpKeyPair,
  fetcher: typeof fetch = fetch,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<WarpConfig | null> {
  for (const version of WARP_API_VERSIONS) {
    for (let attempt = 0; attempt < REGISTER_ATTEMPTS; attempt++) {
      if (attempt > 0) await sleep(REGISTER_BACKOFF_MS);
      try {
        const res = await fetcher(`${API_BASE}/${version.path}/reg`, {
          method: "POST",
          signal: AbortSignal.timeout(12_000),
          headers: {
            "User-Agent": "okhttp/3.12.1",
            "CF-Client-Version": version.clientVersion,
            "Content-Type": "application/json; charset=UTF-8",
          },
          body: JSON.stringify({
            key: keys.publicKey,
            install_id: "",
            fcm_token: "",
            tos: new Date().toISOString(),
            model: "PC",
            serial_number: "",
            locale: "en_US",
            type: "Android",
          }),
        });
        if (!res.ok) continue;
        const parsed = parseWarpRegistration(await res.json(), keys);
        if (parsed) return parsed;
      } catch {
        // Network error / timeout / bad JSON: retry, then the next API version.
      }
    }
  }
  return null;
}

// Endpoints to try, best first. Measured on a blocked network: 188.114.98.224
// carried requests in 0.2–1.2 s where 162.159.192.x took 2–7.5 s, and some
// networks interfere with one range or port but not another. The endpoint that
// worked last time leads.
export const WARP_FALLBACK_ENDPOINTS = ["188.114.98.224:2408", "162.159.192.1:2408", "162.159.192.1:500"] as const;
export function warpEndpointCandidates(cfg: WarpConfig, lastGood?: string | null): string[] {
  const all = [lastGood, WARP_FALLBACK_ENDPOINTS[0], cfg.endpoint, ...WARP_FALLBACK_ENDPOINTS.slice(1)];
  return all.filter((e, i): e is string => !!e && /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(e) && all.indexOf(e) === i);
}

export function isUsableWarpConfig(value: unknown): value is WarpConfig {
  const c = value as WarpConfig | null;
  return !!c && typeof c.privateKey === "string" && !!c.privateKey &&
    typeof c.peerPublicKey === "string" && !!c.peerPublicKey &&
    typeof c.endpoint === "string" && /:\d+$/.test(c.endpoint) &&
    typeof c.addressV4 === "string" && !!c.addressV4;
}

/** wireproxy config: WARP peer, a local-only SOCKS5 listener. */
export function wireproxyConfig(cfg: WarpConfig, socksPort: number): string {
  const addresses = [`${cfg.addressV4}/32`, ...(cfg.addressV6 ? [`${cfg.addressV6}/128`] : [])].join(", ");
  return [
    "[Interface]",
    `Address = ${addresses}`,
    `PrivateKey = ${cfg.privateKey}`,
    "MTU = 1280",
    // Names resolved inside the tunnel (SOCKS5 hostnames) use Cloudflare DNS.
    "DNS = 1.1.1.1, 1.0.0.1",
    "",
    "[Peer]",
    `PublicKey = ${cfg.peerPublicKey}`,
    `Endpoint = ${cfg.endpoint}`,
    "PersistentKeepalive = 25",
    "",
    "[Socks5]",
    `BindAddress = 127.0.0.1:${socksPort}`,
    "",
  ].join("\n");
}
