// Preload script — bridges the renderer (React) and the main process.
// Exposes a small typed API on `window.pantoufa`.

import { contextBridge, ipcRenderer } from "electron";

type BypassStatus = {
  supported: boolean;
  mode: "on" | "off";
  state: string;
  reason?: string;
  socksPort: number | null;
  lastBlockMinAgo: number | null;
};

export type ScrapeJob = {
  url: string;
  injectBefore?: string;
  injectAfter: string;
  timeoutMs: number;
  isVideoJob?: boolean;
  priority?: boolean;
};

export type UpdateInfo = {
  version: string;
  releaseNotes?: string;
};

contextBridge.exposeInMainWorld("pantoufa", {
  scrape: (job: ScrapeJob) => ipcRenderer.invoke("pantoufa:scrape", job),
  openExternal: (url: string) => ipcRenderer.invoke("pantoufa:open-external", url),
  setVideoReferer: (embedUrl: string | null) =>
    ipcRenderer.invoke("pantoufa:set-video-referer", embedUrl),
  installUpdate: () => ipcRenderer.invoke("pantoufa:install-update"),
  notify: (opts: { title: string; body: string; data?: unknown }) =>
    ipcRenderer.invoke("pantoufa:notify", opts) as Promise<boolean>,
  onNotificationClick: (handler: (data: unknown) => void) => {
    const listener = (_evt: unknown, data: unknown) => handler(data);
    ipcRenderer.on("pantoufa:notification-click", listener);
    return () => ipcRenderer.removeListener("pantoufa:notification-click", listener);
  },
  checkForUpdates: () =>
    ipcRenderer.invoke("pantoufa:check-updates") as Promise<{ ok: boolean; error?: string }>,
  onAuthCallback: (handler: (url: string) => void) => {
    const listener = (_evt: unknown, url: string) => handler(url);
    ipcRenderer.on("pantoufa:auth-callback", listener);
    return () => ipcRenderer.removeListener("pantoufa:auth-callback", listener);
  },
  onUpdateAvailable: (handler: (info: UpdateInfo) => void) => {
    const listener = (_evt: unknown, info: UpdateInfo) => handler(info);
    ipcRenderer.on("pantoufa:update-available", listener);
    return () => ipcRenderer.removeListener("pantoufa:update-available", listener);
  },
  onUpdateDownloaded: (handler: (info: UpdateInfo) => void) => {
    const listener = (_evt: unknown, info: UpdateInfo) => handler(info);
    ipcRenderer.on("pantoufa:update-downloaded", listener);
    return () => ipcRenderer.removeListener("pantoufa:update-downloaded", listener);
  },
  onUpdateError: (handler: (info: { message: string }) => void) => {
    const listener = (_evt: unknown, info: { message: string }) => handler(info);
    ipcRenderer.on("pantoufa:update-error", listener);
    return () => ipcRenderer.removeListener("pantoufa:update-error", listener);
  },
  onVideoCaptured: (handler: (info: { url: string }) => void) => {
    const listener = (_evt: unknown, info: { url: string }) => handler(info);
    ipcRenderer.on("pantoufa:video-captured", listener);
    return () => ipcRenderer.removeListener("pantoufa:video-captured", listener);
  },
  setMuted: (muted: boolean) => ipcRenderer.invoke("pantoufa:set-muted", muted),
  // Main process detected a connection switch and reset Chromium's network
  // state; the renderer should drop its negative caches and retry discovery.
  onNetworkChanged: (handler: () => void) => {
    const listener = () => handler();
    ipcRenderer.on("pantoufa:network-changed", listener);
    return () => ipcRenderer.removeListener("pantoufa:network-changed", listener);
  },
  onIframeFailed: (handler: (info: { url: string }) => void) => {
    const listener = (_evt: unknown, info: { url: string }) => handler(info);
    ipcRenderer.on("pantoufa:iframe-failed", listener);
    return () => ipcRenderer.removeListener("pantoufa:iframe-failed", listener);
  },
  onFullscreenChanged: (handler: (fullscreen: boolean) => void) => {
    const listener = (_evt: unknown, fullscreen: boolean) => handler(fullscreen);
    ipcRenderer.on("pantoufa:fullscreen-changed", listener);
    return () => ipcRenderer.removeListener("pantoufa:fullscreen-changed", listener);
  },
  // Frameless window controls for the custom title bar.
  windowMinimize: () => ipcRenderer.invoke("pantoufa:window-minimize"),
  windowToggleMaximize: () => ipcRenderer.invoke("pantoufa:window-toggle-maximize"),
  windowClose: () => ipcRenderer.invoke("pantoufa:window-close"),
  getWindowState: () =>
    ipcRenderer.invoke("pantoufa:window-state") as Promise<{ maximized: boolean; fullscreen: boolean; focused: boolean; platform: string }>,
  onWindowState: (handler: (s: { maximized: boolean; fullscreen: boolean; focused: boolean }) => void) => {
    const listener = (_evt: unknown, s: { maximized: boolean; fullscreen: boolean; focused: boolean }) => handler(s);
    ipcRenderer.on("pantoufa:window-state", listener);
    return () => ipcRenderer.removeListener("pantoufa:window-state", listener);
  },
  setActiveIframe: (url: string | null) =>
    ipcRenderer.invoke("pantoufa:set-active-iframe", url),
  directExtract: (provider: string, iframeUrl: string, opts?: { background?: boolean }) =>
    ipcRenderer.invoke("pantoufa:direct-extract", { provider, iframeUrl, background: !!opts?.background }) as Promise<
      { url: string; type: "hls" | "mp4"; subtitles?: { url: string; label?: string; lang?: string }[]; denied?: boolean } | null
    >,
  probeMedia: (url: string, iframeUrl?: string, hls?: boolean) =>
    ipcRenderer.invoke("pantoufa:probe-media", { url, iframeUrl, hls }) as Promise<{ ok: boolean; status: number }>,
  measureMedia: (url: string, iframeUrl?: string, maxMs?: number) =>
    ipcRenderer.invoke("pantoufa:measure-media", { url, iframeUrl, maxMs }) as Promise<{ ok: boolean; kbps: number; needKbps: number; bytes: number; ms: number; host: string; status: number; totalBytes?: number }>,
  probeMangaPage: (url: string, referer?: string) =>
    ipcRenderer.invoke("pantoufa:probe-manga-page", { url, referer }) as Promise<{ status: number; contentType: string; challenge: boolean }>,
  cancelBackgroundScrapes: () =>
    ipcRenderer.invoke("pantoufa:cancel-background-scrapes") as Promise<{ cancelled: number }>,
  // Read-ahead proxy for progressive streams: play the returned local src.
  readAheadOpen: (url: string, runtimeSec?: number) =>
    ipcRenderer.invoke("pantoufa:readahead-open", { url, runtimeSec }) as Promise<{ src: string; id: string } | null>,
  readAheadStats: (id: string) =>
    ipcRenderer.invoke("pantoufa:readahead-stats", id) as Promise<{ total: number; kbps: number; needKbps: number; aheadSec: number; downloading: boolean; host: string; fatal: number } | null>,
  readAheadRuntime: (id: string, runtimeSec: number) =>
    ipcRenderer.invoke("pantoufa:readahead-runtime", { id, runtimeSec }) as Promise<boolean>,
  readAheadClose: (id: string) => ipcRenderer.invoke("pantoufa:readahead-close", id) as Promise<boolean>,
  // Sidecar subtitle text (VTT) fetched in the main process so the renderer can
  // attach it as a same-origin blob <track> (no CDN CORS needed).
  fetchText: (url: string) => ipcRenderer.invoke("pantoufa:fetch-text", url) as Promise<string | null>,
  // Privileged HTML GET from the main process (no CORS). Used to read
  // anime4up episode pages directly instead of rendering them headless.
  fetchHtml: (url: string, referer?: string, opts?: { attempts?: number; timeoutMs?: number; accept?: string }) =>
    ipcRenderer.invoke("pantoufa:fetch-html", { url, referer, ...opts }) as Promise<string | null>,
  // True while the main process remembers a Cloudflare firewall block on this
  // URL's host (anime3rb, late 2026) — callers skip that source's work.
  hostHardBlocked: (url: string) => ipcRenderer.invoke("pantoufa:host-hard-blocked", url) as Promise<boolean>,
  // Free qualities of a vid3rb player, read in the provider browser (the page
  // now gates them behind Cloudflare Turnstile).
  vid3rbResolutions: (playerUrl: string) => ipcRenderer.invoke("pantoufa:vid3rb-resolutions", playerUrl) as Promise<number[]>,
  // Automatic anime3rb bypass (WARP via the bundled wireproxy).
  bypassStatus: () => ipcRenderer.invoke("pantoufa:bypass-status") as Promise<BypassStatus>,
  bypassSetMode: (mode: "on" | "off") => ipcRenderer.invoke("pantoufa:bypass-set-mode", mode) as Promise<BypassStatus>,
  // anime4up: resolve hashed data-watch server ids to embed URLs (main process,
  // needs the live mirror's Origin).
  up4ResolveWatch: (opts: { episodeUrl: string; ep: string; ids: string[] }) =>
    ipcRenderer.invoke("pantoufa:up4-resolve-watch", opts) as Promise<(string | null)[]>,
  // Privileged JSON/text fetch (AniList, translate) from the main process.
  fetchJson: (opts: { url: string; method?: string; body?: string; headers?: Record<string, string> }) =>
    ipcRenderer.invoke("pantoufa:fetch-json", opts) as Promise<string | null>,
  // Render a Cloudflare-fronted manga page in a plain hidden window.
  cfRender: (opts: { url: string; marker?: string; rawText?: boolean; timeoutMs?: number }) =>
    ipcRenderer.invoke("pantoufa:cf-render", opts) as Promise<string | null>,
  // Earn Cloudflare clearance for a challenged manga image host (hidden window).
  clearImageChallenge: (url: string) =>
    ipcRenderer.invoke("pantoufa:clear-image-challenge", url) as Promise<boolean>,
  resolveWitServers: (url: string) => ipcRenderer.invoke("pantoufa:wit-servers", url) as Promise<{
    servers: { id: string; name: string; iframeUrl: string }[];
    episodeTitle: string;
    animeTitle: string;
    rateLimited?: boolean;
  } | null>,
  // Servers from an in-flight wit-servers handshake, emitted as each gate lands.
  onWitServersProgress: (handler: (info: { url: string; servers: { id: string; name: string; iframeUrl: string; provider?: string }[]; animeTitle: string }) => void) => {
    const listener = (_evt: unknown, info: { url: string; servers: { id: string; name: string; iframeUrl: string; provider?: string }[]; animeTitle: string }) => handler(info);
    ipcRenderer.on("pantoufa:wit-servers-progress", listener);
    return () => ipcRenderer.removeListener("pantoufa:wit-servers-progress", listener);
  },

  // ── Offline downloads ──
  downloadStart: (opts: { id: string; url: string; provider: string }) =>
    ipcRenderer.invoke("pantoufa:download-start", opts) as Promise<{ ok: boolean; total?: number }>,
  downloadDelete: (id: string) =>
    ipcRenderer.invoke("pantoufa:download-delete", id) as Promise<boolean>,
  downloadQuery: (id: string) =>
    ipcRenderer.invoke("pantoufa:download-query", id) as Promise<{ exists: boolean; valid: boolean; size: number }>,
  onDownloadProgress: (handler: (info: { id: string; bytes: number; total: number }) => void) => {
    const listener = (_evt: unknown, info: { id: string; bytes: number; total: number }) => handler(info);
    ipcRenderer.on("pantoufa:download-progress", listener);
    return () => ipcRenderer.removeListener("pantoufa:download-progress", listener);
  },
  // Playback URL for a completed download (served by the pantoufa-file scheme).
  downloadFileUrl: (id: string) => `pantoufa-file://x/${encodeURIComponent(id)}`,
});
