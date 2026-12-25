// Mirrors the API exposed by electron/preload.ts via contextBridge.
// Lets the renderer's TS see `window.pantoufa` without importing Electron.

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

declare global {
  interface Window {
    pantoufa: {
      scrape: (job: ScrapeJob) => Promise<any>;
      openExternal: (url: string) => Promise<boolean>;
      setVideoReferer: (embedUrl: string | null) => Promise<boolean>;
      installUpdate: () => Promise<boolean>;
      notify: (opts: { title: string; body: string; data?: unknown }) => Promise<boolean>;
      onNotificationClick: (handler: (data: unknown) => void) => () => void;
      checkForUpdates: () => Promise<{ ok: boolean; error?: string }>;
      onAuthCallback: (handler: (url: string) => void) => () => void;
      onUpdateAvailable: (handler: (info: UpdateInfo) => void) => () => void;
      onUpdateDownloaded: (handler: (info: UpdateInfo) => void) => () => void;
      onUpdateError: (handler: (info: { message: string }) => void) => () => void;
      onVideoCaptured: (handler: (info: { url: string }) => void) => () => void;
      setMuted: (muted: boolean) => Promise<boolean>;
      onNetworkChanged: (handler: () => void) => () => void;
      onIframeFailed: (handler: (info: { url: string }) => void) => () => void;
      onFullscreenChanged: (handler: (fullscreen: boolean) => void) => () => void;
      windowMinimize?: () => Promise<void>;
      windowToggleMaximize?: () => Promise<void>;
      windowClose?: () => Promise<void>;
      getWindowState?: () => Promise<{ maximized: boolean; fullscreen: boolean; focused: boolean; platform: string }>;
      onWindowState?: (handler: (s: { maximized: boolean; fullscreen: boolean; focused: boolean }) => void) => () => void;
      setActiveIframe: (url: string | null) => Promise<void>;
      directExtract: (
        provider: string,
        iframeUrl: string,
        opts?: { background?: boolean },
      ) => Promise<{ url: string; type: "hls" | "mp4"; subtitles?: { url: string; label?: string; lang?: string }[]; denied?: boolean } | null>;
      probeMedia: (url: string, iframeUrl?: string, hls?: boolean) => Promise<{ ok: boolean; status: number }>;
      measureMedia?: (url: string, iframeUrl?: string, maxMs?: number) => Promise<{ ok: boolean; kbps: number; needKbps: number; bytes: number; ms: number; host: string; status: number; totalBytes?: number }>;
      cancelBackgroundScrapes: () => Promise<{ cancelled: number }>;
      readAheadOpen?: (url: string, runtimeSec?: number) => Promise<{ src: string; id: string } | null>;
      readAheadStats?: (id: string) => Promise<{ total: number; kbps: number; needKbps: number; aheadSec: number; downloading: boolean; host: string; fatal: number } | null>;
      readAheadRuntime?: (id: string, runtimeSec: number) => Promise<boolean>;
      readAheadClose?: (id: string) => Promise<boolean>;
      probeMangaPage?: (url: string, referer?: string) => Promise<{ status: number; contentType: string; challenge: boolean }>;
      fetchText: (url: string) => Promise<string | null>;
      fetchHtml: (
        url: string,
        referer?: string,
        opts?: { attempts?: number; timeoutMs?: number; accept?: string },
      ) => Promise<string | null>;
      fetchJson: (opts: { url: string; method?: string; body?: string; headers?: Record<string, string> }) => Promise<string | null>;
      hostHardBlocked?: (url: string) => Promise<boolean>;
      vid3rbResolutions?: (playerUrl: string) => Promise<number[]>;
      bypassStatus?: () => Promise<{ supported: boolean; mode: "on" | "off"; state: string; reason?: string; socksPort: number | null; lastBlockMinAgo: number | null }>;
      bypassSetMode?: (mode: "on" | "off") => Promise<unknown>;
      up4ResolveWatch?: (opts: { episodeUrl: string; ep: string; ids: string[] }) => Promise<(string | null)[]>;
      cfRender?: (opts: { url: string; marker?: string; rawText?: boolean; timeoutMs?: number }) => Promise<string | null>;
      clearImageChallenge?: (url: string) => Promise<boolean>;
      resolveWitServers: (url: string) => Promise<{
        servers: { id: string; name: string; iframeUrl: string; provider?: string }[];
        episodeTitle: string;
        animeTitle: string;
        rateLimited?: boolean;
      } | null>;
      onWitServersProgress?: (handler: (info: { url: string; servers: { id: string; name: string; iframeUrl: string; provider?: string }[]; animeTitle: string }) => void) => () => void;
      downloadStart: (opts: { id: string; url: string; provider: string }) => Promise<{ ok: boolean; total?: number }>;
      downloadDelete: (id: string) => Promise<boolean>;
      downloadQuery: (id: string) => Promise<{ exists: boolean; valid: boolean; size: number }>;
      onDownloadProgress: (handler: (info: { id: string; bytes: number; total: number }) => void) => () => void;
      downloadFileUrl: (id: string) => string;
    };
  }
}

export {};
