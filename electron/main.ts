// Electron main process — owns the window + the scraper.
//
// Renderer (React) talks to us via IPC: `window.pantoufa.scrape(...)` is
// exposed in preload.ts, which forwards to the IPC handler here.

import { app, BrowserWindow, ipcMain, net, Notification, powerMonitor, protocol, safeStorage, session, shell } from "electron";
import { probeStream, mediaResponse } from "./mediaProbe";
import path from "node:path";
import fs from "node:fs";
import { pathToFileURL } from "node:url";
import { createDecipheriv, randomBytes } from "node:crypto";
import https from "node:https";
import { createConnection, createServer, isIP } from "node:net";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { initReadAhead, openReadAhead, readAheadStats, closeReadAhead, setReadAheadRuntime } from "./readAhead";

// Disable QUIC so Chromium falls back to TCP/HTTP2. Restrictive ISPs
// often block or mangle QUIC (UDP/443), causing ERR_QUIC_PROTOCOL_ERROR
// and ERR_CONNECTION_TIMED_OUT. TCP fallback succeeds even on blocked ISPs.
app.commandLine.appendSwitch("disable-quic");
app.commandLine.appendSwitch("enable-quic", "false");

// Suppress Chromium-level warnings in dev mode — the scraper and iframe
// embeds generate ERR_CONNECTION_TIMED_OUT for ISP-blocked hosts, and
// Electron logs them as "Failed to load URL..." which is noise. Setting
// the log level to ERROR hides these warnings while keeping our own
// console.info / console.warn calls visible.
if (!app.isPackaged) {
  app.commandLine.appendSwitch("log-level", "3"); // LOG_ERROR only
  process.env.ELECTRON_DISABLE_SECURITY_WARNINGS = "true";
}

// Suppress Node.js process warnings ("electron: Failed to load URL...")
// that Electron emits on navigation failures. These happen every time
// the scraper or an iframe hits an ISP-blocked host. The errors are
// already handled by our own did-fail-load / fast-advance logic.
process.removeAllListeners("warning");
process.on("warning", (warning: { name?: string; message?: string }) => {
  const msg = warning?.message || "";
  if (msg.includes("Failed to load URL") && msg.includes("ERR_CONNECTION")) return;
  console.warn(msg || warning);
});

import { autoUpdater } from "electron-updater";
import { enqueue, tryFastPathRequest, cancelBackgroundJobs, setProviderProxyResolver, type ScrapeJob } from "./scraper/host";
import { laneBest, resetEdgeTunnel, startEdgeTunnel } from "./edgeTunnel";
import {
  COLLECT_VID3RB_SOURCES_AFTER,
  EXTRACT_A3RB_RENDERED,
  EXTRACT_VIDEO_URL,
  HOOK_VID3RB_SOURCES_BEFORE,
  VIDEO_HOOK_INSTALL,
} from "../shared/scrape-scripts";
import { fetchArchiveHtml } from "./a3rbArchive";
import { bypassPacScript, createBypass, type Bypass } from "./bypass";
import { generateWarpKeyPair } from "./warp";

const isDev = !app.isPackaged;
const DEV_URL = "http://localhost:5173";
let activeIframeUrl: string | null = null;
const PROTOCOL = "pantoufa";
const VIDEO_PROTOCOL = "pantoufa-video";
const POSTER_PROTOCOL = "pantoufa-poster";
// Offline-downloads scheme + on-disk directory (resolved lazily — app.getPath
// is unavailable before ready).
const FILE_PROTOCOL = "pantoufa-file";
function downloadsDir(): string {
  const dir = path.join(app.getPath("userData"), "downloads");
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  return dir;
}
function downloadPathFor(id: string): string {
  // Sanitize the id to a safe filename segment (the renderer derives it from a
  // URL hash, but never trust it for a filesystem path).
  const safe = (id || "").replace(/[^a-z0-9_-]/gi, "").slice(0, 64) || "dl";
  return path.join(downloadsDir(), `${safe}.mp4`);
}
function isValidDownloadedMp4(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size < 1024) return false;
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(64);
    const read = fs.readSync(fd, header, 0, header.length, 0);
    return header.subarray(0, read).includes(Buffer.from("ftyp"));
  } catch {
    return false;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch {} }
  }
}
// Mobile UA for video CDNs — matches what the mobile app uses and what
// most providers expect from real users. mp4upload + streamwish refuse
// some desktop UAs.
const VIDEO_UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";
// Desktop UA — MUST match the mainWindow / headless scraper UA exactly. The
// mp4upload direct-.mp4 token is bound to the UA that fetched the embed page;
// if we extract the URL under a different UA than the one the <video> element
// (mainWindow) plays it with, mp4upload's CDN rejects the token with 403 and
// the player goes black. So mp4upload's server-side extraction fetch uses this.
const PLAYBACK_UA = `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome} Safari/537.36`;
const witGateRedirects = new Map<string, string>();
// webContents ids of the hidden Cloudflare-pass windows (pantoufa:cf-render).
// Every session hook leaves their traffic untouched: the challenge's own
// XHRs fail when their Referer/Origin are rewritten like provider requests.
const cfRenderContents = new Set<number>();

let mainWindow: BrowserWindow | null = null;
let pendingAuthCallback: string | null = null;
// In-flight offline downloads, keyed by item id, so a delete can abort one.
const activeDownloads = new Map<string, AbortController>();
let updateCheckInterval: ReturnType<typeof setInterval> | null = null;
// Assigned in the packaged-only updater block below; the manual
// `pantoufa:check-updates` IPC handler calls it. null in dev.
let runUpdateCheck: (() => Promise<{ ok: boolean; error?: string }>) | null = null;

// File-backed logger for electron-updater. Writes to <userData>/updater.log so
// auto-update failures are diagnosable on the user's machine (packaged builds
// have no visible console). Implements the minimal {info,warn,error,debug}
// shape electron-updater calls. Never throws — logging must not break startup.
function createUpdaterLogger() {
  let logPath = "";
  try {
    logPath = path.join(app.getPath("userData"), "updater.log");
  } catch {
    /* getPath can fail before app is ready — fall back to console only */
  }
  const fmt = (a: unknown) =>
    a instanceof Error
      ? a.stack || a.message
      : typeof a === "object"
        ? (() => {
            try {
              return JSON.stringify(a);
            } catch {
              return String(a);
            }
          })()
        : String(a);
  const write = (level: "info" | "warn" | "error" | "debug", args: unknown[]) => {
    const line = `[${new Date().toISOString()}] [${level}] ${args.map(fmt).join(" ")}\n`;
    try {
      if (logPath) fs.appendFileSync(logPath, line);
    } catch {
      /* disk full / locked — ignore */
    }
    (level === "error" ? console.error : level === "warn" ? console.warn : console.info)(
      "[updater]",
      ...args,
    );
  };
  return {
    info: (...a: unknown[]) => write("info", a),
    warn: (...a: unknown[]) => write("warn", a),
    error: (...a: unknown[]) => write("error", a),
    debug: (...a: unknown[]) => write("debug", a),
  };
}

// Single-instance lock so the OS routes pantoufa:// URLs to our running app.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

if (gotLock) {

if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

// Privileged scheme for the video proxy. Has to be registered BEFORE app ready.
// `stream: true` lets <video> receive chunked Content-Length progressively.
// `bypassCSP` ensures hls.js can `fetch()` it from the renderer page.
protocol.registerSchemesAsPrivileged([
  {
    scheme: VIDEO_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      stream: true,
      bypassCSP: true,
      // Current Chromium requires the scheme to opt into CORS for hls.js
      // XHR. The handler below answers OPTIONS without an upstream request.
      corsEnabled: true,
    },
  },
  {
    // Offline downloads playback. Streams a saved .mp4 from <userData>/downloads
    // so a completed download plays in the custom <video> player (with seeking)
    // in both dev (http://localhost) and packaged (file://) builds.
    scheme: FILE_PROTOCOL,
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, bypassCSP: true },
  },
  {
    scheme: POSTER_PROTOCOL,
    privileges: { standard: true, secure: true },
  },
]);

function handleAuthCallbackUrl(url: string) {
  if (!url || !url.startsWith(`${PROTOCOL}://`)) return;
  if (mainWindow && !mainWindow.webContents.isLoading()) {
    mainWindow.webContents.send("pantoufa:auth-callback", url);
  } else {
    pendingAuthCallback = url;
  }
}

// Ad-network hosts blocked across all layers (single source of truth).
// Ad-block hostname regex. Used across onBeforeRequest, will-frame-navigate,
// and the capture filter. Keep patterns hostname-centric (e.g. "doubleclick" not
// "//doubleclick.net/path") so they match anywhere in the hostname string.
//
// TLD group: cheap / free TLDs that are almost never used by legitimate
// video CDNs but are heavily abused by popup ad networks. Match them only
// when preceded by a dot (they're the top-level domain).
const AD_HOST_RE = /doubleclick|googletagmanager|google-analytics|googleadservices|googlesyndication|adservice\.google|adnxs|facebook\.com\/tr|pixel\.facebook|popads|popcash|popmyads|popunder|propeller|propellerads|trafficjunky|adsterra|hilltopads|onclkds|onclickbid|onclickpredictiv|exoclick|magsrv|tsyndicate|clickadu|adcash|ad-maven|admaven|adsupply|servedbyadbutler|mgid|revcontent|adskeeper|trustedclicks|outbrain|taboola|etymonstheine|savorsaveragereaudit|offletsoroche|horizonungyve|visageagar|protrafficinspector|spendsdetachment|\.(?:cfd|cyou|life|shop|sbs|quest|buzz|top|ooo|live|today|icu|site|click|link|bid|trade|webcam|date|download|party|review|science|stream|racing|accountant|win|men|loan|faith|gdn)$/i;

// Hosts discovered at runtime (provider embeds / extracted media) that must
// bypass the TLD ad heuristic. The anime4up CDN rotates through cheap TLDs
// (cdn1.k1c6x8p.shop, 4t.44y4h0r.shop, …) and its player page + HLS segments
// were being cancelled as "ads" — the desktop "anime4up1/2 don't work" bug.
// Any host we actually extract a stream from is legitimate by definition.
const dynamicAllowedHosts = new Set<string>();
function allowHost(raw: string | null | undefined): void {
  try {
    const host = new URL(String(raw || "")).hostname.toLowerCase();
    if (host) dynamicAllowedHosts.add(host);
  } catch {}
}
function isAdHost(host: string): boolean {
  if (dynamicAllowedHosts.has(host)) return false;
  // witanime rotates through free TLDs that AD_HOST_RE blocks wholesale
  // (.life is in that list, and .site/.net are one rotation away from it).
  // Its own domains and its image CDN (images.witanime.*) are never ads.
  // The manga sources sit on the same blocked TLDs (lekmanga.site) — their
  // pages, chapter images and CDNs are content, never ads.
  return !/(^|\.)(?:witanime\.[a-z]{2,}|vik(?:i|1)ngfile\.(?:com|site)|lekmanga\.site|mangalik\.net|3asq\.online|mangawy\.org|hijala\.(?:com|org))$/i.test(host) && AD_HOST_RE.test(host);
}

// Canonical Referer/Origin a provider's embed expects, keyed by hostname.
// Used both for proxy fetches AND (critically) for the embed iframe's own
// FRAME navigation: in a packaged build the app loads from file://, so
// Chromium sends NO Referer when the embed iframe navigates. mp4upload,
// ok.ru, voe, dood, etc. anti-hotlink by rendering a BLACK player when
// document.referrer is empty — forging the provider's own domain as the
// frame Referer makes the embed believe it's hosted on the provider's site.
function providerRefererForHost(host: string): { referer: string; origin: string } | null {
  host = (host || "").toLowerCase();
  if (/mp4upload/.test(host)) return { referer: "https://www.mp4upload.com/", origin: "https://www.mp4upload.com" };
  if (/streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(host)) return { referer: "https://streamwish.to/", origin: "https://streamwish.to" };
  if (/voe\./.test(host)) return { referer: "https://voe.sx/", origin: "https://voe.sx" };
  if (/dood/.test(host)) return { referer: "https://dood.li/", origin: "https://dood.li" };
  if (/(^|\.)uqload\.[a-z]+$/i.test(host)) {
    const origin = "https://" + host.split(".").slice(-2).join(".");
    return { referer: origin + "/", origin };
  }
  if (/share4max|megamax/.test(host)) return { referer: "https://share4max.com/", origin: "https://share4max.com" };
  if (/videa|vidvaita|vidit/.test(host)) return { referer: "https://videa.hu/", origin: "https://videa.hu" };
  // streamruby's media CDN (*.streamruby.net) tarpits a streamruby.com Referer
  // (connection hangs until timeout) but serves its own root — same pattern as
  // the streamwish mirrors. The embed pages still want streamruby.com.
  if (/(^|\.)streamruby\.net$/.test(host)) return { referer: "https://streamruby.net/", origin: "https://streamruby.net" };
  if (/streamruby|rubyvidhub|rubystm|ruby/.test(host)) return { referer: "https://streamruby.com/", origin: "https://streamruby.com" };
  if (/ok\.ru|odnoklassniki/.test(host)) return { referer: "https://ok.ru/", origin: "https://ok.ru" };
  if (/vk\.com|vkvideo/.test(host)) return { referer: "https://vk.com/", origin: "https://vk.com" };
  if (/dailymotion|dmcdn/.test(host)) return { referer: "https://www.dailymotion.com/", origin: "https://www.dailymotion.com" };
  return null;
}

function createMainWindow() {
  // Resolve the bundled icon — packaged app reads from resources/build/, dev reads from ../../build/.
  const iconExt = process.platform === "win32" ? "ico" : "png";
  const iconPath = app.isPackaged
    ? path.join(process.resourcesPath, "build", `icon.${iconExt}`)
    : path.join(__dirname, "..", "..", "build", `icon.${iconExt}`);
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: "#06071A",
    autoHideMenuBar: true,
    title: "بانتوفة",
    icon: iconPath,
    // Frameless: the renderer draws its own title bar (src/components/TitleBar.tsx)
    // with minimize/maximize/close wired over pantoufa:window-* IPC. thickFrame
    // keeps the native resize borders, drop shadow, Win11 rounded corners and
    // Aero Snap (drag to edge / Win+arrows).
    frame: false,
    thickFrame: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });

  // Override the UA so the iframe-embed pages don't see "Electron" or
  // our app name in the string. Some providers (streamwish in
  // particular) refuse to play in user agents they don't recognize as
  // a real browser; presenting a plain desktop Chrome string sidesteps
  // those detection rules.
  mainWindow.webContents.setUserAgent(PLAYBACK_UA);

  mainWindow.webContents.setWindowOpenHandler(({ url, referrer }) => {
    // Only open external browser for links originating from our own
    // renderer (witanime / anime4up pages). Everything else — empty
    // referrer, video-CDN iframes, unknown origins — is denied.
    // This prevents streamwish / videa / mp4upload popup ads from
    // opening the user's default browser, while still allowing
    // genuine external links from search results and anime pages.
    const refHost = (() => {
      try { return new URL(referrer?.url || "").hostname.toLowerCase(); } catch { return ""; }
    })();
    if (url.startsWith("http") && /witanime|anime4up/.test(refHost)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  // Suppress web push notification prompts. Streamwish, mp4upload, and
  // other embed sites request notification permission to push spam.
  // Deny all permission requests from sub-frames (iframes / embeds)
  // while letting the main frame keep default behavior.
  mainWindow.webContents.session.setPermissionRequestHandler(
    (_webContents, permission, callback, details) => {
      if (details.isMainFrame) return callback(true);
      // Deny everything from embed iframes: notifications, midi, etc.
      return callback(false);
    },
  );

  // Block in-iframe navigations to ad hosts only — legitimate CDN mirror
  // rotations (streamwish → ghbrisk.com, new dood subdomains) must NOT be
  // blocked.
  mainWindow.webContents.on("will-frame-navigate", (evt) => {
    if (evt.isMainFrame) return;
    const host = (() => { try { return new URL(evt.url).hostname.toLowerCase(); } catch { return ""; } })();
    if (isAdHost(host)) {
      console.info(`[ad-block] blocked iframe nav → ${host}`);
      evt.preventDefault();
    }
  });

  // When an embed iframe fails to load (ERR_CONNECTION_TIMED_OUT on
  // blocked CDNs, ERR_QUIC_PROTOCOL_ERROR, etc.), tell the renderer
  // to advance immediately instead of waiting for the iframe onError
  // (which fires ~5s later on some platforms). Only trigger for the
  // ACTIVE iframe URL — ad sub-frames inside the embed page also fire
  // did-fail-load and would cause false-positive fast-advances.
  mainWindow.webContents.on("did-fail-load", (_evt, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (isMainFrame) return;
    // ERR_ABORTED (-3) is NOT a failure — it fires when a load is superseded
    // by a redirect or a fresh navigation inside the same frame. ok.ru and
    // videa embeds load their landing page and then immediately redirect /
    // re-navigate internally, so they hit did-fail-load with -3 milliseconds
    // after onLoad. Treating that as a failure ripped the working embed out
    // and advanced to the next server (the "loads then goes black" symptom).
    // Only advance on genuine network failures (timeouts, DNS, refused, etc.).
    if (errorCode === -3) return;
    // Compare by host + last path segment so a provider redirect (e.g.
    // mp4upload.com → www.mp4upload.com, or a CDN mirror swap) doesn't make
    // the failed URL look like a different iframe and either suppress a real
    // failure or, worse, never clear — leaving the embed blank.
    const key = (s: string) => {
      try {
        const u = new URL(s);
        const seg = u.pathname.split("/").filter(Boolean).pop() || "";
        return `${u.hostname.replace(/^www\./, "")}/${seg}`;
      } catch {
        return (s || "").split("?")[0].split("#")[0];
      }
    };
    if (!activeIframeUrl) return;
    if (key(validatedURL || "") !== key(activeIframeUrl)) return;
    console.info(`[player] iframe load failed (${errorDescription}), advancing`);
    activeIframeUrl = null;
    mainWindow?.webContents.send("pantoufa:iframe-failed", { url: validatedURL });
  });

  mainWindow.webContents.on("did-finish-load", () => {
    if (pendingAuthCallback && mainWindow) {
      mainWindow.webContents.send("pantoufa:auth-callback", pendingAuthCallback);
      pendingAuthCallback = null;
    }
  });

  // Inject ad-hiding CSS into ALL video-embed sub-frames. The selector
  // sheet targets common ad container class/id patterns without touching
  // the actual video player controls. Skip the main frame to avoid
  // breaking our own app's UI.
  mainWindow.webContents.on("did-frame-navigate", async (_evt, url, _httpResponseCode, _httpStatusText, isMainFrame, frameProcessId, frameRoutingId) => {
    if (isMainFrame) return;
    try {
      const host = new URL(url).hostname.toLowerCase();
      // Only inject into video embed hosts, not analytics/tracker frames
      if (!host || /google|facebook|doubleclick|googletagmanager|supabase/.test(host)) return;
      const frames = mainWindow?.webContents.mainFrame?.framesInSubtree ?? [];
      const frame = frames.find((f) =>
        f.processId === frameProcessId && f.routingId === frameRoutingId,
      );
      if (!frame || frame.isDestroyed()) return;
      await frame.executeJavaScript(`
        (function(){
          if (window.__pa_adkill) return;
          window.__pa_adkill = true;

          // Hide common ad containers / overlay layers. Targets ad-specific
          // class/id patterns only — never the player chrome itself.
          if (!document.getElementById('__pa_ad_block')) {
            var s = document.createElement('style');
            s.id = '__pa_ad_block';
            s.textContent = 'div[class*="ad-"],div[id*="-ad"],div[class*="ads-"],div[id*="banner"],div[class*="popup"],div[class*="popunder"],div[class*="modal-ad"],[class*="adsby"],[class*="adsence"],[class*="ajax-ad"],[class*="sponsored"],[class*="native-ad"],[class*="promoted"],[id*="google_ads"],[id*="div-gpt-ad"],[class*="outbrain"],[class*="taboola"],[class*="mgid"],[class*="revcontent"],ins.adsbygoogle{display:none!important}';
            (document.head || document.documentElement).appendChild(s);
          }

          // Kill popups / popunders. Pirate embeds open an ad tab via
          // window.open on the first click anywhere on the player. Inline
          // players never legitimately call it, so neutralize it outright.
          try {
            window.open = function(){ return null; };
            Object.defineProperty(window, 'open', { value: function(){ return null; }, writable: false, configurable: false });
          } catch (e) {}

          // Swallow the default navigation of cross-origin target=_blank
          // anchors (the other common popunder trigger) in the capture phase.
          // preventDefault only — we don't stopPropagation, so the player's
          // own play handler on the same click still runs.
          document.addEventListener('click', function (e) {
            try {
              var a = e.target && e.target.closest && e.target.closest('a[target="_blank"]');
              if (!a || !a.href) return;
              if (new URL(a.href).hostname !== location.hostname) e.preventDefault();
            } catch (e2) {}
          }, true);
        })();
      `).catch(() => {});
    } catch {}
  });

  // Let iframes (streamwish, mp4upload, etc.) request fullscreen so their
  // native player fullscreen button works. Electron doesn't auto-propagate
  // HTML5 fullscreen requests from cross-origin iframes to the parent
  // document's fullscreenElement, so we use IPC to tell the renderer to
  // make the iframe container a fixed fullscreen overlay.
  // Custom title bar state: maximized (swap the max/restore glyph), fullscreen
  // (hide the bar entirely so video owns the screen), focused (dim when inactive).
  // isFullScreen() lags the enter/leave events on Windows, so those events pass
  // the state they imply; every change also re-checks once things settle.
  let settleTimer: NodeJS.Timeout | null = null;
  const sendWindowState = (fullscreenOverride?: boolean) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.webContents.send("pantoufa:window-state", {
      maximized: mainWindow.isMaximized(),
      fullscreen: fullscreenOverride ?? mainWindow.isFullScreen(),
      focused: mainWindow.isFocused(),
    });
    if (fullscreenOverride === undefined) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => sendWindowState(), 700);
  };
  mainWindow.on("enter-full-screen", () => sendWindowState(true));
  mainWindow.on("leave-full-screen", () => sendWindowState(false));
  for (const ev of ["maximize", "unmaximize", "focus", "blur", "restore"] as const) {
    mainWindow.on(ev as "maximize", () => sendWindowState());
  }
  mainWindow.on("resize", () => {
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => sendWindowState(), 250);
  });
  mainWindow.webContents.on("did-finish-load", () => sendWindowState());

  mainWindow.webContents.on("enter-html-full-screen", () => {
    mainWindow?.setFullScreen(true);
    mainWindow?.webContents.send("pantoufa:fullscreen-changed", true);
  });
  mainWindow.webContents.on("leave-html-full-screen", () => {
    mainWindow?.setFullScreen(false);
    mainWindow?.webContents.send("pantoufa:fullscreen-changed", false);
  });

  // When the main window is about to close, destroy all hidden scraper
  // BrowserWindows so window-all-closed can fire. Without this the scraper
  // pool keeps the app alive indefinitely.
  mainWindow.on("close", () => {
    for (const w of BrowserWindow.getAllWindows()) {
      if (w !== mainWindow) try { w.destroy(); } catch {}
    }
  });

  if (isDev) {
    // Attach debugger BEFORE loading page and opening DevTools so
    // we can suppress the anti-adblock `debugger;` statements that
    // pirate-site embed pages inject. setSkipAllPauses + auto-resume
    // listener together ensure no "Paused in debugger" overlays.
    try { mainWindow.webContents.debugger.attach("1.3"); } catch { /* already attached */ }
    mainWindow.webContents.debugger.sendCommand("Debugger.enable").catch(() => {});
    mainWindow.webContents.debugger.sendCommand("Debugger.setSkipAllPauses", { skip: true }).catch(() => {});
    mainWindow.webContents.debugger.sendCommand("Debugger.setPauseOnExceptions", { state: "none" }).catch(() => {});
    mainWindow.webContents.debugger.on("message", (_event, method) => {
      if (method === "Debugger.paused") {
        mainWindow?.webContents.debugger.sendCommand("Debugger.resume").catch(() => {});
      }
    });
    void mainWindow.loadURL(DEV_URL);
    mainWindow.webContents.openDevTools({ mode: "detach" });
  } else {
    void mainWindow.loadFile(path.join(__dirname, "..", "..", "dist", "index.html"));
  }
}

app.on("second-instance", (_event, argv) => {
  const url = argv.find((a) => a.startsWith(`${PROTOCOL}://`));
  if (url) handleAuthCallbackUrl(url);
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

app.on("open-url", (event, url) => {
  event.preventDefault();
  handleAuthCallbackUrl(url);
});

/* ── pantoufa-video:// proxy ────────────────────────────────────────────
 *
 * v2 format: pantoufa-video://x/<pct-encoded-origin>/<cdn-path>?<cdn-qs>&__pantoufa_ref=<pct-encoded-embed>
 *   The CDN origin is percent-encoded (encodeURIComponent) as the first path
 *   segment after /x/. This survives URL hostname lowercasing and has no
 *   padding or case-sensitivity issues.
 *   When hls.js resolves a relative segment against this URL the query
 *   params survive and the handler reconstructs the full CDN URL from
 *   path-segment-2 (decoded origin) + remaining path + non-ref query params.
 *
 * v1 format (backwards compat): pantoufa-video://x/?u=<encoded>&ref=<encoded>
 */
const REF_PARAM = "__pantoufa_ref";

type MegaStream = { downloadUrl: string; size: number; key: Buffer; nonce: Buffer };
const megaStreams = new Map<string, MegaStream>();

async function resolveMegaStream(embedUrl: string): Promise<{ url: string; type: "mp4" } | null> {
  const url = new URL(embedUrl);
  const host = url.hostname.toLowerCase();
  const isMegaHost =
    host === "mega.nz" || host.endsWith(".mega.nz") ||
    host === "mega.co.nz" || host.endsWith(".mega.co.nz");
  if (url.protocol !== "https:" || !isMegaHost) return null;
  // Anime sites circulate every link shape MEGA has ever shipped:
  //   /file/<handle>#<key>            /embed/<handle>#<key>   (modern)
  //   /#!/<handle>!<key>   /embed#!/<handle>!<key>            (legacy — both in the fragment)
  //   /file/!<handle>!<key>   /file/<handle>!<key>             (hybrid — key after `!` in the path)
  // The old parser only understood the modern shape, so every legacy embed
  // resolved to null and the server "never ran in the player".
  const fragment = decodeURIComponent(url.hash.replace(/^#/, ""));
  const parts = url.pathname.split("/").filter(Boolean);
  let handle = "";
  let keyText = fragment;
  const marker = parts.findIndex((part) => part === "embed" || part === "file" || part === "folder");
  if (marker >= 0 && parts[marker + 1]) {
    // Sites prepend `!` and sometimes `/` before the handle — strip both.
    const seg = parts[marker + 1].replace(/^[!/]+/, "");
    const bang = seg.indexOf("!");
    if (bang >= 0) {
      handle = seg.slice(0, bang);
      if (seg.slice(bang + 1)) keyText = seg.slice(bang + 1);
    } else {
      handle = seg;
    }
  }
  if (!handle && fragment) {
    const frag = fragment.replace(/^[!/]+/, "");
    const bang = frag.indexOf("!");
    if (bang >= 0 && /^[A-Za-z0-9_-]{8}$/.test(frag.slice(0, bang))) {
      handle = frag.slice(0, bang);
      keyText = frag.slice(bang + 1);
    }
  }
  if (!handle || !/^[A-Za-z0-9_-]{8}$/.test(handle)) return null;
  // Accept both standard and URL-safe base64 keys — sites copy either form.
  const rawKey = Buffer.from(
    keyText.replace(/[^A-Za-z0-9+/=_-]/g, "").replace(/-/g, "+").replace(/_/g, "/"),
    "base64",
  );
  if (rawKey.length !== 32) return null;
  const key = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) key[i] = rawKey[i] ^ rawKey[i + 16];
  const nonce = Buffer.alloc(16);
  rawKey.copy(nonce, 0, 16, 24);
  const response = await net.fetch(`https://g.api.mega.co.nz/cs?id=${Date.now()}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([{ a: "g", g: 1, ssl: 2, p: handle }]),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) return null;
  const result = (await response.json() as any[])?.[0];
  if (typeof result?.g !== "string" || !result.g.startsWith("https://") || !Number.isSafeInteger(result.s) || result.s <= 0) return null;
  const token = randomBytes(18).toString("base64url");
  if (megaStreams.size >= 64) megaStreams.delete(megaStreams.keys().next().value!);
  megaStreams.set(token, { downloadUrl: result.g, size: result.s, key, nonce });
  return { url: `${VIDEO_PROTOCOL}://mega/${token}.mp4`, type: "mp4" };
}

function advanceCtr(iv: Buffer, blocks: number): Buffer {
  const out = Buffer.from(iv);
  let carry = blocks;
  for (let i = out.length - 1; i >= 0 && carry > 0; i--) {
    const sum = out[i] + (carry & 0xff);
    out[i] = sum & 0xff;
    carry = Math.floor(carry / 256) + (sum >>> 8);
  }
  return out;
}

async function fetchMegaRange(stream: MegaStream, start: number, end: number, outer?: AbortSignal): Promise<Buffer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const onOuterAbort = () => controller.abort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    // MEGA's file servers take the byte window as a PATH suffix, not a Range
    // header, and require it 16-byte aligned (AES-CTR is a block cipher).
    const alignedStart = start - (start % 16);
    const upstream = await session.defaultSession.fetch(`${stream.downloadUrl.replace(/\/$/, "")}/${alignedStart}-${end}`, {
      headers: { "Accept-Encoding": "identity" },
      cache: "no-store",
      signal: controller.signal,
    });
    if (!(upstream.status === 200 || upstream.status === 206)) throw new Error(`MEGA fetch ${upstream.status}`);
    const encrypted = Buffer.from(await upstream.arrayBuffer());
    if (encrypted.length !== end - alignedStart + 1) throw new Error("incomplete MEGA range");
    const decipher = createDecipheriv("aes-128-ctr", stream.key, advanceCtr(stream.nonce, alignedStart / 16));
    const decrypted = Buffer.concat([decipher.update(encrypted), decipher.final()]);
    return decrypted.subarray(start - alignedStart, start - alignedStart + (end - start + 1));
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

// Deliver a playable prefix sooner on slow transfers. Each range is buffered
// before it reaches Chromium, including the first request after a seek.
const MEGA_FIRST_WINDOW = 384 * 1024;
const MEGA_STEADY_WINDOW = 2 * 1024 * 1024;

async function serveMegaStream(request: Request, reqUrl: URL): Promise<Response> {
  const cors = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
    "Access-Control-Allow-Headers": "*",
  };
  const token = reqUrl.pathname.replace(/^\//, "").replace(/\.mp4$/, "");
  const stream = megaStreams.get(token);
  // 410 + Reextract (not a bare 404): a token missing from the map is
  // recoverable — the renderer mints a fresh one instead of abandoning the
  // server. The LRU touch keeps an in-use token from aging out mid-playback.
  if (!stream) return new Response("expired stream", { status: 410, headers: { ...cors, "X-Pantoufa-Reextract": "1" } });
  megaStreams.delete(token);
  megaStreams.set(token, stream);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method === "HEAD") return new Response(null, { status: 200, headers: {
    ...cors, "Content-Type": "video/mp4", "Accept-Ranges": "bytes", "Content-Length": String(stream.size),
  } });
  const match = request.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/i);
  const start = match ? Number(match[1]) : 0;
  if (!Number.isSafeInteger(start) || start < 0 || start >= stream.size) {
    return new Response("invalid range", { status: 416, headers: { ...cors, "Content-Range": `bytes */${stream.size}` } });
  }
  const requestedEnd = match?.[2] ? Number(match[2]) : stream.size - 1;
  if ((request.headers.has("range") && !match) || !Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
    return new Response("invalid range", { status: 416, headers: { ...cors, "Content-Range": `bytes */${stream.size}` } });
  }
  const end = Math.min(stream.size - 1, requestedEnd);
  // The media element opens every playback (and every seek) with an OPEN-ENDED
  // `bytes=start-` range. A 206 that stops early — the old 1MB/4MB chunk cap —
  // makes Chromium treat the ended body as the WHOLE resource: the response
  // covers [0,1MB] of a 150MB file, the moov parses, and the element jumps
  // straight to "ended" at 0:00. The picture therefore never ran — the exact
  // "MEGA resolves but plays nothing" bug. The response must instead run to the
  // end of the REQUESTED range; windows keep memory flat and let a seek cancel
  // the in-flight body (its AbortSignal stops the next upstream fetch).
  const firstEnd = Math.min(end, start + MEGA_FIRST_WINDOW - 1);
  let firstChunk: Buffer;
  try {
    firstChunk = await fetchMegaRange(stream, start, firstEnd, request.signal ?? undefined);
  } catch (e) {
    // First window failed (dead link / quota / expired download URL) — safe to
    // fail the whole response; the renderer re-extracts on 502.
    console.warn(`[mega] first window fetch failed for ${token}:`, e);
    return new Response("MEGA fetch failed", { status: 502, headers: cors });
  }
  const abort = new AbortController();
  const onAbort = () => abort.abort();
  request.signal?.addEventListener("abort", onAbort, { once: true });
  let pos = firstEnd + 1;
  let cancelled = false;
  let pending: Buffer | null = firstChunk;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) return;
      if (pending) {
        const chunk = pending;
        pending = null;
        controller.enqueue(new Uint8Array(chunk));
        return;
      }
      if (pos > end) {
        controller.close();
        return;
      }
      const windowSize = pos - start < 2 * 1024 * 1024 ? 768 * 1024 : MEGA_STEADY_WINDOW;
      const windowEnd = Math.min(end, pos + windowSize - 1);
      try {
        const chunk = await fetchMegaRange(stream, pos, windowEnd, abort.signal);
        if (cancelled) return;
        pos = windowEnd + 1;
        controller.enqueue(new Uint8Array(chunk));
      } catch (e) {
        // Mid-stream upstream failure: error the body so the element surfaces a
        // network error and the player re-extracts a fresh URL/token.
        if (!cancelled) controller.error(e);
      }
    },
    cancel() {
      cancelled = true;
      abort.abort();
      request.signal?.removeEventListener("abort", onAbort);
    },
  });
  return new Response(body, { status: 206, headers: {
    ...cors,
    "Content-Type": "video/mp4",
    "Accept-Ranges": "bytes",
    "Content-Length": String(end - start + 1),
    "Content-Range": `bytes ${start}-${end}/${stream.size}`,
    "Cache-Control": "no-store",
  } });
}

function proxyUrlFor(absUrl: string, referer: string): string {
  let u: URL;
  try { u = new URL(absUrl); } catch { return `${VIDEO_PROTOCOL}://x/?u=${encodeURIComponent(absUrl)}&ref=${encodeURIComponent(referer)}`; }
  const originEnc = encodeURIComponent(`${u.protocol}//${u.host}`);
  const refEnc = encodeURIComponent(referer);
  const sep = u.search ? "&" : "?";
  return `${VIDEO_PROTOCOL}://x/${originEnc}${u.pathname}${u.search}${sep}${REF_PARAM}=${refEnc}`;
}

function rewriteM3U8(text: string, baseUrl: string, referer: string): string {
  let base: URL;
  try { base = new URL(baseUrl); } catch { return text; }

  const lines = text.split(/\r?\n/);
  const rewritten = lines.map((line, i) => {
    const trimmed = line.trim();
    if (!trimmed) return line;
    if (trimmed.startsWith("#")) {
      // EXT-X-KEY / EXT-X-MAP / EXT-X-MEDIA / EXT-X-I-FRAME-STREAM-INF /
      // EXT-X-SESSION-KEY / EXT-X-SESSION-DATA — all carry URI="..." that
      // must be proxied so the proxy's session cookies + Referer are used.
      const hasUri = /URI="([^"]+)"/.test(trimmed);
      if (hasUri) {
        return trimmed.replace(/URI="([^"]+)"/g, (_m, u) => {
          try {
            const abs = new URL(u, base).toString();
            return `URI="${proxyUrlFor(abs, referer)}"`;
          } catch {
            return _m;
          }
        });
      }
      return line; // comment / metadata tag — no URI to proxy
    }
    // Segment line — may be relative (init.mp4) or absolute.
    try {
      const abs = new URL(trimmed, base).toString();
      return proxyUrlFor(abs, referer);
    } catch {
      console.warn(`[pantoufa-video] m3u8 line ${i} could not be proxied: "${trimmed}"`);
      return line;
    }
  });
  return rewritten.join("\n");
}

// URLs the proxy is currently fetching from defaultSession. The
// renderer's capture listener checks this set so the proxy's own
// outbound requests don't loop back as new "captured" URLs — which
// would otherwise cause the just-expired URL to be re-published as
// a fresh capture during a re-extract cycle.
const inFlightProxyTargets = new Set<string>();

// The embed-page origin (e.g. https://hgcloud.to) of the stream the renderer
// is currently playing DIRECTLY (hls.js, no proxy). streamwish-family CDNs
// whitelist the Referer of the embed mirror that minted the token, and that
// mirror rotates across domains — so the renderer hands us the live embed
// origin per stream (setVideoReferer IPC) and onBeforeSendHeaders stamps it as
// the Referer on the direct manifest/segment XHRs. null when nothing direct.
let currentDirectEmbedOrigin: string | null = null;

/**
 * Hit Dailymotion's public metadata endpoint and return the master HLS
 * URL. Skipping the iframe means no ad break, no autoplay games, and
 * no race between token mint time and proxy fetch.
 *
 * The metadata endpoint isn't documented but is what dailymotion.com
 * itself calls — it's stable enough to rely on. Returns `null` when
 * the video has DRM (Veedict) or geo-blocking we can't bypass.
 */
async function extractDailymotion(
  iframeUrl: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  const m =
    iframeUrl.match(/dailymotion\.com\/(?:embed\/)?video\/([a-zA-Z0-9]+)/) ||
    iframeUrl.match(/dai\.ly\/([a-zA-Z0-9]+)/);
  if (!m) return null;
  const id = m[1];

  const endpoint = `https://www.dailymotion.com/player/metadata/video/${id}`;
  const uaHint =
    BrowserWindow.getAllWindows()[0]?.webContents.getUserAgent() ||
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

  const resp = await session.defaultSession.fetch(endpoint, {
    method: "GET",
    // A tarpitting metadata host must not hold the click (the extraction is
    // deduped in-flight, so one hang blocked every caller) — bound it.
    signal: AbortSignal.timeout(8000),
    headers: {
      "User-Agent": uaHint,
      "Accept": "application/json",
      "Accept-Language": "en-US,en;q=0.9",
      "Referer": "https://www.dailymotion.com/",
      "Origin": "https://www.dailymotion.com",
      "X-Pantoufa-Proxy": "1",
    },
    redirect: "follow",
    credentials: "include",
    cache: "no-store",
  });
  if (!resp.ok) return null;

  const data = (await resp.json()) as {
    qualities?: Record<string, Array<{ type?: string; url?: string }>>;
    error?: unknown;
  };
  if (data?.error) return null;
  const qualities = data?.qualities || {};
  // Preference order — auto (HLS) first, then 1080, etc.
  const order = ["auto", "1080", "720", "480", "380", "240"];
  for (const q of order) {
    const arr = qualities[q];
    if (!Array.isArray(arr)) continue;
    const hls = arr.find((s) => s?.type === "application/x-mpegURL" && s.url);
    if (hls?.url) return { url: hls.url, type: "hls" };
    const mp4 = arr.find((s) => s?.type === "video/mp4" && s.url);
    if (mp4?.url) return { url: mp4.url, type: "mp4" };
  }
  return null;
}

// Generic headless capture. Loads the embed in an offscreen window with the
// fetch/XHR/video-tag hooks armed (VIDEO_HOOK_INSTALL) and returns the first
// real .m3u8/.mp4 the player asks for. Works for EVERY provider whose player
// requests a URL ending in .m3u8/.mp4 — streamwish, videa, voe, share4max,
// streamruby, uqload all qualify. Providers whose CDN URLs carry no file
// extension (ok.ru/mycdn.me, doodstream tokens, vk) are NOT captured here and
// need a dedicated extractor or the iframe fallback.
async function extractViaCapture(
  iframeUrl: string,
  label: string,
  timeoutMs = 30000,
  background = false,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  try {
    const result = await enqueue({
      url: iframeUrl,
      injectBefore: /vik(?:i|1)ngfile\.(?:com|site)/i.test(iframeUrl) ? undefined : VIDEO_HOOK_INSTALL,
      injectAfter: EXTRACT_VIDEO_URL,
      timeoutMs,
      isVideoJob: true,
      priority: !background,
    });
    if (result?.url) {
      console.info(`[${label}] capture hit → ${result.url}`);
      return { url: result.url, type: result.url.includes(".m3u8") ? "hls" : "mp4" };
    }
    console.warn(`[${label}] capture found nothing`);
    return null;
  } catch (e) {
    console.warn(`[${label}] capture failed:`, e);
    return null;
  }
}

// videa.hu (and its vidvaita/vidit clones) never inline the stream in the embed
// HTML — the player pulls it from an XML API (/player/xml). Older/clone hosts
// return that XML in plaintext; videa.hu proper now returns it base64'd and
// RC4-encrypted, keyed off an `_xt` nonce printed in the player page. Both are
// resolved here so the real progressive MP4 plays in the custom <video> player
// instead of dropping back to videa's iframe. (Mirrors yt-dlp's videa flow.)
const VIDEA_STATIC_SECRET = "xHb0ZvME5q8CBcoQi6AngerDu3FGO9fkUlwPmLVY_RTzj2hJIS4NasXWKy1td7p";

function videaRc4(cipher: Buffer, key: string): string {
  const keyLen = key.length;
  const S = Array.from({ length: 256 }, (_, i) => i);
  let j = 0;
  for (let i = 0; i < 256; i++) {
    j = (j + S[i] + key.charCodeAt(i % keyLen)) % 256;
    [S[i], S[j]] = [S[j], S[i]];
  }
  const out = Buffer.alloc(cipher.length);
  let a = 0, b = 0;
  for (let m = 0; m < cipher.length; m++) {
    a = (a + 1) % 256;
    b = (b + S[a]) % 256;
    [S[a], S[b]] = [S[b], S[a]];
    out[m] = S[(S[a] + S[b]) % 256] ^ cipher[m];
  }
  return out.toString("utf8");
}

// Pick the best <video_source> out of a videa player XML. Prefers the highest
// resolution and HLS over progressive when both exist.
function parseVideaSources(xml: string): { url: string; type: "hls" | "mp4" } | null {
  // videa signs each progressive variant: the bare <video_source> URL (e.g.
  // //videa.hu/static/720p/…, no extension) 403s at the CDN. The real URL needs
  // ?md5=<hash>&expires=<exp>, where <hash> is the per-quality token from the
  // <hash_values> block (hash_value_360p, hash_value_720p, …) and <exp> is the
  // source's exp attr. Mirrors yt-dlp's update_url_query(md5, expires). Without
  // this the custom player loads a dead URL and falls back to videa's iframe.
  const hashes = new Map<string, string>();
  const hre = /<hash_value_([^>\s]+)>\s*([^<]+?)\s*<\/hash_value_[^>]+>/gi;
  let hm: RegExpExecArray | null;
  while ((hm = hre.exec(xml))) hashes.set(hm[1].toLowerCase(), hm[2].trim());
  const parentExp = xml.match(/<video_sources\b[^>]*\bexp="(\d+)"/i)?.[1] || "";

  const sources: Array<{ url: string; q: number; hls: boolean }> = [];
  const re = /<video_source\b([^>]*)>(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?<\/video_source>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    let url = m[2].trim();
    if (url.startsWith("//")) url = "https:" + url;
    if (!/^https?:\/\//.test(url) || DECOY_RE.test(url)) continue;
    const attrs = m[1];
    const height = parseInt(attrs.match(/height\s*=\s*"(\d+)"/i)?.[1] || "0", 10);
    const name = attrs.match(/name\s*=\s*"([^"]*)"/i)?.[1] || "";
    const hls = /\.m3u8/i.test(url);
    // Progressive variants need the md5/expires signature; HLS playlists are
    // already self-contained.
    if (!hls) {
      const md5 = hashes.get(name.toLowerCase());
      if (md5) {
        const exp = attrs.match(/\bexp="(\d+)"/i)?.[1] || parentExp;
        const sep = url.includes("?") ? "&" : "?";
        url += `${sep}md5=${encodeURIComponent(md5)}`;
        if (exp) url += `&expires=${encodeURIComponent(exp)}`;
      }
    }
    sources.push({ url, q: height || parseInt(name, 10) || 0, hls });
  }
  if (sources.length) {
    sources.sort((x, y) => (y.hls ? 1 : 0) - (x.hls ? 1 : 0) || y.q - x.q);
    const best = sources[0];
    return { url: best.url, type: best.hls ? "hls" : "mp4" };
  }
  // No structured tags — fall back to any media URL in the document.
  const any = xml.match(/https?:\/\/[^"'<\s]+\.(?:m3u8|mp4)[^"'<\s]*/i)?.[0];
  if (any && !DECOY_RE.test(any)) return { url: any, type: /\.m3u8/i.test(any) ? "hls" : "mp4" };
  return null;
}

async function extractVideaXml(
  iframeUrl: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  try {
    const u = new URL(iframeUrl);
    const idM =
      iframeUrl.match(/[?&]v=([a-zA-Z0-9]+)/) ||
      iframeUrl.match(/\/player\/v\/([a-zA-Z0-9]+)/) ||
      u.pathname.match(/\/([a-zA-Z0-9]{8,})(?:\/|$)/);
    if (!idM) {
      console.info("[extractVidea] no video id in URL");
      return null;
    }
    const id = idM[1];
    const origin = u.origin;
    const ref = providerRefererForHost(u.hostname) ?? { referer: `${origin}/`, origin };
    const fetchVidea = (target: string) =>
      session.defaultSession.fetch(target, {
        method: "GET",
        // videa's XML endpoints occasionally tarpit; without a bound the
        // in-flight dedupe made every caller wait on Chromium's socket default.
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": PLAYBACK_UA,
          "Accept": "*/*",
          "Accept-Language": "en-US,en;q=0.9",
          "Referer": ref.referer,
          "Origin": ref.origin,
          "X-Pantoufa-Proxy": "1",
        },
        redirect: "follow",
        cache: "no-store",
      });

    // 1) Plaintext XML (clone hosts + older videa).
    for (const ep of [
      `${origin}/player/xml?platform=desktop&v=${id}`,
      `${origin}/videaplayer_get_xml.php?v=${id}`,
    ]) {
      try {
        const resp = await fetchVidea(ep);
        if (!resp.ok) continue;
        const text = await resp.text();
        if (/<\?xml|<video_source/i.test(text)) {
          const got = parseVideaSources(text);
          if (got) {
            console.info(`[extractVidea] xml hit → ${got.url}`);
            return got;
          }
        }
      } catch {}
    }

    // 2) Encrypted videa.hu flow: derive the request token from the `_xt`
    //    nonce in the player page, then RC4-decrypt the base64 XML response.
    try {
      const playerResp = await fetchVidea(`${origin}/player?v=${id}`);
      if (playerResp.ok) {
        const page = await playerResp.text();
        const nonce = page.match(/_xt\s*=\s*"([^"]+)"/)?.[1];
        if (nonce && nonce.length > 32) {
          const l = nonce.slice(0, 32);
          const s = nonce.slice(32);
          let result = "";
          // Exactly 32 iterations (one per char of `l`), NOT s.length — `s` is
          // longer than 32. Looping over s.length reads l[i] past its end
          // (→ undefined → indexOf -1) and yields a wrong-length `result`,
          // corrupting both the `_t` token and the RC4 key. Mirrors yt-dlp's
          // `for i in range(0, 32)`.
          for (let i = 0; i < 32; i++) {
            // Python wraps negative indices to the end of the string; JS's
            // String.at() matches that, plain s[k] would not.
            const k = i - (VIDEA_STATIC_SECRET.indexOf(l[i]) - 31);
            result += s.at(k) ?? "";
          }
          const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
          let randomSeed = "";
          for (let i = 0; i < 8; i++) randomSeed += alphabet[Math.floor(Math.random() * alphabet.length)];
          const xmlResp = await fetchVidea(
            `${origin}/player/xml?platform=desktop&v=${id}&_s=${randomSeed}&_t=${result.slice(0, 16)}`,
          );
          if (xmlResp.ok) {
            const body = await xmlResp.text();
            let xml = body;
            if (!body.trimStart().startsWith("<?xml") && !/<video_source/i.test(body)) {
              const xs = xmlResp.headers.get("x-videa-xs") || "";
              xml = videaRc4(Buffer.from(body, "base64"), result.slice(16) + randomSeed + xs);
            }
            const got = parseVideaSources(xml);
            if (got) {
              console.info(`[extractVidea] decrypted xml hit → ${got.url}`);
              return got;
            }
          }
        }
      }
    } catch (e) {
      console.warn("[extractVidea] encrypted flow failed:", e);
    }

    console.info("[extractVidea] xml API yielded no source");
    return null;
  } catch (e) {
    console.warn("[extractVidea] xml extraction failed:", e);
    return null;
  }
}

async function extractVidea(iframeUrl: string, background = false) {
  // Direct XML API first (exact source URLs, sub-second), then static HTML
  // scrape, then headless capture as the last resort.
  return (await extractVideaXml(iframeUrl))
    ?? (await extractViaHtml(iframeUrl, "extractVidea"))
    ?? extractViaCapture(iframeUrl, "extractVidea", 25000, background);
}

// hgcloud.to / streamwish.to / masukestin.com now answer with a ~450-byte
// obfuscated loader (main.js) that picks a mirror in the browser, so the static
// page has no player and every hgcloud server fell through to a 20-35s headless
// capture — the witanime episode's FIRST server, i.e. the one an early Play
// click waits on. The same file id is served with the packed player on these
// mirrors (verified 2026-11-25; swdyu/embedwish are mobile's list).
const STREAMWISH_MIRRORS = ["swdyu.com", "embedwish.com", "hanerix.com", "vibuxer.com", "audinifer.com"];
const streamwishStubHosts = new Set(["hgcloud.to", "streamwish.to", "masukestin.com"]);
let streamwishMirrorWinner: string | null = null;

function streamwishFileId(iframeUrl: string): string | null {
  try { return new URL(iframeUrl).pathname.match(/\/(?:e|v|f|d|embed)\/([a-z0-9]+)/i)?.[1] || null; }
  catch { return null; }
}

/** Race the mirrors: last winner first, the rest staggered 500ms apart, first
 *  playable hit wins. Losers finish in the background (each fetch is capped). */
function extractStreamwishMirrors(iframeUrl: string, exceptHost: string): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  const id = streamwishFileId(iframeUrl);
  if (!id) return Promise.resolve(null);
  const order = [...new Set([streamwishMirrorWinner, ...STREAMWISH_MIRRORS].filter((h): h is string => !!h && h !== exceptHost))];
  return new Promise((resolve) => {
    let pending = order.length;
    let deniedCount = 0;
    let done = false;
    if (!pending) { resolve(null); return; }
    order.forEach((host, i) => {
      setTimeout(async () => {
        if (done) { pending--; return; }
        const r = await extractViaHtml(`https://${host}/e/${id}`, "extractStreamwish:mirror").catch(() => null);
        pending--;
        if (r?.denied) deniedCount++;
        if (!done && r?.url && !r.denied) {
          done = true;
          streamwishMirrorWinner = host;
          console.info(`[extractStreamwish] mirror ${host} → ${r.url.slice(0, 120)}`);
          resolve({ url: r.url, type: r.type });
          return;
        }
        // Every mirror answered and at least two say the file is gone: it was
        // deleted — report it instead of burning a 35s capture on it.
        if (!done && pending === 0) resolve(deniedCount >= 2 ? { url: "", type: "mp4", denied: true } : null);
      }, i * 500);
    });
  });
}

async function extractStreamwish(iframeUrl: string, background = false) {
  // streamwish inlines its hls source in a packed-JS blob — the static pass
  // resolves it in well under a second. A loader-stub host goes straight to the
  // mirrors; headless capture (which also rides out Cloudflare challenges)
  // stays the last resort.
  let host = "";
  try { host = new URL(iframeUrl).hostname.replace(/^www\./, "").toLowerCase(); } catch {}
  if (!streamwishStubHosts.has(host)) {
    const direct = await extractViaHtml(iframeUrl, "extractStreamwish");
    if (direct) return direct;
    // Learn new loader hosts: a tiny page with no player is the stub.
    streamwishStubHosts.add(host);
  }
  return (await extractStreamwishMirrors(iframeUrl, host))
    ?? extractViaCapture(iframeUrl, "extractStreamwish", 35000, background);
}

// ok.ru can't be captured by the generic hook: its stream URLs come off
// *.mycdn.me with NO .mp4/.m3u8 extension (…/?expires=…&type=4), so the
// fetch/XHR hook's isVideo() regex never matches. Instead, ok.ru inlines the
// whole player config in a `data-options` attribute whose `flashvars.metadata`
// is (sometimes double-encoded) JSON carrying an `hlsManifestUrl` and a
// `videos` array of progressive MP4s. Fetch the embed HTML and parse it.
async function extractOkru(
  iframeUrl: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  // Normalize to the canonical embed form (works for /video/ and /videoembed/).
  let embedUrl = iframeUrl;
  const idM = iframeUrl.match(/(?:videoembed|video)\/(\d+)/);
  if (idM) embedUrl = `https://ok.ru/videoembed/${idM[1]}`;

  let html = "";
  try {
    const resp = await session.defaultSession.fetch(embedUrl, {
      method: "GET",
      // Bound the fetch — a hung ok.ru edge otherwise held the deduped
      // extraction promise (and every click awaiting it) indefinitely.
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent": VIDEO_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "Referer": "https://ok.ru/",
        "Origin": "https://ok.ru",
        "X-Pantoufa-Proxy": "1",
      },
      redirect: "follow",
      cache: "no-store",
    });
    console.info(`[extractOkru] GET ${embedUrl} → ${resp.status}`);
    if (resp.ok) html = await resp.text();
  } catch (e) {
    console.warn("[extractOkru] HTML fetch failed:", e);
  }

  if (html) {
    // Recover the `data-options` JSON: HTML-entity-decode, then parse. The
    // metadata field is itself a JSON string (occasionally double-escaped).
    const decode = (s: string) =>
      s
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&#92;/g, "\\")
        .replace(/\\u0026/g, "&");
    try {
      // The data-options attribute uses double quotes with &quot; entities for
      // its inner JSON, so everything up to the closing literal " is the value.
      const optM = html.match(/data-options="([^"]*)"/) || html.match(/data-options='([^']*)'/);
      let metaRaw: unknown = null;
      if (optM) {
        const opts = JSON.parse(decode(optM[1]));
        metaRaw = opts?.flashvars?.metadata ?? null;
      }
      // Fallback: pull the metadata JSON string directly if data-options
      // didn't parse (some layouts inline metadata in a separate script).
      if (!metaRaw) {
        const mm = html.match(/"metadata"\s*:\s*"((?:\\.|[^"\\])*)"/);
        if (mm) metaRaw = decode(mm[1]).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
      }
      if (metaRaw) {
        const meta = typeof metaRaw === "string" ? JSON.parse(metaRaw) : metaRaw;
        const hls: string | undefined = meta?.hlsManifestUrl || meta?.hlsMasterPlaylistUrl;
        if (hls) {
          console.info(`[extractOkru] hls manifest → ${hls}`);
          return { url: hls, type: "hls" };
        }
        const videos: Array<{ name?: string; url?: string }> = Array.isArray(meta?.videos) ? meta.videos : [];
        // ok.ru orders videos low→high; prefer the highest progressive MP4.
        const rankName: Record<string, number> = { mobile: 0, lowest: 1, low: 2, sd: 3, hd: 4, full: 5, quad: 6, ultra: 7 };
        const best = videos
          .filter((v) => v?.url)
          .sort((a, b) => (rankName[b.name || ""] ?? 0) - (rankName[a.name || ""] ?? 0))[0];
        if (best?.url) {
          const url = best.url.startsWith("//") ? "https:" + best.url : best.url;
          console.info(`[extractOkru] mp4 (${best.name}) → ${url}`);
          return { url, type: "mp4" };
        }
      }
    } catch (e) {
      console.warn("[extractOkru] parse failed:", e);
    }
    console.info("[extractOkru] no stream URL in HTML");
  }
  return null;
}

// Dean Edwards / p.a.c.k.e.r de-obfuscator. mp4upload wraps its player
// config (including the real .mp4 URL) in an eval(function(p,a,c,k,e,d){…})
// blob; un-pack it so the URL regexes below can see the source.
function unpackPacked(source: string): string {
  // eval(function(p,a,c,k,e,d){…}('PAYLOAD',RADIX,COUNT,'k1|k2|…'.split('|'),0,{}))
  const m = source.match(
    /\}\s*\(\s*'((?:\\.|[^'\\])*)'\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*'((?:\\.|[^'\\])*)'\s*\.split\(\s*'\|'\s*\)/,
  );
  if (!m) return source;
  let payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, "\\");
  const radix = parseInt(m[2], 10);
  let count = parseInt(m[3], 10);
  const keywords = m[4].split("|");
  const toBase = (n: number): string =>
    (n < radix ? "" : toBase(Math.floor(n / radix))) +
    ((n = n % radix) > 35 ? String.fromCharCode(n + 29) : n.toString(36));
  while (count--) {
    if (keywords[count]) {
      payload = payload.replace(
        new RegExp("\\b" + toBase(count) + "\\b", "g"),
        keywords[count],
      );
    }
  }
  return payload;
}

// Decoy / placeholder streams some embeds preload to fool scrapers.
const DECOY_RE = /test-videos\.co\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\.mp4|\/lol\/file\.mp4/i;

// Un-pack EVERY p.a.c.k.e.r blob in a page (unpackPacked only handles the
// first). streamwish/streamruby/share4max pages often carry several eval()
// blobs and the player config isn't always the first one.
function unpackAllPacked(html: string): string[] {
  const out: string[] = [];
  const re = /eval\(function\(p,a,c,k,e,d\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    try {
      const up = unpackPacked(html.slice(m.index));
      if (up && up !== html.slice(m.index)) out.push(up);
    } catch {}
  }
  return out;
}

/**
 * Generic static extractor: fetch the embed page HTML from the main process
 * (correct canonical Referer, playback UA so any minted token stays valid for
 * the <video> that plays it), un-pack packed JS, and regex out the first real
 * .m3u8/.mp4 source. Sub-second when it hits — the headless capture engine is
 * only needed for embeds that compute the URL at runtime.
 *
 * Handles two provider quirks:
 *  - voe-style tiny redirect pages (`window.location.href = '…'`) — followed once.
 *  - voe's base64 `'hls': '…'` source field and its newer obfuscated JSON.
 */
async function extractViaHtml(
  iframeUrl: string,
  label: string,
): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  try {
    let pageUrl = iframeUrl;
    let html = "";
    for (let hop = 0; hop < 2; hop++) {
      const u = new URL(pageUrl);
      const canon = providerRefererForHost(u.hostname) ?? {
        referer: `${u.protocol}//${u.host}/`,
        origin: `${u.protocol}//${u.host}`,
      };
      const headers: Record<string, string> = {
        "User-Agent": PLAYBACK_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        "X-Pantoufa-Proxy": "1",
      };
      // Mobile parity: mobile fetches streamwish-family embeds WITHOUT a
      // Referer (their rotated mirrors tarpit the streamwish.to literal — the
      // same reason the playback branch now uses the video-host root).
      if (!/streamwish|hgcloud|wishfast|wishembed|embedwish|swdyu|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(u.hostname)) {
        headers.Referer = canon.referer;
        headers.Origin = canon.origin;
      }
      let resp: Response;
      try {
        resp = await session.defaultSession.fetch(pageUrl, {
          method: "GET",
          headers,
          redirect: "follow",
          // Carry the defaultSession cookies (Cloudflare clearance, provider
          // session) exactly like the playback proxy does — witanime's gate
          // handoff and the rotating streamwish mirrors both bind to them.
          credentials: "include",
          cache: "no-store",
          // Fail fast on dead/blocked mirrors. Without this a streamwish CDN
          // that TCP-times-out (ERR_CONNECTION_TIMED_OUT) hangs ~2min on the
          // Chromium socket-connect default before we fall through to the
          // headless-capture fallback — 8s is plenty for a reachable embed.
          signal: AbortSignal.timeout(8000),
        });
      } catch (e) {
        // Chromium refuses some cross-origin mirror redirects outright
        // (rubyvidhub.com → nuvorel.top fails with net::ERR_FAILED) — the
        // plain Node client follows them fine. Timeouts don't get a retry.
        if ((e as Error)?.name === "TimeoutError") throw e;
        // Chromium rejects a credentialed cross-origin redirect (rubyvidhub.com
        // → nuvorel.top: net::ERR_FAILED). Retry through Chromium without
        // credentials/Origin FIRST: streamruby binds its stream token to the
        // client stack that fetched the page, and playback runs through
        // Chromium — a Node-fetched page yields a token that 403s there.
        const { Origin: _origin, ...noOrigin } = headers;
        try {
          resp = await session.defaultSession.fetch(pageUrl, {
            method: "GET", headers: noOrigin, redirect: "follow", cache: "no-store", signal: AbortSignal.timeout(8000),
          });
        } catch {
          const { "X-Pantoufa-Proxy": _marker, ...plain } = noOrigin;
          resp = await fetch(pageUrl, { headers: plain, redirect: "follow", signal: AbortSignal.timeout(8000) });
        }
      }
      if (!resp.ok) {
        console.info(`[${label}] static GET ${pageUrl} → ${resp.status}`);
        // Removed file: a definitive failure, not a reason for a 30s capture.
        return resp.status === 404 || resp.status === 410 ? { url: "", type: "mp4", denied: true } : null;
      }
      html = await resp.text();
      // voe serves a tiny stub that client-side-redirects to a mirror domain.
      const redir = html.match(/window\.location\.href\s*=\s*['"](https?:\/\/[^'"]+)['"]/);
      if (redir && hop === 0 && html.length < 4096) {
        pageUrl = redir[1];
        continue;
      }
      break;
    }
    if (!html) return null;

    const haystacks = [html, ...unpackAllPacked(html)];
    const patterns = [
      /(?:file|src)\s*:\s*["']([^"']+\.m3u8[^"']*)["']/i,
      /sources\s*:\s*\[\s*\{[^}]*?(?:file|src)\s*:\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
      // uqload-style bare string array: sources: ["https://…mp4"]
      /sources\s*:\s*\[\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
      /(?:file|src)\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
      /<source[^>]+src\s*=\s*["']([^"']+\.(?:m3u8|mp4)[^"']*)["']/i,
      /(https?:\/\/[^"'\s\\<>]+\.(?:m3u8|mp4)[^"'\s\\<>]*)/i,
    ];
    for (const text of haystacks) {
      for (const re of patterns) {
        const raw = text.match(re)?.[1];
        if (!raw || DECOY_RE.test(raw)) continue;
        let abs = "";
        try { abs = new URL(raw, pageUrl).toString(); } catch { continue; }
        if (!/^https?:\/\//.test(abs)) continue;
        console.info(`[${label}] static HTML hit → ${abs}`);
        return { url: abs, type: /\.m3u8(\?|#|$)/i.test(abs) ? "hls" : "mp4" };
      }
    }
    // voe inline base64 HLS source.
    const hlsB64 = html.match(/['"]hls['"]\s*:\s*['"]([A-Za-z0-9+/=]{40,})['"]/);
    if (hlsB64) {
      try {
        const dec = Buffer.from(hlsB64[1], "base64").toString("utf8");
        if (/^https?:\/\//.test(dec)) {
          console.info(`[${label}] base64 hls hit → ${dec}`);
          return { url: dec, type: "hls" };
        }
      } catch {}
    }
    // voe (2026): ROT13 → strip junk markers → base64 → shift −3 → reverse →
    // base64 → JSON { source: HLS master, direct_access_url: mp4 }.
    const voeJson = html.match(/<script type="application\/json">\s*(\[\s*"[^"]+"\s*\])\s*<\/script>/)?.[1];
    if (voeJson) {
      try {
        let t = String(JSON.parse(voeJson)[0]).replace(/[a-z]/gi, (c) => {
          const base = c <= "Z" ? 65 : 97;
          return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
        });
        for (const junk of ["@$", "^^", "~@", "%?", "*~", "!!", "#&"]) t = t.split(junk).join("");
        t = Buffer.from(t, "base64").toString("utf8");
        t = Array.from(t, (c) => String.fromCharCode(c.charCodeAt(0) - 3)).reverse().join("");
        const cfg = JSON.parse(Buffer.from(t, "base64").toString("utf8")) as { source?: string; direct_access_url?: string };
        const src = [cfg.source, cfg.direct_access_url].find((u) => typeof u === "string" && /^https?:\/\//.test(u));
        if (src) {
          console.info(`[${label}] voe config hit → ${src}`);
          return { url: src, type: /\.m3u8(\?|#|$)/i.test(src) ? "hls" : "mp4" };
        }
      } catch {}
    }
    console.info(`[${label}] static HTML found no source`);
    return null;
  } catch (e) {
    console.warn(`[${label}] static HTML extraction failed:`, e);
    return null;
  }
}

// doodstream: the embed page carries a /pass_md5/… path; GET-ing it (with the
// embed page as Referer) returns the CDN base URL, to which the player appends
// 10 random chars + ?token=<md5 tail>&expiry=<now>. No .mp4 extension on the
// final URL — the proxy's extension-less chunking handles playback.
async function extractDood(
  iframeUrl: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  try {
    const u = new URL(iframeUrl);
    const idM = u.pathname.match(/\/(?:e|d)\/([a-zA-Z0-9]+)/);
    const embedUrl = idM ? `${u.origin}/e/${idM[1]}` : iframeUrl;
    const resp = await session.defaultSession.fetch(embedUrl, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent": PLAYBACK_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Referer": `${u.origin}/`,
        "X-Pantoufa-Proxy": "1",
      },
      redirect: "follow",
      cache: "no-store",
    });
    if (!resp.ok) return null;
    // dood domains rotate via redirects (dood.li → dood.watch …) — pass_md5
    // must be fetched from the FINAL host with the final page as Referer.
    const finalUrl = resp.url || embedUrl;
    const html = await resp.text();
    const md5Path =
      html.match(/\$\.get\(\s*['"](\/pass_md5\/[^'"]+)['"]/)?.[1] ||
      html.match(/['"](\/pass_md5\/[^'"]+)['"]/)?.[1];
    if (!md5Path) {
      console.info("[extractDood] no pass_md5 in embed HTML");
      return null;
    }
    const token = md5Path.split("/").pop() || "";
    const fo = new URL(finalUrl);
    const r2 = await session.defaultSession.fetch(`${fo.origin}${md5Path}`, {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent": PLAYBACK_UA,
        "Referer": finalUrl,
        "X-Pantoufa-Proxy": "1",
      },
      cache: "no-store",
    });
    if (!r2.ok) return null;
    const base = (await r2.text()).trim();
    if (!/^https?:\/\//.test(base)) return null;
    const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let rand = "";
    for (let i = 0; i < 10; i++) rand += alphabet[Math.floor(Math.random() * alphabet.length)];
    const url = `${base}${rand}?token=${token}&expiry=${Date.now()}`;
    console.info(`[extractDood] → ${url}`);
    return { url, type: "mp4" };
  } catch (e) {
    console.warn("[extractDood] failed:", e);
    return null;
  }
}

// ── megamax / mixdrop / XFileSharing (mobile parity 2026-11-29) ─────────────
// megamax aggregates mirrors (earnvids, lulustream, mixdrop, savefiles, voe,
// mp4upload, …). Only mp4upload/voe were tried, one by one, so most episodes
// ended empty after ~10s. Every mirror of every quality now resolves IN
// PARALLEL and the best quality with a live mirror wins. Node fetch on
// purpose: earnvids serves its player only with the embedding site as Referer
// (a bare GET returns a landing page) and Chromium's net stack strips it.
type MirrorResult = { url: string; type: "hls" | "mp4" };

async function fetchEmbedNode(url: string, referer: string | undefined, timeoutMs: number): Promise<{ html: string; finalUrl: string } | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent": PLAYBACK_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return { html: await res.text(), finalUrl: res.url || url };
  } catch {
    return null;
  }
}

function firstMediaUrl(text: string): string | null {
  const t = text.replace(/\\\//g, "/");
  const file = t.match(/(?:file|src)\s*:\s*["'](https?:\/\/[^"']+\.(?:m3u8|mp4)[^"']*)["']/i)?.[1];
  if (file && !DECOY_RE.test(file)) return file;
  for (const m of t.matchAll(/https?:\/\/[^"'\s<>\\]+\.(?:m3u8|mp4)(?:\?[^"'\s<>\\]*)?/gi)) {
    if (!/\/embed|\/e\//i.test(m[0]) && !DECOY_RE.test(m[0])) return m[0];
  }
  return null;
}

/** Packed-JS players (earnvids, lulustream, streamwish clones). */
async function extractPackedNode(url: string, referer?: string): Promise<MirrorResult | null> {
  const page = await fetchEmbedNode(url, referer, 12000);
  if (!page) return null;
  for (const unpacked of unpackAllPacked(page.html)) {
    const media = firstMediaUrl(unpacked);
    if (media) return { url: media, type: /\.m3u8/i.test(media) ? "hls" : "mp4" };
  }
  const plain = firstMediaUrl(page.html);
  return plain ? { url: plain, type: /\.m3u8/i.test(plain) ? "hls" : "mp4" } : null;
}

/** mixdrop: MDCore.wurl (protocol-relative signed MP4) inside the packed player. */
async function extractMixdrop(url: string, referer?: string): Promise<MirrorResult | null> {
  const target = url.replace(/\/f\/([a-z0-9]+)/i, "/e/$1");
  // Without a Referer mixdrop serves a page with no player; the embed's own
  // origin works when no embedding site is known (standalone mixdrop server).
  const page = await fetchEmbedNode(target, referer || `${new URL(target).origin}/`, 12000);
  if (!page) return null;
  for (const text of [page.html, ...unpackAllPacked(page.html)]) {
    const raw = text.match(/MDCore\.wurl\s*=\s*["']([^"']+)["']/)?.[1]?.trim();
    if (!raw) continue;
    const media = raw.startsWith("//") ? `https:${raw}` : raw;
    if (/^https?:\/\//i.test(media) && !DECOY_RE.test(media)) return { url: media, type: "mp4" };
  }
  return null;
}

/** XFileSharing hosts (uqload, savefiles): the embed is a click-to-play form;
 * POST /dl op=embed&file_code=<code> returns the jwplayer page with the HLS. */
async function extractXfs(url: string, referer?: string): Promise<MirrorResult | null> {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  const code = u.pathname.replace(/\.html$/i, "").split("/").pop()?.split("-").pop() || "";
  if (!/^[a-z0-9]{6,}$/i.test(code)) return null;
  try {
    const res = await fetch(`${u.origin}/dl`, {
      method: "POST",
      headers: {
        "User-Agent": PLAYBACK_UA,
        "Content-Type": "application/x-www-form-urlencoded",
        Referer: `${u.origin}/e/${code}`,
        Origin: u.origin,
      },
      body: `op=embed&file_code=${encodeURIComponent(code)}&auto=1&referer=${encodeURIComponent(referer || "")}`,
      signal: AbortSignal.timeout(12000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    const plain = html.match(/sources\s*:\s*\[\s*\{\s*file\s*:\s*["'](https?:\/\/[^"']+)["']/)?.[1];
    const media = plain || unpackAllPacked(html).map(firstMediaUrl).find(Boolean) || firstMediaUrl(html);
    return media ? { url: media, type: /\.m3u8/i.test(media) ? "hls" : "mp4" } : null;
  } catch {
    return null;
  }
}

async function probeMirrorMedia(url: string, embed: string, hls: boolean): Promise<boolean> {
  const ref = /mp4upload/i.test(new URL(url).hostname) ? "https://www.mp4upload.com/" : new URL(embed).origin + "/";
  const result = await probeStream(url, (target, range, signal) => fetch(target, {
    headers: { "User-Agent": PLAYBACK_UA, "Accept-Language": "en-US,en;q=0.9", Referer: ref,
      ...(range ? { Range: range } : {}) },
    signal,
  }), 6000, hls);
  return result.ok;
}

function withDeadline<T>(promise: Promise<T | null>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), ms);
    promise.then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); resolve(null); });
  });
}

function firstFulfilled<T>(promises: Promise<T>[]): Promise<T | null> {
  if (!promises.length) return Promise.resolve(null);
  return new Promise((resolve) => {
    let pending = promises.length;
    for (const p of promises) p.then(resolve, () => { if (--pending === 0) resolve(null); });
  });
}

async function resolveMegamaxMirror(url: string, driverRaw: string, referer: string): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  const driver = driverRaw.toLowerCase();
  const host = new URL(url).hostname.toLowerCase();
  // A mirror is only followed to the host its driver names.
  if (driver === "mp4upload") return /(^|\.)mp4upload\.com$/.test(host) ? extractMp4upload(url) : null;
  if (driver === "voe") return /voe\./.test(host) ? extractViaHtml(url, "share4max:voe") : null;
  if (driver === "mixdrop" || /mixdrop|mxdrop|mixdrp|mdbekjwqa|mdy48tn97/.test(host)) return extractMixdrop(url, referer);
  if (driver === "savefiles" || /(^|\.)savefiles\.com$|uqload/.test(host)) return extractXfs(url, referer);
  if (["earnvids", "lulustream", "streamwish", "filemoon"].includes(driver)) return extractPackedNode(url, referer);
  // byse (SPA) / Fileserve ("Video mod is disabled") have no static player.
  return null;
}

async function extractShare4max(iframeUrl: string): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  try {
    // /e/<id> serves no Inertia payload; /iframe/<id> is the same file.
    try {
      const u = new URL(iframeUrl);
      const id = /(^|\.)megamax\.me$/i.test(u.hostname) ? u.pathname.match(/^\/(?:e|iframe|f|v)\/([A-Za-z0-9]+)/)?.[1] : null;
      if (id) iframeUrl = `https://megamax.me/iframe/${id}`;
    } catch {}
    const response = await session.defaultSession.fetch(iframeUrl, { signal: AbortSignal.timeout(8000), headers: { "User-Agent": PLAYBACK_UA } });
    if (!response.ok) { console.info('[share4max] page status', response.status); return null; }
    const html = await response.text();
    const data = html.match(/<script\b[^>]*data-page=["']app["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
    if (!data) { console.info('[share4max] missing manifest'); return null; }
    const page = JSON.parse(data);
    const pageUrl = response.url || iframeUrl;
    const manifest = await session.defaultSession.fetch(pageUrl, {
      signal: AbortSignal.timeout(10000),
      headers: { "User-Agent": PLAYBACK_UA, "X-Inertia": "true", "X-Inertia-Version": page.version,
        "X-Inertia-Partial-Component": page.component, "X-Inertia-Partial-Data": "streams", "X-Requested-With": "XMLHttpRequest", "X-Pantoufa-Proxy": "1" },
    });
    if (!manifest.ok) { console.info('[share4max] streams status', manifest.status); return null; }
    const streams = (await manifest.json())?.props?.streams?.data;
    if (!Array.isArray(streams)) return null;
    const referer = (() => { try { return new URL(pageUrl).origin + "/"; } catch { return "https://megamax.me/"; } })();
    let mirrors = 0, removed = 0;
    const groups = (streams as any[])
      .filter((stream) => Array.isArray(stream?.mirrors))
      .sort((a, b) => (parseInt(b.label) || 0) - (parseInt(a.label) || 0))
      .map((stream) => firstFulfilled((stream.mirrors as any[]).map(async (mirror) => {
        if (typeof mirror?.link !== "string") throw new Error("no link");
        const url = new URL(mirror.link, pageUrl).toString();
        const resolved = await withDeadline(resolveMegamaxMirror(url, String(mirror.driver || ""), referer), 12000);
        // Only mirrors that answered count toward "every file was removed":
        // an unsupported host (byse) or a transient miss is not a deletion.
        if (resolved) { mirrors++; if (resolved.denied) removed++; }
        if (!resolved?.url || !await probeMirrorMedia(resolved.url, url, resolved.type === "hls")) throw new Error("unplayable");
        allowHost(resolved.url);
        return resolved as MirrorResult;
      })));
    for (const group of groups) {
      const winner = await group;
      if (winner) { console.info('[share4max] →', new URL(winner.url).host); return winner; }
    }
    if (mirrors > 0 && removed === mirrors) return { url: "", type: "mp4", denied: true };
  } catch (error) { console.info('[share4max] request failed', String(error)); }
  return null;
}

// VK embeds publish progressive quality keys and an optional HLS manifest.
async function extractVk(
  iframeUrl: string,
  background = false,
): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  try {
    const canonical = new URL(iframeUrl);
    if (canonical.hostname === "vkvideo.ru") canonical.hostname = "vk.com";
    const resp = await session.defaultSession.fetch(canonical.toString(), {
      method: "GET",
      signal: AbortSignal.timeout(8000),
      headers: {
        "User-Agent": PLAYBACK_UA,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Referer": "https://vk.com/",
        "Origin": "https://vk.com",
        "X-Pantoufa-Proxy": "1",
      },
      redirect: "follow",
      cache: "no-store",
    });
    if (!resp.ok) return null;
    let html = await resp.text();
    // vk's embed is now a single-page app: the static HTML carries no stream
    // URLs, only an anonymous API token the app then uses for video.get. Make
    // the same call — its JSON has the familiar mp4_<q>/hls/failover_host keys.
    if (!/"(?:url|mp4_)\d{3,4}"\s*:/.test(html)) {
      const token = html.match(/"access_token"\s*:\s*"(anonym\.[^"]+)"/)?.[1];
      const oid = canonical.searchParams.get("oid");
      const id = canonical.searchParams.get("id");
      const hash = canonical.searchParams.get("hash");
      if (token && oid && id) {
        try {
          const api = await session.defaultSession.fetch("https://api.vk.com/method/video.get?v=5.289&client_id=6287487", {
            method: "POST",
            headers: {
              "User-Agent": PLAYBACK_UA,
              "Content-Type": "application/x-www-form-urlencoded",
              "Referer": "https://vk.com/",
              "Origin": "https://vk.com",
              "X-Pantoufa-Proxy": "1",
            },
            body: new URLSearchParams({ videos: [oid, id, hash].filter(Boolean).join("_"), access_token: token }).toString(),
            signal: AbortSignal.timeout(8000),
            cache: "no-store",
          });
          if (api.ok) html += "\n" + (await api.text());
        } catch (e) {
          console.warn("[extractVk] video.get failed:", e);
        }
      }
    }
    const unesc = (s: string) => s.replace(/\\\//g, "/").replace(/\\u0026/g, "&").replace(/&amp;/g, "&");
    const candidates: { q: number; url: string }[] = [];
    const re = /"(?:url|mp4_)(\d{3,4})"\s*:\s*"([^"]+)"/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const q = parseInt(m[1], 10);
      const url = unesc(m[2]);
      if (!/^https?:\/\//.test(url) || DECOY_RE.test(url)) continue;
      candidates.push({ q, url });
    }
    const failover = html.match(/"failover_host"\s*:\s*"([^"]+)"/)?.[1];
    if (failover && /(^|\.)(?:vkuser\.net|okcdn\.ru)$/i.test(failover)) {
      for (const candidate of [...candidates]) {
        const alternate = new URL(candidate.url);
        if (!/(^|\.)(?:vkuser\.net|okcdn\.ru)$/i.test(alternate.hostname)) continue;
        alternate.hostname = failover;
        candidates.push({ q: candidate.q, url: alternate.toString() });
      }
    }
    const unreachable = new Set<string>();
    let answered = false;
    for (const candidate of candidates.sort((a, b) => b.q - a.q)) {
      const host = new URL(candidate.url).hostname;
      if (unreachable.has(host)) continue;
      try {
        const probe = await fetch(candidate.url, { headers: { "User-Agent": PLAYBACK_UA, Referer: "https://vk.com/", Range: "bytes=0-1" }, signal: AbortSignal.timeout(4000) });
        answered = true;
        await probe.body?.cancel();
        if (!mediaResponse(probe)) continue;
        return { url: candidate.url, type: "mp4" };
      } catch { unreachable.add(host); }
    }
    // Every vk CDN host (primary AND failover) timed out: the network can't
    // reach vk video at all (common on some ISPs). The headless capture and
    // the iframe would hit the same dead CDN for ~40s — fail now so the
    // player moves straight to the next server.
    if (candidates.length && !answered) {
      console.info("[extractVk] vk video CDN unreachable from this network");
      return { url: "", type: "mp4", denied: true };
    }
    if (candidates.length) return extractViaCapture(iframeUrl, "extractVk", 30000, background);
    const hls = html.match(/"hls(?:_fmp4)?"\s*:\s*"([^"]+)"/);
    if (hls) {
      const url = unesc(hls[1]);
      if (/^https?:\/\//.test(url)) {
        console.info(`[extractVk] hls → ${url}`);
        return { url, type: "hls" };
      }
    }
    console.info("[extractVk] no stream URL in embed HTML");
    return null;
  } catch (e) {
    console.warn("[extractVk] failed:", e);
    return null;
  }
}

/* ── Anime4up CDN (anime4up1 / anime4up2) ──────────────────────────────
 * The featured servers (Anime4up-S1/S2) embed a VnxPlayer page on a rotating
 * *.shop host whose STATIC HTML carries the HLS master URL:
 *     let streamUrl = "https://cdnN.….shop/?token=…"
 * The master lists 360p/720p/1080p variants, each with its own signed token.
 * Pass the master to hls.js so playback adapts to the connection. The generic
 * headless capture never recognised this private host/URL shape, which is why anime4up1/2 "didn't work"; one plain GET each
 * resolves them. */
function parseAnime4upStreamUrl(html: string): string | null {
  const m = String(html || "").match(/(?:let|const|var)\s+streamUrl\s*=\s*["']([^"']+)["']/i);
  if (!m) return null;
  const raw = m[1].replace(/\\\//g, "/").trim();
  return /^https?:\/\//i.test(raw) ? raw : null;
}

type MediaSubtitle = { url: string; label?: string; lang?: string };

// Extract a top-level `key = [...]` JSON array with a string-aware bracket scan
// (the tracks array nests a `fallbacks` array, so a non-greedy regex stops at
// the inner closing bracket).
function jsonArrayAfter(src: string, key: string): string | null {
  const at = src.search(new RegExp(`(?:let|const|var)\\s+${key}\\s*=\\s*`, "i"));
  if (at < 0) return null;
  const start = src.indexOf("[", at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  let quote = "";
  for (let i = start; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = true; quote = ch; continue; }
    if (ch === "[") depth++;
    else if (ch === "]") { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  return null;
}

// The player page ships the Arabic subtitle as a sidecar VTT (its HLS master
// has no subtitle rendition), so the custom player must load it explicitly.
function parseAnime4upSubtitles(html: string): MediaSubtitle[] {
  const raw = jsonArrayAfter(String(html || ""), "tracks");
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw.replace(/\\\//g, "/"));
    const out: MediaSubtitle[] = [];
    const seen = new Set<string>();
    for (const track of Array.isArray(arr) ? arr : []) {
      const url = String(track?.file || "").replace(/\\\//g, "/").trim();
      if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
      seen.add(url);
      out.push({
        url,
        label: track?.label ? String(track.label) : undefined,
        lang: track?.srclang ? String(track.srclang) : undefined,
      });
    }
    return out;
  } catch {
    return [];
  }
}

// The page also lists its edge CDN hosts; allow them before the playlist fetch
// so the ad heuristic can't cancel them.
function anime4upEdgeHosts(html: string): string[] {
  const raw = jsonArrayAfter(String(html || ""), "edgeHosts");
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw.replace(/\\\//g, "/"));
    return (Array.isArray(arr) ? arr : []).map((h) => String(h || "")).filter(Boolean);
  } catch {
    return [];
  }
}

// anime4up's canonical host (w1.anime4up.rest) now 307-redirects every path to
// a throwaway mirror (4u.dvcei4b.shop, 4y.dr71rvt.shop, …) that rotates without
// notice, and every link on the mirror's pages is absolute on the mirror. Those
// .shop hosts tripped the ad heuristic (requests cancelled) and the renderer
// recognises anime4up URLs by the "anime4up" hostname — so a mirror episode URL
// was treated as an unknown site, sent to the headless scraper and blocked
// there: anime4up servers silently vanished. Learn the mirror from the
// redirect, fetch it directly (no 307 hop per request), allow it past the ad
// filter, and hand the renderer HTML whose mirror links are rewritten back to
// the canonical host so every existing anime4up check keeps working.
const UP4_CANON_HOST = "w1.anime4up.rest";
const up4MirrorHosts = new Set<string>();
let up4ActiveMirror: string | null = null;
function isUp4Host(host: string): boolean {
  host = (host || "").toLowerCase();
  return /(^|\.)animee?4up\.[a-z]+$/.test(host) || up4MirrorHosts.has(host);
}
function noteUp4Mirror(fromUrl: string, toUrl: string | null | undefined): void {
  try {
    const from = new URL(fromUrl).hostname.toLowerCase();
    const to = new URL(String(toUrl || ""), fromUrl).hostname.toLowerCase();
    if (!isUp4Host(from) || !to || to === from || /anime4up/.test(to)) return;
    if (up4ActiveMirror !== to) console.info(`[up4-mirror] ${from} → ${to}`);
    up4MirrorHosts.add(to);
    up4ActiveMirror = to;
    allowHost(`https://${to}/`);
  } catch {}
}
// Canonical anime4up URL → the live mirror, so a fetch skips the 307 hop.
function up4FetchUrl(raw: string): string {
  try {
    const u = new URL(raw);
    if (up4ActiveMirror && u.hostname.toLowerCase() === UP4_CANON_HOST) {
      u.hostname = up4ActiveMirror;
      return u.toString();
    }
  } catch {}
  return raw;
}
function canonicalizeUp4Html(html: string): string {
  if (!up4MirrorHosts.size) return html;
  let out = html;
  for (const host of up4MirrorHosts) {
    out = out.split(`https://${host}`).join(`https://${UP4_CANON_HOST}`)
      .split(`https:\/\/${host}`).join(`https:\/\/${UP4_CANON_HOST}`)
      .split(`//${host}/`).join(`//${UP4_CANON_HOST}/`);
  }
  return out;
}

// Chromium (and session fetch) rides the forced DoH resolver below. On several
// ISPs that resolver answers for Cloudflare-hosted source domains with the
// carrier's PARKED anycast IPs (measured live: w1.anime4up.rest and the
// rotating *.shop player hosts → 188.114.96/97.x, connection black-holes for
// the full timeout; the OS resolver → 104.21.x / 172.67.x, 200 OK in <1s).
// Node's fetch resolves through the OS resolver, so every privileged GET that
// Chromium cannot reach is retried here — that is what keeps anime4up
// discovery and its featured servers alive on those networks.
async function fetchViaSystemDns(
  target: string,
  headers: Record<string, string>,
  timeout: number,
): Promise<string | null> {
  try {
    const resp = await fetch(target, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(timeout),
    });
    if (resp.url && resp.url !== target) noteUp4Mirror(target, resp.url);
    if (!resp.ok) return null;
    return (await resp.text()).replace(/\\\//g, "/");
  } catch (e) {
    console.warn(`[fetchViaSystemDns] failed for ${target}:`, e);
    return null;
  }
}

// ── Host throttle: shared per-hostname cooldown after a rate-limit ───────
// A burst of retries against a host that already answered 429 is what turns a
// transient rate-limit into a long blackhole. Player-page/source fetches await
// this cooldown before hitting the network, and record the server's own
// Retry-After window when they get throttled.
const hostThrottleUntil = new Map<string, number>();

function hostFrom(urlOrHost: string): string {
  try { return new URL(urlOrHost).hostname.toLowerCase(); } catch { return urlOrHost.toLowerCase(); }
}

function noteHostThrottle(host: string, retryAfterMs: number | null): void {
  hostThrottleUntil.set(host, Date.now() + Math.min(Math.max(retryAfterMs ?? 1500, 1500), 30_000));
}

function hostCooldownRemaining(host: string): number {
  const until = hostThrottleUntil.get(host);
  if (!until) return 0;
  const remaining = until - Date.now();
  if (remaining <= 0) { hostThrottleUntil.delete(host); return 0; }
  return remaining;
}

// Cloudflare FIREWALL blocks ("Sorry, you have been blocked"). anime3rb.com and
// video.vid3rb.com serve this to some networks (late 2026). The HTTP paths only
// note that they SAW it (firewallSeenUntil): a real browser often still passes,
// so a host is marked hard-blocked only after the provider browser is refused
// too (see anime3rbFallback). Then it is skipped for 10 min — Cloudflare's
// per-IP rulings cycle in minutes — and one request re-probes it.
const HARD_BLOCK_MS = 10 * 60_000;
const FIREWALL_SEEN_MS = 2 * 60_000;
const hardBlockedUntil = new Map<string, number>();
const firewallSeenUntil = new Map<string, number>();
function noteFirewallSeen(url: string): void {
  const h = hardBlockHost(url);
  if (h) firewallSeenUntil.set(h, Date.now() + FIREWALL_SEEN_MS);
}
function firewallSeenRecently(url: string): boolean {
  const h = hardBlockHost(url);
  return !!h && (firewallSeenUntil.get(h) ?? 0) > Date.now();
}
function looksLikeCfHardBlock(html: string): boolean {
  return /Sorry, you have been blocked|You are unable to access|id=["']cf-error-details["'][\s\S]{0,4000}?(block_headline|Why have I been blocked)/i.test(html);
}
function hardBlockHost(url: string): string | null {
  try { return new URL(url).hostname.toLowerCase(); } catch { return null; }
}
function isHostHardBlocked(url: string): boolean {
  const h = hardBlockHost(url);
  return !!h && (hardBlockedUntil.get(h) ?? 0) > Date.now();
}
function noteHostHardBlock(url: string): void {
  const h = hardBlockHost(url);
  if (!h) return;
  if (!isHostHardBlocked(url)) console.warn(`[cf] ${h} is firewall-blocked (browser refused too); skipping it for 10 min`);
  hardBlockedUntil.set(h, Date.now() + HARD_BLOCK_MS);
  // A confirmed ban: the automatic WARP bypass decides whether to engage.
  void bypass().noteConfirmedBlock(h);
}
function clearHostHardBlock(url: string): void {
  const h = hardBlockHost(url);
  if (h) {
    hardBlockedUntil.delete(h);
    firewallSeenUntil.delete(h);
  }
}

async function awaitHostCooldown(urlOrHost: string, capMs = 5000): Promise<void> {
  const remaining = hostCooldownRemaining(hostFrom(urlOrHost));
  if (remaining > 0) await new Promise((r) => setTimeout(r, Math.min(remaining, capMs)));
}

// Server-requested retry delay (Retry-After in seconds or as an HTTP-date).
// Module-level so the extractors below can record cooldowns as well.
function retryAfterMs(header: string | null, capMs = 10_000): number {
  if (!header) return 0;
  const trimmed = header.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(capMs, seconds * 1000);
  const date = Date.parse(trimmed);
  return Number.isFinite(date) ? Math.min(capMs, Math.max(0, date - Date.now())) : 0;
}

// Concurrent pantoufa:direct-extract calls for one provider+URL share a single
// extraction instead of firing identical request bursts at the provider.
const directExtractInFlight = new Map<string, Promise<{ url: string; type: "hls" | "mp4"; subtitles?: MediaSubtitle[]; denied?: boolean } | null>>();

function dedupeInFlight<T>(map: Map<string, Promise<T>>, key: string, factory: () => Promise<T>): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const pending = factory();
  map.set(key, pending);
  const settle = () => { if (map.get(key) === pending) map.delete(key); };
  pending.then(settle, settle);
  return pending;
}

// A parsed VnxPlayer master URL is only useful if its edge actually serves a
// playlist. Measured live (2026-09): anime4up's rotating cdn1 edge answered
// every token — including one cdn2 served fine — with 403 + a non-playlist
// body (no #EXTM3U, no x-vnx-worker-version), while cdn2 served HLS normally.
// The page-level refusal check never sees this, so anime4up1 "loaded" and then
// burned the player's proxy/re-extract budget on a URL that could never play.
// Range-probe the first bytes (site's DoH stack first, OS resolver second).
// Tri-state: "dead" only when an edge actually ANSWERED without a playlist —
// an unanswered probe (timeout, tarpit) is "unknown" and must not mark a
// playable server dead.
async function anime4upStreamAlive(streamUrl: string): Promise<"alive" | "dead" | "unknown"> {
  const headers = { "User-Agent": PLAYBACK_UA, Accept: "*/*", Range: "bytes=0-8191" };
  let answered = false;
  try {
    const res = await session.defaultSession.fetch(streamUrl, {
      headers,
      redirect: "follow",
      cache: "no-store",
      signal: AbortSignal.timeout(4000),
    });
    answered = true;
    if ((res.ok || res.status === 206) && /#EXTM3U/i.test(await res.text())) return "alive";
    return "dead";
  } catch {}
  try {
    const res = await fetch(streamUrl, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(4000),
    });
    answered = true;
    if ((res.ok || res.status === 206) && /#EXTM3U/i.test((await res.text()).replace(/\\\//g, "/"))) return "alive";
    return "dead";
  } catch {}
  return answered ? "dead" : "unknown";
}

async function extractAnime4upCdn(
  iframeUrl: string,
): Promise<{ url: string; type: "hls"; subtitles?: MediaSubtitle[]; denied?: boolean } | null> {
  // VnxPlayer distinguishes the canonical featured-server path (trailing slash)
  // from the slash-less form and serves its "domain not authorized" refusal for
  // the latter. The renderer used to store slash-stripped URLs, so restore the
  // slash here too — this is the network boundary, and a stored URL from an
  // older build (or any future caller) must still reach the real player.
  try {
    const u = new URL(iframeUrl);
    if (/\/Anime4up-S\d\/mal\/\d+\/\d+\/(?:sub|dub)$/i.test(u.pathname)) {
      u.pathname += "/";
    }
    // The redirecting host now serves several server numbers, including S4.
    if (/^\/Anime4up-S\d+\/mal\/\d+\/\d+\/(?:sub|dub)\/$/i.test(u.pathname))
      u.host = up4ActiveMirror || UP4_CANON_HOST;
    iframeUrl = u.toString();
  } catch {}
  allowHost(iframeUrl);
  const fetchPlayerPage = async (url: string, timeout: number): Promise<string | null> => {
    await awaitHostCooldown(url);
    const headers = {
      "User-Agent": PLAYBACK_UA,
      "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "ar,en;q=0.9",
    };
    // Request the player as a link from the current episode site.
    const page = await fetchViaSystemDns(url, {
      ...headers, Referer: new URL(url).origin + "/",
    }, Math.min(timeout, 5000));
    if (page && parseAnime4upStreamUrl(page)) return page;
    const viaEdge = await fetchSourceViaWorkingEdge(url, headers, timeout);
    if (viaEdge && parseAnime4upStreamUrl(viaEdge)) return viaEdge;
    if (page || viaEdge) return page || viaEdge;
    try {
      const resp = await session.defaultSession.fetch(url, {
        method: "GET",
        signal: AbortSignal.timeout(timeout),
        headers: { ...headers, "X-Pantoufa-Proxy": "1" },
        redirect: "follow",
        cache: "no-store",
      });
      const retryAfter = retryAfterMs(resp.headers.get("retry-after"));
      if (resp.status === 429 || (resp.status === 503 && retryAfter > 0))
        noteHostThrottle(hostFrom(url), retryAfter);
      if (resp.ok) return (await resp.text()).replace(/\\\//g, "/");
    } catch (e) {
      console.warn(`[extractAnime4upCdn] chromium page fetch failed (${timeout}ms):`, e);
    }
    return fetchViaSystemDns(url, headers, timeout);
  };
  // Follow only sibling links for this exact MAL title, episode and language.
  function siblingFor(page: string) {
    const u = new URL(iframeUrl);
    const match = u.pathname.match(/^\/Anime4up-S(\d+)(\/mal\/\d+\/\d+\/(?:sub|dub)\/)$/i);
    if (!match) return null;
    const listed = page.match(/\/Anime4up-S\d+\/mal\/\d+\/\d+\/(?:sub|dub)\//gi) || [];
    const sibling = listed.find(p => p !== u.pathname && p.endsWith(match[2]));
    if (!sibling && !/^[12]$/.test(match[1])) return null;
    u.pathname = sibling || "/Anime4up-S" + (match[1] === "1" ? "2" : "1") + match[2];
    return u.toString();
  }
  let html = "";
  let refused = false;
  for (const timeout of [6000, 12000]) {
    const page = await fetchPlayerPage(iframeUrl, timeout);
    if (!page) continue;
    html = page;
    refused = /mp-denied/i.test(page) && !parseAnime4upStreamUrl(page);
    break;
  }
  let stream = parseAnime4upStreamUrl(html);
  const primaryStream = stream;
  let streamDead = false;
  // The stream edge can be dead independently of the page (see
  // anime4upStreamAlive): probe it so a dead primary falls through to the
  // sibling here instead of reaching the player and failing there. allowHost
  // FIRST — the probe runs through the session and the rotating .shop CDN
  // hosts are ad-blocked until allowed.
  if (stream) {
    allowHost(stream);
    if ((await anime4upStreamAlive(stream)) === "dead") {
      console.info(`[extractAnime4upCdn] stream edge not answering for ${iframeUrl}, trying sibling`);
      stream = null;
      streamDead = true;
    }
  }
  // Only when the primary page actually loaded (refusal or a dead stream
  // edge) — a totally unreachable site means the sibling won't answer either.
  const siblingUrl = !stream && html ? siblingFor(html) : null;
  if (!stream && html && siblingUrl && siblingUrl !== iframeUrl) {
    allowHost(siblingUrl);
    const page = await fetchPlayerPage(siblingUrl, 8000);
    const siblingStream = page ? parseAnime4upStreamUrl(page) : null;
    if (siblingStream && siblingStream !== primaryStream) {
      allowHost(siblingStream);
      // "unknown" (unanswered probe) is attempted — better than a known-dead
      // primary; only a definitive dead answer skips it.
      if ((await anime4upStreamAlive(siblingStream)) !== "dead") {
        console.info(`[extractAnime4upCdn] sibling has a live stream: ${siblingUrl}`);
        html = page as string;
        stream = siblingStream;
      }
    }
  }
  if (!stream) {
    // VnxPlayer's "this domain is not authorized" page, or a stream edge that
    // answered nothing even through the sibling. Either way THIS server can't
    // play right now, so the caller must NOT fall back to the iframe — that
    // would paint the refusal / a dead player inside the app. Report it as
    // denied and let the player mark the server broken and switch.
    if (refused || streamDead) {
      console.info(`[extractAnime4upCdn] no playable stream for this server: ${iframeUrl}`);
      return { url: "", type: "hls", denied: true };
    }
    return null;
  }
  const subtitles = parseAnime4upSubtitles(html);
  // Keep the master playlist so hls.js can switch quality when bandwidth drops.
  // Pinning the highest variant made these servers stall on slower connections.
  allowHost(stream);
  for (const host of anime4upEdgeHosts(html)) allowHost(`https://${host}/`);
  if (subtitles.length) for (const track of subtitles) allowHost(track.url);
  return { url: stream, type: "hls", subtitles };
}

// Some ISPs and poisoned resolvers answer for the Cloudflare-hosted source
// domains with anycast addresses that never serve the site (measured live: BOTH
// dns.google AND the OS resolver return 188.114.96/97.x for w1.anime4up.rest
// and anime3rb.com — the TCP connection black-holes for the full timeout, while
// Cloudflare's own DoH resolves the same names to a reachable edge: 200 OK in
// <1s). A reachable edge still serves both TLS hostnames; collect candidates
// from BOTH resolvers with Cloudflare's answers first, probe them in order, and
// let the first one that actually answers serve the request. TLS verification
// remains against the requested hostname.
let sourceEdgeIpsPromise: Promise<string[]> | null = null;

async function resolveSourceEdgeIps(): Promise<string[]> {
  const ask = async (base: string): Promise<string[]> => {
    try {
      const res = await fetch(`${base}?name=w1.anime4up.rest&type=A`, {
        headers: { accept: "application/dns-json" },
        signal: AbortSignal.timeout(3000),
      });
      const dns = (await res.json()) as { Answer?: { data?: string }[] };
      return (dns.Answer || []).map((a) => a.data || "").filter((ip) => isIP(ip) === 4);
    } catch {
      return [];
    }
  };
  const [cf, google] = await Promise.all([
    ask("https://cloudflare-dns.com/dns-query"),
    ask("https://dns.google/resolve"),
  ]);
  return [...new Set([...cf, ...google])];
}

const EDGE_REDIRECT = "\u0000redirect:";
async function fetchSourceViaWorkingEdge(url: string, headers: Record<string, string>, timeout: number, hops = 0): Promise<string | null> {
  try {
    const parsed = new URL(url);
    if (parsed.hostname !== "anime3rb.com" && !isUp4Host(parsed.hostname)) return null;
    sourceEdgeIpsPromise ||= resolveSourceEdgeIps().catch(() => [] as string[]);
    const ips = await sourceEdgeIpsPromise;
    if (ips.length === 0) { sourceEdgeIpsPromise = null; return null; }
    // A black-holed candidate must not eat the caller's whole budget probing it.
    const perIpTimeout = Math.min(timeout, 2500);
    const candidates = ips.slice(0, 3);
    const probeIp = (ip: string) => new Promise<string | null>((resolve) => {
      const req = https.get(url, {
        headers,
        timeout: perIpTimeout,
        lookup: (_host, options, callback) => {
          if (options.all) callback(null, [{ address: ip, family: 4 }]);
          else callback(null, ip, 4);
        },
      }, (res) => {
        const playerDenial = isUp4Host(parsed.hostname) && /^\/Anime4up-S[12]\//i.test(parsed.pathname) && res.statusCode === 403;
        // The edge answered with anime4up's mirror redirect — that IS an answer
        // (the edge works); follow it below instead of writing the edge off.
        const location = res.headers?.location;
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && location && isUp4Host(parsed.hostname)) {
          res.resume();
          resolve(EDGE_REDIRECT + new URL(location, url).toString());
          return;
        }
        // anime3rb's Cloudflare FIREWALL page: note it so this request skips the other
        // HTTP stacks and the provider browser decides (see anime3rbFallback).
        if (res.statusCode === 403 && !playerDenial) {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c: string) => { if (body.length < 64 * 1024) body += c; });
          res.on("end", () => { if (looksLikeCfHardBlock(body)) noteFirewallSeen(url); resolve(null); });
          res.on("error", () => resolve(null));
          return;
        }
        if (res.statusCode !== 200 && !playerDenial) { res.resume(); resolve(null); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 4 * 1024 * 1024) { req.destroy(); return; }
          chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
        res.on("error", () => resolve(null));
      });
      req.on("error", () => resolve(null));
      req.on("timeout", () => req.destroy());
    });
    // Hedged probing: a black-holed anycast edge used to burn its full 2.5s
    // timeout before the next candidate was even tried (up to 7.5s added to
    // every anime4up/anime3rb fetch). Start the next candidate when the
    // current one fails OR after a short stagger — the first answer wins, and
    // an unanswered parked IP never blocks the reachable edge.
    const results: (string | null)[] = new Array(candidates.length).fill(null);
    const launched = new Set<number>();
    await new Promise<void>((resolve) => {
      let done = false;
      let settled = 0;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const finish = () => {
        if (done) return;
        done = true;
        for (const timer of timers) clearTimeout(timer);
        resolve();
      };
      const settle = (i: number, body: string | null) => {
        if (done) return;
        results[i] = body;
        settled++;
        if (body !== null) { finish(); return; }
        launch(i + 1);
        // Every launched candidate failed → settle null. Without this the
        // promise never resolved when all candidates black-holed (the exact
        // scenario this function exists for) and the caller hung forever.
        if (settled === candidates.length) finish();
      };
      const launch = (i: number) => {
        if (done || launched.has(i) || i >= candidates.length) return;
        launched.add(i);
        probeIp(candidates[i]).then(
          (body) => settle(i, body),
          () => settle(i, null),
        );
      };
      launch(0);
      for (let i = 1; i < candidates.length; i++) {
        timers.push(setTimeout(() => launch(i), 400 * i));
      }
    });
    const winner = results.findIndex((body) => body !== null);
    if (winner >= 0) {
      // Self-calibrating: keep the edge that answered at the front of the list.
      const ip = candidates[winner];
      sourceEdgeIpsPromise = Promise.resolve([ip, ...ips.filter((x) => x !== ip)]);
      const body = results[winner] as string;
      if (body.startsWith(EDGE_REDIRECT)) {
        const next = body.slice(EDGE_REDIRECT.length);
        noteUp4Mirror(url, next);
        return hops < 2 ? fetchSourceViaWorkingEdge(next, headers, timeout, hops + 1) : null;
      }
      return body;
    }
    // Every candidate black-holed — drop the memo so the next call re-resolves.
    sourceEdgeIpsPromise = null;
    return null;
  } catch { return null; }
}

// ── Network-change recovery ──────────────────────────────────────────────
// Chromium caches DoH answers and pools TCP/HTTP2 sockets in the shared
// defaultSession. After the user switches networks mid-session (Wi-Fi →
// hotspot / tethering, unplug, wake from sleep), that stale state can keep
// every session.fetch / net.fetch path failing — the video proxy, direct
// extraction, the wit-servers handshake, the scraper slot windows — while the
// Node/system-DNS fallbacks (fetch-html etc.) keep working. That is exactly
// the "some servers stop working after changing connection, until an app
// restart" symptom. The mobile app has no shared session and re-resolves per
// request, so it recovers on its own; this is the desktop equivalent: detect
// the switch, flush the stale network state, and tell the renderer to drop
// its negative caches and re-run server discovery.
const DOH_SERVERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/dns-query",
  "https://dns.quad9.net/dns-query",
];

// Virtual adapters (Hyper-V/WSL/Docker/VPN tunnels) appear and disappear with
// no real connectivity change — counting them would reset healthy streams.
const VIRTUAL_ADAPTER_RE = /hyper-v|vethernet|wsl|docker|vmware|virtualbox|tailscale|zerotier|wireguard|openvpn|tap-|tun\d|radmin|ngrok|loopback|bluetooth/i;

async function probeDoh(): Promise<boolean> {
  const results = await Promise.all(
    DOH_SERVERS.map(async (server) => {
      try {
        const res = await fetch(`${server}?name=example.com&type=A`, {
          headers: { accept: "application/dns-json" },
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) return false;
        // A captive portal can answer 200 with junk — require a real record.
        const json = (await res.json().catch(() => null)) as { Answer?: unknown[] } | null;
        const answers = json?.Answer;
        return Array.isArray(answers) && answers.length > 0;
      } catch {
        return false;
      }
    }),
  );
  return results.some(Boolean);
}

// Any HTTP answer through the OS resolver proves the system DNS + a neutral
// host are usable (the mobile app's generate_204 probe).
async function probeSystemResolver(): Promise<boolean> {
  try {
    const res = await fetch("https://www.gstatic.com/generate_204", {
      signal: AbortSignal.timeout(4000),
      cache: "no-store",
    });
    return res.ok || res.status === 204;
  } catch {
    return false;
  }
}

// 'secure' has NO system-resolver fallback by design (see the DoH comment in
// whenReady), so a network that blocks the DoH endpoints themselves (captive
// portals, some mobile carriers) would lose ALL Chromium resolution. Re-probe
// the endpoints through the OS resolver on every network change and fall back
// to 'automatic' (DoH first, system resolver second — the mobile policy) ONLY
// when DoH is unreachable AND the system resolver actually works; on a
// DNS-blocking ISP the system fallback is the liability 'secure' exists to
// avoid. Two consecutive probe misses are required so a transient blip right
// after the switch can't downgrade a working network.
let dohSyncSeq = 0;
async function syncSecureDnsMode(reason: string): Promise<void> {
  const seq = ++dohSyncSeq;
  let reachable = await probeDoh();
  if (!reachable) {
    await new Promise((r) => setTimeout(r, 3000));
    reachable = await probeDoh();
  }
  const systemWorks = reachable ? true : await probeSystemResolver();
  // A newer reset ran while this one was probing — its decision wins.
  if (seq !== dohSyncSeq) return;
  const mode = reachable || !systemWorks ? "secure" : "automatic";
  try {
    app.configureHostResolver({ secureDnsMode: mode, secureDnsServers: DOH_SERVERS });
    console.info(
      `[net] DoH ${
        reachable
          ? "reachable → secure"
          : systemWorks
            ? "unreachable → automatic (system fallback)"
            : "unreachable, no system DNS → secure (no better option)"
      } (${reason})`,
    );
  } catch (e) {
    console.warn("[net] configureHostResolver failed:", e);
  }
}

async function resetNetworkState(reason: string): Promise<void> {
  console.info(`[net] network change detected (${reason}) — resetting network state`);
  // Reachable-edge IPs were resolved on the old network; re-resolve them.
  sourceEdgeIpsPromise = null;
  resetEdgeTunnel();
  try {
    // Close the dead sockets and flush the stale resolver before the DoH mode
    // is re-decided — and only then tell the renderer, so its re-discovery
    // never races a network stack that is still being reset.
    await Promise.all([
      session.defaultSession.clearHostResolverCache().catch(() => {}),
      session.defaultSession.closeAllConnections().catch(() => {}),
    ]);
    await syncSecureDnsMode(reason);
  } catch (e) {
    console.warn("[net] reset failed:", e);
  } finally {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send("pantoufa:network-changed");
    }
  }
}

let networkSignature = "";
let networkResetTimer: ReturnType<typeof setTimeout> | null = null;

function currentNetworkSignature(): string {
  const addrs: string[] = [];
  for (const [name, list] of Object.entries(networkInterfaces())) {
    if (VIRTUAL_ADAPTER_RE.test(name)) continue;
    for (const a of list || []) {
      if (!a.internal && a.family === "IPv4") addrs.push(a.address);
    }
  }
  return addrs.sort().join("|");
}

// Poll the non-internal IPv4 set: Chromium's own NetworkChangeNotifier does
// not reliably fire inside Electron, which is why the stale state above used to
// survive a connection switch. 5s poll / 2s debounce: DHCP renewals and
// interface flaps fire bursts, a real switch resets once, after it settles.
function watchNetworkChanges(): void {
  networkSignature = currentNetworkSignature();
  setInterval(() => {
    const next = currentNetworkSignature();
    if (next === networkSignature) return;
    networkSignature = next;
    if (networkResetTimer) clearTimeout(networkResetTimer);
    networkResetTimer = setTimeout(() => void resetNetworkState("interface change"), 2000);
  }, 5000);
  // Sockets are dead after sleep even when the IP never changed.
  powerMonitor.on("resume", () => {
    if (networkResetTimer) clearTimeout(networkResetTimer);
    networkResetTimer = setTimeout(() => void resetNetworkState("resume from sleep"), 1000);
  });
}

// Pull the real .mp4 URL straight out of mp4upload's embed page from the
// main process, the same way we do for dailymotion/videa/streamwish. The
// renderer then plays it in the native <video> element via the proxy
// (which already forces the canonical www.mp4upload.com Referer and the
// bytes=0- Range retry the CDN needs). This bypasses the embed iframe
// entirely — the iframe renders a black player because, loaded from
// file://, document.referrer is empty and mp4upload anti-hotlinks it.
async function extractMp4upload(
  iframeUrl: string,
  background = false,
): Promise<{ url: string; type: "hls" | "mp4"; denied?: boolean } | null> {
  // Force the canonical www host + embed form (matches normalizeEmbedUrl in
  // the renderer) so the page returns the player, not the download page.
  let embedUrl = iframeUrl;
  try {
    const u = new URL(iframeUrl);
    const code =
      u.pathname.match(/\/embed-([a-z0-9]+)\.html/i)?.[1] ||
      u.pathname.match(/^\/([a-z0-9]{8,})/i)?.[1];
    if (code) embedUrl = `https://www.mp4upload.com/embed-${code}.html`;
  } catch {}

  // ── Strategy 1: cheap server-side HTML fetch + un-pack ──
  // Retry transient failures (Cloudflare 5xx/503 "checking your browser",
  // rate-limit, network blip). A single attempt that came back non-200 was
  // silently dropping us to the black iframe fallback even though the embed
  // HTML reliably carries the .mp4 URL. The UA MUST be the desktop playback
  // UA (see PLAYBACK_UA) so the token we extract is valid for the <video>
  // request that plays it.
  let html = "";
  // The comment above always intended retries but the loop condition was
  // `attempt < 1` — a no-op, so one transient 5xx/Cloudflare interstitial
  // silently dropped the stream to the black iframe fallback.
  const MAX_HTML_ATTEMPTS = 3;
  for (let attempt = 0; attempt < MAX_HTML_ATTEMPTS && !html; attempt++) {
    const attemptStartedAt = Date.now();
    try {
      const resp = await session.defaultSession.fetch(embedUrl, {
        method: "GET",
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent": PLAYBACK_UA,
          "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Referer": "https://www.mp4upload.com/",
          "Origin": "https://www.mp4upload.com",
          // Marker so onBeforeSendHeaders leaves our Referer alone (see handler).
          "X-Pantoufa-Proxy": "1",
        },
        redirect: "follow",
        cache: "no-store",
      });
      console.info(`[extractMp4upload] GET ${embedUrl} (try ${attempt + 1}) → ${resp.status}`);
      if (resp.status === 404 || resp.status === 410) {
        void resp.body?.cancel().catch(() => {});
        return { url: "", type: "mp4", denied: true };
      }
      if (resp.ok) {
        const text = (await resp.text()).replace(/\\\//g, "/").replace(/&amp;/g, "&");
        if (/^\s*File (?:was deleted|not found)\s*[.!]?\s*$/i.test(text) ||
            /<(?:title|h1)[^>]*>\s*(?:Video|File) (?:removed|deleted|not found)\s*[.!]?\s*<\//i.test(text)) {
          return { url: "", type: "mp4", denied: true };
        }
        // A Cloudflare interstitial / placeholder returns 200 but carries no
        // player config — only accept a body that actually has a source.
        if (/player\.src|sources?\s*[:=]|\.mp4\b|eval\(function\(p,a,c,k,e/i.test(text)) html = text;
        else console.warn("[extractMp4upload] 200 but no source markers, retrying");
      }
    } catch (e) {
      console.warn(`[extractMp4upload] HTML fetch failed (try ${attempt + 1}):`, e);
    }
    if (!html && attempt < MAX_HTML_ATTEMPTS - 1 && Date.now() - attemptStartedAt < 3000) {
      // Small backoff lets a Cloudflare check / rate-limit window pass. A
      // tarpit that ate the full 8s timeout won't recover on a retry — break
      // to the capture fallback instead of stacking 24s of dead waits.
      await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
    } else if (!html) {
      break;
    }
  }

  if (html) {
    const haystacks = [html];
    if (/eval\(function\(p,a,c,k,e,d\)/.test(html)) {
      try { haystacks.push(unpackPacked(html)); } catch {}
    }
    const patterns = [
      /player\.src\(\s*["']([^"']+\.mp4[^"']*)["']/i,
      /(?:file|src)\s*:\s*["']([^"']+\.mp4[^"']*)["']/i,
      /<source[^>]+src\s*=\s*["']([^"']+\.mp4[^"']*)["']/i,
      /(https?:\/\/[^"'\s\\]+mp4upload\.com[^"'\s\\]*\.mp4[^"'\s\\]*)/i,
      /(https?:\/\/[^"'\s\\]+\.mp4[^"'\s\\]*)/i,
    ];
    for (const text of haystacks) {
      for (const re of patterns) {
        const url = text.match(re)?.[1];
        if (url && /^https?:\/\//i.test(url) && /\.mp4(?:[?#]|$)/i.test(url) && !/sample[-_.]|placeholder|bigbuckbunny|tos\.mp4/i.test(url)) {
          console.info(`[extractMp4upload] HTML unpack hit → ${url}`);
          return { url, type: "mp4" };
        }
      }
    }
    console.info("[extractMp4upload] HTML unpack found no .mp4, trying headless capture");
  }

  // ── Strategy 2: headless capture (same engine streamwish uses) ──
  // Loads the embed in an offscreen BrowserWindow so the player JS runs and
  // actually requests its tokenized .mp4 — the VIDEO_HOOK captures that URL.
  // Handles cases where the URL is computed at runtime / behind a gate the
  // static HTML scan can't see.
  try {
    const result = await enqueue({
      url: embedUrl,
      injectBefore: VIDEO_HOOK_INSTALL,
      injectAfter: EXTRACT_VIDEO_URL,
      timeoutMs: 30000,
      isVideoJob: true,
      // Background warm-ups must stay cancellable and never hold a
      // priority slot (mobile threads priority the same way).
      priority: !background,
    });
    if (result?.url) {
      console.info(`[extractMp4upload] headless capture hit → ${result.url}`);
      return { url: result.url, type: result.url.includes(".m3u8") ? "hls" : "mp4" };
    }
    console.warn("[extractMp4upload] headless capture found nothing");
  } catch (e) {
    console.warn("[extractMp4upload] headless capture failed:", e);
  }
  return null;
}

// anime3rb's first-party video host (video.vid3rb.com). Its /player/<uuid>
// page yields direct tokenized .mp4 URLs per quality (480p/720p/1080p) — see
// loadVid3rbSources for how they are obtained now. The CDN URLs answer Range
// requests and aren't IP-locked (their signed redirect carries noip=yes).
// Premium-gated qualities ship with an empty src and are skipped.
// The vid3rb CDN resolves /video/<id> with a 302 to a files-N edge; roughly
// one edge in six hangs the connection forever (measured: readyState 0 for
// 22s until the stall watchdog stepped a quality down — the "anime3rb loads
// forever, then drops to the embed" report). Mobile validates the edge with a
// 2-byte Range request before handing it to the player and moves to the next
// candidate when it hangs; same here.
const verifiedVidEdges = new Map<string, number>();
const vidMeasurements = new Map<string, () => void>();

async function probeVid3rbEdge(src: string, headers: Record<string, string>): Promise<string | null> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await session.defaultSession.fetch(src, {
        method: "GET",
        headers: { ...headers, Range: "bytes=0-1" },
        signal: AbortSignal.timeout(attempt === 1 ? 3000 : 5000),
        redirect: "follow",
        cache: "no-store",
      });
      if (!mediaResponse(res)) {
        void res.body?.cancel().catch(() => {});
        if ([401,403,404,410,429].includes(res.status)) return null;
      } else if (res.body) {
        // Some file hosts ignore Range and send the whole episode.
        const reader = res.body.getReader();
        const chunk = await reader.read().finally(() => { void reader.cancel().catch(() => {}); });
        if (chunk.value?.byteLength) {
          // Prefer the final redirect target (files-N edge) so playback skips
          // the 302 round-trip; fall back to the original URL.
          try {
            const finalHost = new URL(res.url).hostname.toLowerCase();
            if (/(^|\.)vid3rb\.com$/.test(finalHost)) return res.url;
          } catch {}
          return src;
        }
      }
    } catch {}
    if (attempt < 2) await new Promise((r) => setTimeout(r, 400));
  }
  return null;
}

// ── vid3rb sources (mobile loadVid3rbSources parity) ────────────────────────
// The player page no longer inlines `video_sources`: it passes an invisible
// Cloudflare Turnstile check and XHRs /player/<id>/sources with the token (a
// plain GET gets 422 "cf token required"). So the page is loaded in the
// provider browser (WebView2 on Windows — CDP-attached slots don't pass
// Cloudflare's checks), which runs the check like any visitor; the injected
// hook captures the reply. List-build and play share one load per player URL;
// the src tokens live ~40 min, so the cache stays well under that.
type Vid3rbSource = { src: string; res: number; label?: string };
type Vid3rbSources = { sources: Vid3rbSource[]; ua?: string; cached?: boolean };
const VID3RB_SOURCES_TTL_MS = 25 * 60_000;
const vid3rbSourceCache = new Map<string, Vid3rbSources & { ts: number }>();
const vid3rbSourceInflight = new Map<string, Promise<Vid3rbSources | null>>();

function normalizeVid3rbSources(value: unknown): Vid3rbSource[] {
  const list = Array.isArray(value) ? value : [];
  return list
    .filter((s): s is { src: string; res?: unknown; label?: unknown; premium?: unknown } =>
      !!s && typeof s.src === "string" && /^https?:\/\//.test(s.src) && !s.premium)
    .map((s) => ({ src: s.src, res: parseInt(String(s.res ?? "0"), 10) || 0, label: typeof s.label === "string" ? s.label : undefined }))
    .sort((a, b) => b.res - a.res);
}

function parseInlineVid3rbSources(html: string): Vid3rbSource[] {
  const m = html.match(/video_sources\s*=\s*(\[\{[\s\S]*?\}\])\s*;/) || html.match(/video_sources\s*=\s*(\[\{[\s\S]*?\}\])/);
  if (!m) return [];
  try { return normalizeVid3rbSources(JSON.parse(m[1])); } catch { return []; }
}

async function loadVid3rbSources(playerUrl: string): Promise<Vid3rbSources | null> {
  const hit = vid3rbSourceCache.get(playerUrl);
  if (hit && Date.now() - hit.ts < VID3RB_SOURCES_TTL_MS) return { sources: hit.sources, ua: hit.ua, cached: true };
  if (hit) vid3rbSourceCache.delete(playerUrl);
  const running = vid3rbSourceInflight.get(playerUrl);
  if (running) return running;
  // One provider-browser load of the player page.
  const loadOnce = async (): Promise<Vid3rbSources | null> => {
    if (isHostHardBlocked(playerUrl)) return null;
    // vid3rb rate-limits per IP: honour a recorded cooldown before loading.
    await awaitHostCooldown(playerUrl);
    const r = (await enqueue({
      url: playerUrl,
      injectBefore: HOOK_VID3RB_SOURCES_BEFORE,
      injectAfter: COLLECT_VID3RB_SOURCES_AFTER(25000),
      timeoutMs: 32000,
      priority: true,
      stopAfter: true,
    }).catch((e: unknown) => ({ error: String((e as Error)?.message ?? e) }))) as
      { sources?: unknown; html?: string; ua?: string; error?: string; status?: number; retryAfter?: string | null } | null;
    // The page's /sources call was throttled: record it like the HTTP paths do.
    if (r?.status === 429 || r?.status === 503) {
      const retryAfter = retryAfterMs(r.retryAfter ?? null);
      noteHostThrottle(hostFrom(playerUrl), retryAfter);
    }
    const sources = r?.sources !== undefined ? normalizeVid3rbSources(r.sources)
      : r?.html ? parseInlineVid3rbSources(r.html) : [];
    if (!sources.length) {
      console.warn(`[vid3rb] no sources: ${r?.error || "empty reply"}`);
      // A real browser was refused: a confirmed ban.
      if (/cf-hard-block/.test(r?.error || "")) noteHostHardBlock(playerUrl);
      return null;
    }
    return { sources, ua: typeof r?.ua === "string" ? r.ua : undefined };
  };
  const job = (async (): Promise<Vid3rbSources | null> => {
    // A recently banned user gets the tunnel back before the load.
    await bypass().ensureIfRecentlyBlocked().catch(() => {});
    let got = await loadOnce();
    // Confirmed ban: start the WARP bypass and retry once through it.
    if (!got && isHostHardBlocked(playerUrl) && (await bypass().awaitForBlockedFetch().catch(() => false))) {
      got = await loadOnce();
    }
    if (got) vid3rbSourceCache.set(playerUrl, { ...got, ts: Date.now() });
    return got;
  })().finally(() => { vid3rbSourceInflight.delete(playerUrl); });
  vid3rbSourceInflight.set(playerUrl, job);
  return job;
}

// ── Automatic anime3rb bypass (electron/bypass.ts) ──────────────────────────
// Session routing: HTTPS normally rides the edge tunnel (edgeTunnel.ts); while
// the bypass is up a PAC script sends just the anime3rb hosts to wireproxy's
// SOCKS5 port. Chromium-based requests (net.fetch, session fetch, the scraper
// windows, the video proxy) all follow it; the provider browser gets the same
// proxy per job (see setProviderProxyResolver).
let edgeTunnelPort: number | null = null;

async function applyProxyRouting(socksPort: number | null): Promise<void> {
  if (socksPort != null) {
    const pac = bypassPacScript(socksPort, edgeTunnelPort);
    await session.defaultSession.setProxy({ pacScript: `data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString("base64")}` });
  } else if (edgeTunnelPort != null) {
    await session.defaultSession.setProxy({ proxyRules: `https=127.0.0.1:${edgeTunnelPort}`, proxyBypassRules: "<local>" });
  } else {
    await session.defaultSession.setProxy({ mode: "direct" });
  }
  // Pooled sockets were opened under the old rules.
  await session.defaultSession.closeAllConnections().catch(() => {});
}

function wireproxyBinary(): string | null {
  const name = process.platform === "win32" ? "wireproxy.exe" : "wireproxy";
  const dir = app.isPackaged ? path.join(process.resourcesPath, "warp-proxy") : path.resolve(__dirname, "../../build/warp-proxy");
  const file = path.join(dir, name);
  return fs.existsSync(file) ? file : null;
}

function freeLocalPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      server.close(() => resolve(port));
    });
  });
}

// One SOCKS5 CONNECT through wireproxy (no data sent): reply code 0 means the
// tunnel reached the target. IPv4 literal when `host` is an IP, else a name
// (resolved inside the tunnel).
function socksConnects(socksPort: number, host: string, port: number, timeoutMs = 4000): Promise<boolean> {
  return new Promise((resolve) => {
    const sock = createConnection({ host: "127.0.0.1", port: socksPort });
    let stage = 0;
    const done = (ok: boolean) => { sock.destroy(); resolve(ok); };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once("error", () => done(false));
    sock.once("connect", () => sock.write(Buffer.from([5, 1, 0])));
    sock.on("data", (chunk: Buffer) => {
      if (stage === 0) {
        if (chunk[0] !== 5 || chunk[1] !== 0) return done(false);
        stage = 1;
        const portBytes = Buffer.from([port >> 8, port & 0xff]);
        const ipv4 = host.split(".").map(Number);
        const addr = ipv4.length === 4 && ipv4.every((n) => n >= 0 && n <= 255)
          ? Buffer.from([1, ...ipv4])
          : Buffer.concat([Buffer.from([3, Buffer.byteLength(host)]), Buffer.from(host)]);
        sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, portBytes]));
      } else {
        done(chunk[0] === 5 && chunk[1] === 0);
      }
    });
  });
}

let bypassInstance: Bypass | null = null;
function bypass(): Bypass {
  if (bypassInstance) return bypassInstance;
  const dir = path.join(app.getPath("userData"), "warp");
  const stateFile = path.join(dir, "bypass-state.json");
  const warpFile = path.join(dir, safeStorage.isEncryptionAvailable() ? "warp.bin" : "warp.json");
  const ensureDir = () => fs.promises.mkdir(dir, { recursive: true });
  bypassInstance = createBypass({
    binary: wireproxyBinary(),
    generateKeyPair: generateWarpKeyPair,
    fetcher: (...args) => fetch(...args),
    readState: async () => {
      try { return JSON.parse(await fs.promises.readFile(stateFile, "utf8")); } catch { return null; }
    },
    writeState: async (s) => { await ensureDir(); await fs.promises.writeFile(stateFile, JSON.stringify(s)); },
    readWarp: async () => {
      try {
        const raw = await fs.promises.readFile(warpFile);
        return warpFile.endsWith(".bin") ? safeStorage.decryptString(raw) : raw.toString("utf8");
      } catch { return null; }
    },
    writeWarp: async (json) => {
      await ensureDir();
      await fs.promises.writeFile(warpFile, warpFile.endsWith(".bin") ? safeStorage.encryptString(json) : json, { mode: 0o600 });
    },
    freePort: freeLocalPort,
    // Warms the fresh tunnel (IP literal) and proves names resolve inside it.
    probeSocks: async (port) => (await socksConnects(port, "1.1.1.1", 443)) && socksConnects(port, "cloudflare.com", 443),
    spawnProxy: (config, infoPort) => {
      fs.mkdirSync(dir, { recursive: true });
      const conf = path.join(dir, "wireproxy.conf");
      fs.writeFileSync(conf, config, { mode: 0o600 });
      const child = spawn(wireproxyBinary()!, ["-s", "-c", conf, "-i", `127.0.0.1:${infoPort}`], { windowsHide: true, stdio: "ignore" });
      const exited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
      return { kill: () => { try { child.kill(); } catch {} }, exited };
    },
    applyRouting: async (port) => {
      await applyProxyRouting(port);
      console.info(port == null ? "[bypass] routing restored" : `[bypass] anime3rb routed through WARP (socks5 127.0.0.1:${port})`);
    },
    clearBlocks: (host) => clearHostHardBlock(`https://${host}/`),
    now: () => Date.now(),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  });
  return bypassInstance;
}

// The provider browser (a separate WebView2 process) can't see the session's
// PAC, so anime3rb jobs get the tunnel as an explicit proxy while it is up.
setProviderProxyResolver((url) => {
  const port = bypassInstance?.socksPortFor(url);
  return port ? `socks5://127.0.0.1:${port}` : null;
});

// wireproxy is a child process; Windows doesn't reap it with the app. Both
// hooks: dev's window-all-closed calls app.exit(), which skips will-quit (the
// kill inside stop() is synchronous).
app.on("will-quit", () => { void bypassInstance?.stop(); });
app.on("window-all-closed", () => { void bypassInstance?.stop(); });

// ── anime3rb pages: browser retry + Wayback (mobile fetchAnime3rbHtml parity) ──
// When the HTTP paths got Cloudflare's firewall page, the provider browser
// tries the page (its fingerprint often passes). Only if it is refused too is
// anime3rb.com marked hard-blocked; while it is, pages come from the Wayback
// Machine so the catalog, synopses and episode lists still load (playback
// falls through to the other sources — archived player tokens are dead).
const A3RB_PAGE_RE = /anime3rb|itemListElement|\/titles\//i;
let a3rbBrowserVerdict: Promise<void> | null = null;

function isAnime3rbComUrl(url: string): boolean {
  try { return /(^|\.)anime3rb\.com$/i.test(new URL(url).hostname); } catch { return false; }
}

async function renderA3rbInBrowser(url: string): Promise<{ html?: string | null; blocked?: boolean } | null> {
  try {
    return (await enqueue({ url, injectAfter: EXTRACT_A3RB_RENDERED(20000), timeoutMs: 25000, stopAfter: true })) as
      { html?: string | null; blocked?: boolean } | null;
  } catch {
    return null;
  }
}

// Browser verdict after the HTTP paths saw the firewall page: the page's HTML
// when a real browser gets through, otherwise null (and a refusal marks the
// host hard-blocked, which is what engages the bypass).
async function a3rbBrowserRetry(url: string): Promise<string | null> {
  // A burst of requests waits for the first browser verdict instead of
  // spawning a browser each.
  if (a3rbBrowserVerdict) await a3rbBrowserVerdict;
  if (isHostHardBlocked(url) || !firewallSeenRecently(url)) return null;
  let release: () => void = () => {};
  const verdict = !a3rbBrowserVerdict;
  if (verdict) a3rbBrowserVerdict = new Promise<void>((r) => { release = r; });
  try {
    const r = await renderA3rbInBrowser(url);
    if (r?.html && A3RB_PAGE_RE.test(r.html) && !looksLikeCfHardBlock(r.html)) {
      clearHostHardBlock(url);
      return r.html;
    }
    if (r?.blocked) noteHostHardBlock(url);
    return null;
  } finally {
    if (verdict) { a3rbBrowserVerdict = null; release(); }
  }
}

// Ladder after the live HTTP paths failed: browser retry → (confirmed ban)
// WARP bypass, retrying live then the browser through it → Wayback.
async function anime3rbFallback(url: string, retryLive: () => Promise<string | null>): Promise<string | null> {
  if (!isAnime3rbComUrl(url)) return null;
  const first = await a3rbBrowserRetry(url);
  if (first) return first;
  if (isHostHardBlocked(url) && (await bypass().awaitForBlockedFetch())) {
    const live = await retryLive();
    if (live) return live;
    // Firewall page through the tunnel too: let the browser (also tunnelled)
    // decide — a refusal now means WARP is banned and the bypass stands down.
    const viaBrowser = await a3rbBrowserRetry(url);
    if (viaBrowser) return viaBrowser;
  }
  if (!isHostHardBlocked(url)) return null;
  return fetchArchiveHtml(url, (h) => A3RB_PAGE_RE.test(h) && !looksLikeCfHardBlock(h) && !/Just a moment/i.test(h));
}

// ── Google Drive (witanime's "google" server on older shows) ────────────────
// The gate lands on drive.google.com/file/d/<id>/preview, whose player streams
// are cookie-bound googlevideo URLs. The file's own download endpoint serves
// the ORIGINAL upload (full quality, Range-seekable progressive MP4) with no
// cookies — measured live: ~2s to resolve, ~1s first byte on a mid-file seek.
// Mirrors mobile lib/scraper/direct.ts extractGoogleDrive.
function googleDriveFileId(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (!/(^|\.)(drive|docs)\.google\.com$|^drive\.usercontent\.google\.com$/i.test(url.hostname)) return null;
  const id = url.pathname.match(/\/file\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{10,})/)?.[1] ||
    url.searchParams.get("id") || url.searchParams.get("docid") || "";
  return /^[A-Za-z0-9_-]{10,}$/.test(id) ? id : null;
}

// Big files may answer with a "can't scan for viruses" page; its form carries
// the one-time uuid that unlocks the file.
function googleDriveConfirmUrl(html: string): string | null {
  const form = html.match(/<form[^>]*id=["']download-form["'][^>]*>([\s\S]*?)<\/form>/i);
  if (!form) return null;
  let url: URL;
  try { url = new URL(form[0].match(/action=["']([^"']+)["']/i)?.[1]?.replace(/&amp;/g, "&") || "", "https://drive.usercontent.google.com/"); } catch { return null; }
  if (url.hostname !== "drive.usercontent.google.com") return null;
  for (const input of form[1].match(/<input[^>]*>/gi) || []) {
    const name = input.match(/name=["']([^"']+)["']/i)?.[1];
    const value = input.match(/value=["']([^"']*)["']/i)?.[1];
    if (name && value !== undefined) url.searchParams.set(name, value.replace(/&amp;/g, "&"));
  }
  return url.searchParams.get("id") ? url.toString() : null;
}

async function extractGoogleDrive(iframeUrl: string): Promise<{ url: string; type: "mp4" } | null> {
  const id = googleDriveFileId(iframeUrl);
  if (!id) return null;
  let candidate = `https://drive.usercontent.google.com/download?id=${encodeURIComponent(id)}&export=download&confirm=t`;
  for (let step = 0; step < 2; step++) {
    try {
      const res = await session.defaultSession.fetch(candidate, {
        signal: AbortSignal.timeout(12000),
        headers: { "User-Agent": VIDEO_UA, Range: "bytes=0-1", Accept: "*/*" },
      });
      const type = res.headers.get("content-type") || "";
      if ((res.status === 206 || res.ok) && !/text\/html|json/i.test(type)) {
        res.body?.cancel().catch(() => {});
        return { url: candidate, type: "mp4" };
      }
      if (res.status === 404 || res.status === 410) { console.info("[gdrive] file gone", res.status); return null; }
      const confirm = googleDriveConfirmUrl(await res.text().catch(() => ""));
      // No form = quota exceeded / private file → renderer falls back to the
      // Drive iframe player.
      if (!confirm || confirm === candidate) { console.info("[gdrive] no direct file (quota/private)"); return null; }
      candidate = confirm;
    } catch (error) {
      console.info("[gdrive] request failed", String(error));
      return null;
    }
  }
  return null;
}

// Tokens expire in ~40 minutes, so sources are resolved at play time (the
// resolve cache is 90s), reusing the list-build load when it is still fresh.
async function extractVid3rb(
  playerUrlWithHint: string,
): Promise<{ url: string; type: "hls" | "mp4" } | null> {
  // An optional `#vid3rb=<res>` fragment (added by scrapeAnime3rbEpisodeServers
  // when it enumerates per-quality servers) selects a specific quality; without
  // one we take the highest. The fragment never reaches the network — strip it.
  let desiredRes = 0;
  let playerUrl = playerUrlWithHint;
  const hashIdx = playerUrlWithHint.indexOf("#vid3rb=");
  if (hashIdx >= 0) {
    desiredRes = parseInt(playerUrlWithHint.slice(hashIdx + "#vid3rb=".length), 10) || 0;
    playerUrl = playerUrlWithHint.slice(0, hashIdx);
  }
  for (let round = 0; round < 2; round++) {
    const got = await loadVid3rbSources(playerUrl);
    if (!got) {
      // A Turnstile token occasionally isn't issued on the first load.
      if (round === 0) { await new Promise((r) => setTimeout(r, 800)); continue; }
      return null;
    }
    // Resolve the CDN redirect with the UA the sources were minted for.
    const headers = {
      "User-Agent": got.ua || PLAYBACK_UA,
      "Accept": "*/*",
      "Accept-Language": "ar,en;q=0.9",
      "Referer": "https://anime3rb.com/",
      "X-Pantoufa-Proxy": "1",
    };
    // Candidate order (mobile parity): exact requested quality, then the
    // nearest lower quality, then the remaining sources highest-first.
    const free = got.sources;
    const ordered: Vid3rbSource[] = [];
    const exact = desiredRes > 0 ? free.find((s) => s.res === desiredRes) : undefined;
    if (exact) ordered.push(exact);
    if (desiredRes > 0) {
      for (const s of free) if (s !== exact && s.res > 0 && s.res <= desiredRes) ordered.push(s);
    }
    for (const s of free) if (!ordered.includes(s)) ordered.push(s);
    for (const candidate of ordered.slice(0, 4)) {
      const validated = await probeVid3rbEdge(candidate.src, headers);
      if (validated) {
        // Reuse the first-byte proof during discovery, never for raw fallbacks.
        const now = Date.now();
        for (const [key, until] of verifiedVidEdges) if (until <= now) verifiedVidEdges.delete(key);
        verifiedVidEdges.set(validated, now + 5000);
        return { url: validated, type: /\.m3u8(\?|$)/i.test(validated) ? "hls" : "mp4" };
      }
      console.warn(`[extractVid3rb] ${candidate.res || "?"}p edge not answering, trying next`);
    }
    // Cached tokens may have gone stale: reload fresh sources once.
    if (got.cached && round === 0) { vid3rbSourceCache.delete(playerUrl); continue; }
    // No edge validated: hand over the best raw URL anyway so the player (and
    // its own re-extract/step-down path) can still try instead of failing hard.
    const fallback = (exact || free[0]).src;
    console.warn(`[extractVid3rb] no edge validated; returning raw ${fallback}`);
    return { url: fallback, type: /\.m3u8(\?|$)/i.test(fallback) ? "hls" : "mp4" };
  }
  return null;
}

// Progressive bodies stream with the original Range; only buffered HLS
// segments get a wide window so their tails cannot be truncated.
function mediaChunkRange(isLargeMedia: boolean, isHlsSegment: boolean, range: string | null): string | null {
  if (!isLargeMedia) return range;
  if (!isHlsSegment) return range || "bytes=0-";
  return range || "bytes=0-33554431";
}

async function fetchVideoUpstream(target: string, init: Parameters<typeof session.defaultSession.fetch>[1], progressive = false) {
  // The proxy marker is for Electron only. Node sends its headers straight
  // to the CDN, so strip the marker and collapse case variants of the UA.
  const headers = { ...init?.headers } as Record<string, string>;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === "x-pantoufa-proxy") delete headers[key];
    if (key.toLowerCase() === "user-agent" && key !== "User-Agent") {
      headers["User-Agent"] ??= headers[key];
      delete headers[key];
    }
  }
  if (progressive) {
    // Prefer Node's streaming transport, but do not pin playback to ISP DNS.
    // The timer bounds headers only; it must never abort a healthy video body.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      init?.signal?.throwIfAborted();
      const response = await fetch(target, {
        ...init, headers,
        signal: init?.signal ? AbortSignal.any([init.signal, controller.signal]) : controller.signal,
      } as RequestInit);
      if (response.status !== 401 && response.status !== 403) return response;
      void response.body?.cancel().catch(() => {});
      // Chromium carries the embed's cookies when Node is denied.
    } catch (error) {
      if (init?.signal?.aborted) throw error;
    } finally {
      clearTimeout(timer);
    }
    return session.defaultSession.fetch(target, init);
  }
  try { return await session.defaultSession.fetch(target, init); }
  catch (error) {
    // Signed CDN URLs can be reachable through system DNS while Chromium's
    // resolver is reset or blocked. Keep the same headers, Range and abort.
    if (init?.signal?.aborted || !/net::ERR_(?:CONNECTION_|NAME_NOT_RESOLVED|DNS_|TIMED_OUT|INVALID_ARGUMENT|FAILED)/.test(String(error))) throw error;
    return fetch(target, { ...init, headers } as RequestInit);
  }
}

function registerVideoProxy() {
  // Ported from mobile app (app/watch/[episode].tsx). Each provider has a
  // canonical embed origin that its CDN whitelists. mp4upload's segment
  // host (a4.mp4upload.com:183) rejects www.mp4upload.com embed-URL
  // Referer? No — it WANTS www.mp4upload.com. The desktop "embed" Referer
  // was producing the embed-PAGE URL (e.g. https://www.mp4upload.com/embed-xyz.html)
  // which technically should work, but with port mismatches it sometimes
  // doesn't. Hard-coded canonical origins are what the mobile app uses
  // and they work reliably.
  function canonicalReferer(videoUrl: URL, embedUrl: URL): { referer: string; origin: string } {
    const host = videoUrl.hostname.toLowerCase();
    const eHost = embedUrl.hostname.toLowerCase();
    if (/mp4upload/.test(host)) {
      return { referer: "https://www.mp4upload.com/", origin: "https://www.mp4upload.com" };
    }
    // Check both the CDN host AND the embed host so rotating streamwish
    // mirrors (cybervynx.com) whose CDN domain doesn't match any static
    // regex still get the mandatory streamwish.to Referer.
    if (/streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(host)
        || /streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(eHost)) {
      // Mobile parity: the video host's registrable root, NOT streamwish.to —
      // rotated mirrors tarpit the literal (see the onBeforeSendHeaders branch).
      const root = host.split(".").slice(-2).join(".");
      return { referer: `https://${root}/`, origin: `https://${root}` };
    }
    if (/voe\./.test(host)) {
      return { referer: "https://voe.sx/", origin: "https://voe.sx" };
    }
    if (/dood/.test(host)) {
      return { referer: "https://dood.li/", origin: "https://dood.li" };
    }
    if (/(^|\.)uqload\.[a-z]+$/i.test(host)) {
      const origin = "https://" + host.split(".").slice(-2).join(".");
      return { referer: origin + "/", origin };
    }
    if (/share4max|megamax/.test(host)) {
      return { referer: "https://share4max.com/", origin: "https://share4max.com" };
    }
    if (/(^|\.)streamruby\.net$/.test(host)) {
      return { referer: "https://streamruby.net/", origin: "https://streamruby.net" };
    }
    if (/streamruby|rubyvidhub|rubystm|ruby/.test(host)) {
      return { referer: "https://streamruby.com/", origin: "https://streamruby.com" };
    }
    // ok.ru streams from *.mycdn.me, which whitelists the ok.ru embed Referer
    // (not its own CDN domain). Extracted ok.ru mp4/hls plays via this proxy.
    if (/ok\.ru|odnoklassniki|mycdn\.me/.test(host)) {
      return { referer: "https://ok.ru/", origin: "https://ok.ru" };
    }
    if (/videa|vidvaita|vidit/.test(host)) {
      return { referer: "https://videa.hu/", origin: "https://videa.hu" };
    }
    if (/dailymotion|dmcdn/.test(host)) {
      return { referer: "https://www.dailymotion.com/", origin: "https://www.dailymotion.com" };
    }
    const root = host.split(".").slice(-2).join(".");
    return { referer: `https://${root}/`, origin: `https://${root}` };
  }

  // Per-host cache of the Referer strategy that last worked — backup for
  // hosts not covered by canonicalReferer().
  type StrategyName = "canonical" | "embed" | "target-self" | "no-referer";
  const hostStrategyCache = new Map<string, StrategyName>();

  type Strategy = { name: StrategyName; headers: () => Record<string, string> };
  function strategies(target: URL, embed: URL): Strategy[] {
    const canonical = canonicalReferer(target, embed);
    const canonicalHeaders = () => ({ "Referer": canonical.referer, "Origin": canonical.origin });
    const embedHeaders = () => ({
      "Referer": `${embed.protocol}//${embed.host}/`,
      "Origin": `${embed.protocol}//${embed.host}`,
    });
    const targetHeaders = () => ({
      "Referer": `${target.protocol}//${target.host}/`,
      "Origin": `${target.protocol}//${target.host}`,
    });
    const noRefererHeaders = () => ({});
    const all: Strategy[] = [
      { name: "canonical", headers: canonicalHeaders },
      { name: "embed", headers: embedHeaders },
      { name: "target-self", headers: targetHeaders },
      { name: "no-referer", headers: noRefererHeaders },
    ];

    // mp4upload CDN requires the canonical www.mp4upload.com Referer.
    if (/mp4upload/.test(target.hostname) || /mp4upload/.test(embed.hostname)) {
      return [
        { name: "canonical", headers: canonicalHeaders },
      ];
    }

    // streamwish family: the CDN whitelists the Referer of the EMBED PAGE that
    // minted the token — and streamwish rotates that page across many mirror
    // domains (hgcloud.to, embedwish.com, awish.pro, …). Hard-coding
    // streamwish.to as the only Referer therefore 403s every segment whenever
    // the embed lives on a different mirror, with no fallback to recover (which
    // is exactly why streamwish "doesn't play" in the custom player while every
    // other provider does). So lead with the ACTUAL embed-page Referer, then
    // fall back to the streamwish.to literal and the CDN's own domain. The
    // winning strategy is cached per host, so this races at most once per host
    // — the rate-limit concern that motivated the single-strategy lock still
    // holds for every subsequent fetch.
    if (/streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(target.hostname)
        || /streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(embed.hostname)) {
      return [
        // canonical now equals the video-host root (mobile's rule and the
        // measured-fast strategy). no-referer is the fastest fallback;
        // embed last because the witanime gate origin tarpits.
        { name: "canonical", headers: canonicalHeaders },
        { name: "no-referer", headers: noRefererHeaders },
        { name: "embed", headers: embedHeaders },
      ];
    }

    // If we know which strategy works for this host, try it first.
    const cached = hostStrategyCache.get(target.host);
    if (cached) {
      const reordered = [
        all.find((s) => s.name === cached)!,
        ...all.filter((s) => s.name !== cached),
      ];
      return reordered;
    }
    return all;
  }

  async function fetchWithStrategy(
    target: string,
    strat: Strategy,
    range: string | null,
    method: string,
    signal: AbortSignal,
  ) {
    // Mirror the iframe's UA so CDNs that bind tokens to UA fingerprint
    // (Cloudflare bot-fight + many video CDNs) accept proxy fetches with
    // the same signed URLs the iframe just minted. Falls back to a plain
    // Chrome desktop UA if we're called before the window is up.
    const iframeUa =
      mainWindow?.webContents.getUserAgent() ||
      PLAYBACK_UA;

    const baseHeaders: Record<string, string> = {
      "User-Agent": iframeUa,
      "Accept": "*/*",
      "Accept-Language": "en-US,en;q=0.9",
      // No "Accept-Encoding: identity" — let Chromium negotiate gzip/br
      // like the iframe does. Some CDN bot-detection rules flag clients
      // that disable compression.
      "Sec-Fetch-Dest": /\.(m3u8|mpd)(\?|#|$)/i.test(target) ? "empty" : "video",
      "Sec-Fetch-Mode": "cors",
      "Sec-Fetch-Site": "cross-site",
    };

    if (range) baseHeaders["Range"] = range;

    // A token can be signed into the path too. Cache-Control is sufficient;
    // never alter the URL minted by the provider.

    // Use defaultSession (same as the renderer iframe). The iframe
    // already passed Cloudflare challenges and stored clearance cookies
    // in defaultSession. If the proxy used a different partition, the
    // CDN's CF check would reject our requests even with the right
    // Referer + token. The marker header tells the defaultSession's
    // Referer interceptor not to override our strategy-specific value.
    //
    // Track the URL in inFlightProxyTargets so the renderer's capture
    // listener (which also runs on defaultSession requests) doesn't
    // echo our proxy fetches back as fresh "captured" URLs.
    inFlightProxyTargets.add(target);
    try {
      const filename = new URL(target).pathname.split("/").pop() || "";
      const progressive = /\.(?:mp4|mkv|webm|ogg)$/i.test(filename) || !/\.[a-z0-9]{2,5}$/i.test(filename);
      const upstream = await fetchVideoUpstream(target, {
        method,
        headers: {
          ...baseHeaders,
          ...strat.headers(),
          "X-Pantoufa-Proxy": "1",
        },
        redirect: "follow",
        credentials: "include",
        cache: "no-store",
        bypassCustomProtocolHandlers: true,
        signal,
      }, progressive);

      if (!upstream.ok || (method === "GET" && !mediaResponse(upstream))) {
        void upstream.body?.cancel().catch(() => {});
        throw new Error(`${strat.name} → ${upstream.status}`);
      }
      return { upstream, strategy: strat.name };
    } finally {
      // Keep entries for a brief moment so any onBeforeRequest still
      // firing during request teardown (especially for aborted losers
      // of the strategy race) hits the skip path. 2s is plenty.
      setTimeout(() => {
        inFlightProxyTargets.delete(target);
      }, 2000);
    }
  }

  async function tryFetch(
    target: string,
    embedHref: string,
    range: string | null,
    method: string,
    signal: AbortSignal | undefined,
  ) {
    signal?.throwIfAborted();
    const targetUrl = new URL(target);
    const embedUrl = (() => { try { return new URL(embedHref); } catch { return targetUrl; } })();
    const list = strategies(targetUrl, embedUrl);

    // A stale strategy must leave time for alternatives before the player's
    // stall watchdog. This bounds headers, not a slow but healthy body.
    const cached = hostStrategyCache.get(targetUrl.host);
    if (cached) {
      const cachedStrat = list.find((s) => s.name === cached);
      if (cachedStrat) {
        const ctrl = new AbortController();
        const fetchSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
        const watchdog = setTimeout(() => ctrl.abort(), 6000);
        try {
          const r = await fetchWithStrategy(target, cachedStrat, range, method, fetchSignal);
          return r;
        } catch {
          signal?.throwIfAborted();
          // Cached strategy stopped working — drop and race below.
          hostStrategyCache.delete(targetUrl.host);
        } finally {
          clearTimeout(watchdog);
        }
      }
    }

    // Race all strategies in parallel. First 2xx wins; only the LOSERS
    // get their controllers aborted (the winner's controller must stay
    // alive so upstream.text()/arrayBuffer() can still drain the body).
    const stratStates = list.map((strat) => {
      const ctrl = new AbortController();
      const fetchSignal = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
      const watchdog = setTimeout(() => ctrl.abort(), 8000);
      return { strat, ctrl, fetchSignal, watchdog };
    });

    // Wrap each fetch so the resolved value carries its strategy index,
    // and reject silently so unhandled-rejection warnings don't leak.
    const tasks = stratStates.map((s, i) =>
      fetchWithStrategy(target, s.strat, range, method, s.fetchSignal)
        .then((r) => ({ ...r, _index: i })),
    );
    // Make sure loser rejections don't bubble out as unhandled.
    tasks.forEach((t) => { t.catch(() => {}); });

    try {
      const winner = await Promise.any(tasks);
      hostStrategyCache.set(targetUrl.host, winner.strategy);
      stratStates.forEach((s, i) => {
        if (i !== winner._index) try { s.ctrl.abort(); } catch {}
        clearTimeout(s.watchdog);
      });
      return { upstream: winner.upstream, strategy: winner.strategy };
    } catch (e: any) {
      stratStates.forEach((s) => clearTimeout(s.watchdog));
      const errors: unknown[] = (e?.errors as unknown[]) || [e];
      const statusCodes: number[] = [];
      for (let i = 0; i < errors.length; i++) {
        const err = errors[i] as any;
        const msg = err?.message || err?.code || err?.name || String(err);
        // strategy errors look like "canonical → 403"; extract the number.
        const sm = String(msg).match(/→\s*(\d{3})/);
        // A timeout alongside one 403 is not proof that every route rejected
        // the token. Keep unanswered strategies in the classification too.
        statusCodes.push(sm ? parseInt(sm[1], 10) : 0);
        console.warn(`[pantoufa-video] ${list[i]?.name || "?"}: ${msg}`);
      }
      const wrap = new Error(
        `all strategies failed for ${target}` +
          (statusCodes.length ? ` (statuses: ${statusCodes.join(",")})` : ""),
      );
      (wrap as any).cause = e;
      (wrap as any).statusCodes = statusCodes;
      throw wrap;
    }
  }

  protocol.handle(VIDEO_PROTOCOL, async (request) => {
    let target = "";
    let referer = "";
    try {
      const reqUrl = new URL(request.url);
      if (reqUrl.hostname === "mega") return await serveMegaStream(request, reqUrl);

      // Path segments: "" / "<pct-origin>" / "cdn" / "path"...
      // (hostname "x" is not in the path)
      const pathParts = reqUrl.pathname.split("/").filter(Boolean);

      // ── v2 format: /<pct-encoded-origin>/<cdn-path>?__pantoufa_ref=<pct-encoded-embed> ──
      // Detect by first segment containing %3A%2F%2F (percent-encoded ://)
      const originEnc = pathParts.length >= 1 && /%3A%2F%2F/i.test(pathParts[0]) ? pathParts[0] : "";
      let origin = "";
      if (originEnc) {
        try { origin = decodeURIComponent(originEnc); } catch { origin = ""; }
      }
      if (origin && /^https?:\/\//i.test(origin)) {
        const cdnPath = reqUrl.pathname.slice(originEnc.length + 1) || "/";
        // URLSearchParams reserializes %20, +, ~ and empty values, breaking
        // signatures. Remove only our metadata, preserving the raw CDN query.
        const cdnQs = reqUrl.search.slice(1).split("&")
          .filter((part) => part.split("=", 1)[0] !== REF_PARAM).join("&");
        target = origin + cdnPath + (cdnQs ? "?" + cdnQs : "");
      } else {
        // ── v1 backwards-compat: /x/?u=<encoded>&ref=<encoded> ──
        target = reqUrl.searchParams.get("u") || "";
      }

      // URLSearchParams.get already URL-decodes — no second decode needed.
      const refFromQs = reqUrl.searchParams.get(REF_PARAM);
      if (refFromQs) referer = refFromQs;
      if (!referer) referer = reqUrl.searchParams.get("ref") || target;

      if (!target) {
        console.warn("[pantoufa-video] bad/missing target", {
          url: request.url,
          pathname: reqUrl.pathname,
          parts: pathParts,
          originEnc,
          origin,
          refParam: refFromQs ? "present" : "missing",
        });
        return new Response("missing url", { status: 400 });
      }

      // Short-circuit OPTIONS preflights — no upstream call needed.
      if (request.method === "OPTIONS") {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
            "Access-Control-Allow-Headers": "*",
            "Access-Control-Max-Age": "86400",
          },
        });
      }

      // Chunk open-ended Range requests so we never wait on a 100+MB
      // download before responding. For mp4 sources the browser sends
      // `Range: bytes=0-` which used to suck the whole file into RAM,
      // causing the renderer to time out → black screen. For direct .mp4
      // playback we use a small first-chunk so the moov atom + first
      // frames arrive fast.
      const isProgressive = /\.(?:mp4|mkv|webm|ogg)(\?|$)/i.test(target);
      const isHlsSegment = /\.(m4s|ts)(\?|$)/i.test(target);
      const isManifest = /\.(m3u8|mpd)(\?|$)/i.test(target);
      // Extension-less CDN media (ok.ru/mycdn.me progressive mp4, doodstream
      // tokens, vk) must ALSO be chunked — without this the proxy buffers the
      // entire 100MB+ file via arrayBuffer() before returning a byte, which
      // trips the watchdogs and ends in a black player. Manifests (which may
      // also lack an extension, e.g. ok.ru hlsManifestUrl) are tiny and get
      // detected by content-type below, so chunking them is harmless.
      const lastSeg = target.split("?")[0].split("#")[0].split("/").pop() || "";
      const hasExtension = /\.[a-z0-9]{2,5}$/i.test(lastSeg);
      const isLargeMedia = isProgressive || isHlsSegment || (!isManifest && !hasExtension);
      const range = mediaChunkRange(isLargeMedia, isHlsSegment, request.headers.get("range"));

      // Progressive media is chunked, so a single transient chunk failure (a CDN
      // connection drop or one timed-out strategy race — NOT an expired token) must
      // not 502 the whole stream the way it used to. HLS gets per-fragment retries;
      // give progressive MP4 the same courtesy with a small bounded retry here. Auth
      // failures (all strategies 401/403/410) are NOT transient — the token is dead —
      // so we re-throw immediately and let the catch block return its 410 +
      // X-Pantoufa-Reextract so the renderer re-extracts a fresh URL.
      let fetched: Awaited<ReturnType<typeof tryFetch>> | undefined;
      {
        const MAX_CHUNK_ATTEMPTS = 3;
        let lastErr: any;
        for (let attempt = 1; attempt <= MAX_CHUNK_ATTEMPTS; attempt++) {
          try {
            fetched = await tryFetch(target, referer, range, request.method, request.signal);
            break;
          } catch (err: any) {
            lastErr = err;
            const codes: number[] = Array.isArray(err?.statusCodes) ? err.statusCodes : [];
            const authDead = codes.length > 0 && codes.every((s) => s === 401 || s === 403 || s === 410);
            // Don't retry a dead token or a caller-aborted request (renderer moved on).
            if (authDead || request.signal?.aborted) throw err;
            if (attempt < MAX_CHUNK_ATTEMPTS) {
              console.warn(`[pantoufa-video] chunk fetch failed (attempt ${attempt}/${MAX_CHUNK_ATTEMPTS}), retrying: ${target}${range ? " " + range : ""}`);
              await new Promise((res) => setTimeout(res, 600 * attempt));
              continue;
            }
          }
        }
        if (!fetched) throw lastErr;
      }
      // upstream/strategy stay `let` — the mp4upload bytes=0- block below reassigns them.
      let { upstream, strategy } = fetched;

      // mp4upload CDN sometimes only accepts Range requests — if the
      // initial GET fails without Range, retry with bytes=0-.
      if (!upstream.ok && !range && /mp4upload/.test(target)) {
        console.info("[pantoufa-video] initial GET failed, retrying with bytes=0-");
        try {
          const r = await tryFetch(target, referer, "bytes=0-", request.method, request.signal);
          if (r.upstream.ok) { upstream = r.upstream; strategy = r.strategy; }
        } catch { /* keep original error */ }
      }

      const ct = (upstream.headers.get("content-type") || "").toLowerCase();
      const isHls = ct.includes("mpegurl") || /\.m3u8(\?|$)/i.test(target);

      if (isHls) {
        const text = await upstream.text();
        const rewritten = rewriteM3U8(text, target, referer);
        const entries = rewritten.split("\n").filter(l => l.startsWith(VIDEO_PROTOCOL)).length;
        console.info(`[pantoufa-video] m3u8 ${upstream.status} (${strategy}, rewrote ${entries}) ${target}`);
        return new Response(rewritten, {
          status: upstream.status,
          headers: {
            "Content-Type": "application/vnd.apple.mpegurl",
            "Access-Control-Allow-Origin": "*",
            "Cache-Control": "no-store",
            "Vary": "Origin",
          },
        });
      }

      // Current Electron streams progressive media with the browser's real
      // Range; artificial chunks prevented WebM/MP4 from seeking past them.
      if (isLargeMedia && !isHlsSegment) {
        const headers = new Headers();
        for (const name of ["content-type", "content-length", "content-range", "etag", "last-modified"]) {
          const value = upstream.headers.get(name);
          if (value) headers.set(name, value);
        }
        headers.set("Accept-Ranges", "bytes");
        headers.set("Access-Control-Allow-Origin", "*");
        headers.set("Cache-Control", "no-store");
        console.info(`[pantoufa-video] stream ${upstream.status} (${strategy}) ${target} ${range}`);
        return new Response(request.method === "HEAD" ? null : upstream.body, { status: upstream.status, headers });
      }
      let buf = await upstream.arrayBuffer();

      const outHeaders = new Headers();
      const passthrough = ["content-type", "content-range", "etag", "last-modified"];
      for (const k of passthrough) {
        const v = upstream.headers.get(k);
        if (v) outHeaders.set(k, v);
      }
      outHeaders.set("accept-ranges", "bytes");

      // If we chunked the upstream request but it answered 200 with the
      // full body (server ignored Range), slice the buffer to the
      // requested window AND synthesize a truthful Content-Range. The
      // old code reported the full-body length as "partial" — the
      // browser then expected CHUNK_SIZE bytes but received e.g. 200MB,
      // OOMing the main process. Slice first, report second.
      let outStatus = upstream.status;
      if (isLargeMedia && range && upstream.status === 200) {
        const m = range.match(/^bytes=(\d+)-(\d+)$/);
        if (m) {
          const start = parseInt(m[1], 10);
          const end = parseInt(m[2], 10);
          if (buf.byteLength > end - start + 1) {
            const sliced = buf.slice(start, end + 1);
            const total = buf.byteLength;
            buf = sliced;
            outHeaders.set("content-range", `bytes ${start}-${start + buf.byteLength - 1}/${total}`);
            outStatus = 206;
          }
        }
      }
      outHeaders.set("content-length", String(buf.byteLength));

      // MIME fixups.
      const outCt = (outHeaders.get("content-type") || "").toLowerCase();
      if (/\.mp4(\?|$)/i.test(target) && (!outCt || outCt === "application/octet-stream")) {
        outHeaders.set("content-type", "video/mp4");
      }
      if (/\.ts(\?|$)/i.test(target) && (!outCt || outCt.startsWith("text/") || outCt === "application/octet-stream")) {
        outHeaders.set("content-type", "video/mp2t");
      }
      if (/\.m4s(\?|$)/i.test(target) && (!outCt || outCt === "application/octet-stream")) {
        outHeaders.set("content-type", "video/iso.segment");
      }
      // Extension-less progressive media (dood tokens, vk, ok.ru mp4) often
      // comes back as octet-stream, which the <video> element refuses to
      // decode. Manifests never reach here (handled in the isHls branch), so
      // defaulting to video/mp4 is safe.
      if (!hasExtension && (!outCt || outCt === "application/octet-stream")) {
        outHeaders.set("content-type", "video/mp4");
      }

      outHeaders.set("Access-Control-Allow-Origin", "*");
      outHeaders.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
      outHeaders.set("Access-Control-Allow-Headers", "*");
      outHeaders.set("Access-Control-Expose-Headers", "*");

      console.info(`[pantoufa-video] ${outStatus} ${outHeaders.get("content-type") || "?"} ${buf.byteLength}B (${strategy}) ${target}${range ? " " + range : ""}`);

      return new Response(buf, { status: outStatus, headers: outHeaders });
    } catch (e: any) {
      const msg = e?.message || String(e);
      // If every strategy returned 401/403/410, the URL's signed token is
      // dead — likely the page was idle long enough for it to expire. Tell
      // the renderer with a recognizable status so it can re-extract.
      // tryFetch attaches `statusCodes` to the wrapping error when all
      // strategies fail with HTTP responses (not network timeouts).
      const statusCodes: number[] = Array.isArray(e?.statusCodes) ? e.statusCodes : [];
      const expired =
        statusCodes.length > 0 &&
        statusCodes.every((s) => s === 401 || s === 403 || s === 410);
      if (expired) {
        console.warn(
          `[pantoufa-video] URL EXPIRED (${statusCodes.join(",")}) for ${target}`,
        );
        return new Response("url expired", {
          status: 410,
          headers: { "X-Pantoufa-Reextract": "1", "Access-Control-Allow-Origin": "*" },
        });
      }
      console.warn(`[pantoufa-video] FINAL ERR ${e?.code || e?.name || ""} ${msg} for ${target}`);
      return new Response("proxy error", {
        status: 502,
        headers: { "Access-Control-Allow-Origin": "*" },
      });
    }
  });
}

app.whenReady().then(() => {
  // DNS-over-HTTPS. Many ISPs block the anime source domains
  // (witanime / anime4up / anime3rb) and a few video CDNs at the DNS layer —
  // that's the classic "works fine on mobile data, but half the servers never
  // show up on home WiFi". The block is just the ISP's resolver lying, so we
  // route ALL of Chromium's DNS through DoH (Cloudflare → Google → Quad9),
  // which resolves those hostnames from an unfiltered resolver. This covers
  // both the scraper BrowserWindows (witanime primary servers) AND the video
  // iframes. The cross-source anime4up/anime3rb fetches go through net.fetch
  // (see pantoufa:fetch-html), which rides this same resolver.
  //
  // Cloudflare must stay FIRST: its answers for anime4up/anime3rb are the
  // reachable zone edge, while Google's can be the carrier's parked anycast
  // IPs (188.114.96/97.x) whose connections black-hole — see
  // fetchSourceViaWorkingEdge. Chromium uses the first server that answers,
  // and the parked answer looks like a success, so Google-first silently
  // poisons every anime4up/anime3rb lookup.
  //
  // 'secure' (not 'automatic'): use ONLY the DoH servers, never the system
  // resolver. 'automatic' keeps the ISP resolver as a fallback, and that
  // fallback is the bug — on a DNS-blocking ISP the blocked hostnames don't
  // NXDOMAIN, they TIME OUT (measured: nslookup vibuxer.com / hanerix.com →
  // "DNS request timed out", while 1.1.1.1 resolves them fine). In automatic
  // mode Chromium stalls on that timing-out resolver instead of cleanly
  // failing over, so a video CDN's manifest may squeak through but its many
  // per-segment lookups hang → hls.js fragLoadTimeOut → the server looks dead.
  // Start secure to avoid poisoned ISP answers. Check endpoint reachability
  // at startup and after network changes; use the system fallback only when
  // DoH is unavailable and the system resolver actually works.
  try {
    app.configureHostResolver({
      secureDnsMode: "secure",
      secureDnsServers: DOH_SERVERS,
    });
  } catch (e) {
    console.warn("configureHostResolver failed:", e);
  }
  void syncSecureDnsMode("startup").catch((e) => console.warn("[net] startup DNS check failed:", e));
  // HTTPS rides the edge tunnel so a black-holed Cloudflare edge picked by DoH
  // can't stall a request (see electron/edgeTunnel.ts). Plain http and local
  // traffic stay direct; if the tunnel fails to start nothing changes.
  void startEdgeTunnel()
    .then((port) => {
      edgeTunnelPort = port;
      // Keep the bypass's PAC if it came up first; it embeds the edge port.
      const socks = bypass().snapshot().socksPort;
      return applyProxyRouting(socks);
    })
    .catch((e) => console.warn("[net] edge tunnel failed to start:", e));

  // Watch for connection switches (Wi-Fi → hotspot, unplug, wake from sleep)
  // and reset the shared Chromium network state when one happens — without it,
  // stale DoH answers / dead sockets keep some servers dead until a restart.
  watchNetworkChanges();

  // Offline-download playback: stream a saved .mp4 from <userData>/downloads.
  // URL shape: pantoufa-file://x/<id>. Electron's file: fetch returns the
  // requested byte slice but labels it 200 and strips Content-Range, which
  // makes Chromium mark large videos as non-seekable. Handle ranges ourselves
  // and report a truthful 206 response so the player can jump anywhere.
  protocol.handle(FILE_PROTOCOL, async (request) => {
    try {
      const id = new URL(request.url).pathname.split("/").filter(Boolean).pop() || "";
      const p = downloadPathFor(decodeURIComponent(id));
      if (!fs.existsSync(p)) return new Response("not found", { status: 404 });
      const stat = await fs.promises.stat(p);
      const size = stat.size;
      const range = request.headers.get("range");
      const commonHeaders = {
        "Accept-Ranges": "bytes",
        "Content-Type": "video/mp4",
        "Cache-Control": "no-store",
      };

      if (request.method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { ...commonHeaders, "Content-Length": String(size) },
        });
      }

      if (range) {
        const match = range.match(/^bytes=(\d*)-(\d*)$/i);
        if (!match || (!match[1] && !match[2])) {
          return new Response(null, {
            status: 416,
            headers: { ...commonHeaders, "Content-Range": `bytes */${size}` },
          });
        }

        // Serve the WHOLE requested range as a stream. Chromium's media stack
        // issues one open-ended `bytes=N-` request per seek and never asks
        // for the rest when a reply comes back short, so the old 4 MB cap
        // left it with only the first few MB: any seek past that hit
        // "end of data" and the player jumped to the end/restarted. Streaming
        // keeps memory flat; a seek cancels this stream and opens a new range.
        let start: number;
        let end: number;
        if (!match[1]) {
          const suffix = Math.max(1, parseInt(match[2], 10) || 0);
          start = Math.max(0, size - suffix);
          end = size - 1;
        } else {
          start = parseInt(match[1], 10);
          const requestedEnd = match[2] ? parseInt(match[2], 10) : size - 1;
          end = Math.min(requestedEnd, size - 1);
        }

        if (!Number.isFinite(start) || start < 0 || start >= size || end < start) {
          return new Response(null, {
            status: 416,
            headers: { ...commonHeaders, "Content-Range": `bytes */${size}` },
          });
        }

        const length = end - start + 1;
        const file = fs.createReadStream(p, { start, end, highWaterMark: 1024 * 1024 });
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            file.on("data", (chunk) => {
              controller.enqueue(new Uint8Array(chunk as Buffer));
              // Backpressure: don't read the whole file into memory ahead of
              // the player — resume only when the consumer pulls again.
              if ((controller.desiredSize ?? 1) <= 0) file.pause();
            });
            file.on("end", () => { try { controller.close(); } catch {} });
            file.on("error", (err) => { try { controller.error(err); } catch {} });
          },
          pull() { file.resume(); },
          cancel() { file.destroy(); },
        }, { highWaterMark: 4 });
        return new Response(body, {
          status: 206,
          headers: {
            ...commonHeaders,
            "Content-Length": String(length),
            "Content-Range": `bytes ${start}-${end}/${size}`,
          },
        });
      }

      return net.fetch(pathToFileURL(p).href, {
        headers: request.headers,
      });
    } catch (e) {
      console.warn("[pantoufa-file] failed:", e);
      return new Response("error", { status: 500 });
    }
  });

  const coldStartUrl = process.argv.find((a) => a.startsWith(`${PROTOCOL}://`));
  if (coldStartUrl) handleAuthCallbackUrl(coldStartUrl);

  // Anime4up posters time out through Chromium's forced DoH on some networks,
  // even when the same host is reachable through the OS resolver. Keep image
  // URLs in the renderer unchanged; only its image requests use this route.
  protocol.handle(POSTER_PROTOCOL, async (request) => {
    const url = new URL(request.url);
    if (url.hostname !== "anime4up" || !url.pathname.startsWith("/wp-content/uploads/")) {
      return new Response("invalid poster", { status: 400 });
    }
    const canonical = `https://w1.anime4up.rest${url.pathname}${url.search}`;
    // The canonical host 307s to the live mirror; go there directly.
    const target = up4FetchUrl(canonical);
    const headers = { Referer: "https://w1.anime4up.rest/" };
    try {
      let response: Response;
      try {
        response = await fetch(target, { headers, redirect: "follow", signal: AbortSignal.timeout(8000) });
        if (response.url && response.url !== target) noteUp4Mirror(target, response.url);
      } catch {
        response = await net.fetch(target, { headers, signal: AbortSignal.timeout(8000) });
      }
      const contentType = response.headers.get("content-type") || "";
      if (!response.ok || !contentType.startsWith("image/")) return new Response("poster unavailable", { status: 502 });
      return new Response(response.body, {
        headers: { "Content-Type": contentType, "Cache-Control": "public, max-age=86400" },
      });
    } catch {
      return new Response("poster unavailable", { status: 502 });
    }
  });

  // Relax response headers on the renderer for images / iframes.
  // Also fix Supabase auth CORS — in dev mode (localhost:5173) the
  // origin doesn't match the Supabase dashboard's allowed list.
  session.defaultSession.webRequest.onHeadersReceived((details, cb) => {
    if (details.webContentsId != null && cfRenderContents.has(details.webContentsId)) return cb({});
    const headers: Record<string, any> = { ...details.responseHeaders };
    for (const k of Object.keys(headers)) {
      const lower = k.toLowerCase();
      if (
        lower === "content-security-policy" ||
        lower === "x-frame-options" ||
        lower === "frame-options" ||
        lower === "cross-origin-embedder-policy" ||
        lower === "cross-origin-opener-policy"
      ) {
        delete headers[k];
      }
    }
    // Inject permissive CORS for video CDN hosts so the proxy's
    // credentials:"include" fetches don't hit Chromium's
    // net::ERR_FAILED when the CDN doesn't return
    // Access-Control-Allow-Credentials (streamwish CDNs like
    // premilkyway.com, cybervynx.com etc. never do). Scope to
    // video CDN hosts only — universal injection breaks Google
    // Fonts, analytics, and other third-party assets.
    const host = (() => { try { return new URL(details.url).hostname.toLowerCase(); } catch { return ""; } })();
    const isSupabase = host.includes("supabase.co");
    // A streamed manifest/segment/key OR an explicit media request on any
    // non-ad host counts as a video CDN — this catches streamwish's rotating
    // mirrors without matching the app's own fonts/analytics/script assets.
    const looksLikeStream =
      /\.(m3u8|ts|m4s|mp4|key)(\?|#|$)/i.test(details.url) ||
      (details as any).resourceType === "media";
    const isVideoCdn =
      /streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix|mp4upload|voe|dood|uqload|share4max|megamax|dailymotion|dmcdn/.test(host) ||
      (looksLikeStream && host.includes(".") && !isAdHost(host) && !isSupabase);
    if (isSupabase) {
      const origin = (() => {
        try { return new URL(details.referrer || "").origin; } catch { return "*"; }
      })();
      headers["access-control-allow-origin"] = [origin];
      headers["access-control-allow-credentials"] = ["true"];
    } else if (isVideoCdn) {
      // Drop any ACAO the CDN itself sent (any casing) so we don't emit a
      // conflicting duplicate.
      for (const k of Object.keys(headers)) {
        const lk = k.toLowerCase();
        if (lk === "access-control-allow-origin" || lk === "access-control-allow-credentials") delete headers[k];
      }
      if (inFlightProxyTargets.has(details.url)) {
        // Main-process proxy fetch (credentials:"include") — needs an exact
        // origin + allow-credentials mirrored from the request referrer.
        const origin = (() => {
          try { return new URL(details.referrer || "").origin; } catch { return "*"; }
        })();
        headers["access-control-allow-origin"] = [origin];
        headers["access-control-allow-credentials"] = ["true"];
      } else {
        // Renderer direct hls.js XHR (withCredentials=false) — wildcard, because
        // the browser's CORS check compares the response against the APP's real
        // origin (http://localhost in dev, "null" from file:// when packaged),
        // never the forged embed Referer. * is only valid without credentials.
        headers["access-control-allow-origin"] = ["*"];
      }
    }
    cb({ responseHeaders: headers });
  });

  // Capture video URLs the renderer's iframe-embed fetches. The
  // renderer subscribes via IPC and uses the captured URL to swap
  // playback into its own custom <video> element while still gaining
  // the reliability of the provider's real player initializing
  // everything (CF, autoplay, tokens). The renderer is responsible
  // for ignoring captures that don't belong to its current viewing
  // state — we just emit everything that looks like a real stream
  // from a known CDN host.
  function isDecoyStream(u: string) {
    return /test-videos\.co\.uk|bigbuckbunny|sample[-_.]|placeholder|tos\.mp4|googleapis\.com\/.*oggtheora|\/lol\/file\.mp4/i.test(u);
  }
  function isKnownVideoCdn(host: string): boolean {
    const h = host.toLowerCase();
    // Reject known ad / tracking / decoy hosts. Accept everything else
    // so yonaplay and any future provider work automatically without
    // needing manual additions to every regex list in the codebase.
    // AD_HOST_RE already cancels ad-network requests before they reach
    // this check, and the renderer gates captures by captureForEmbed.
    if (isAdHost(h)) return false;
    if (/test-videos\.co\.uk|bigbuckbunny|sample[-_.]|placeholder/.test(h)) return false;
    return h.includes(".") && !/^\d+\.\d+/.test(h);
  }
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (details.webContentsId != null && cfRenderContents.has(details.webContentsId)) return callback({});
    try {
      // Scraper slot fast-path: even before the page's player fires, capture
      // the first real .m3u8 a hidden scraper window requests (and kill its
      // invalid-host loads). Returns false for every non-slot request.
      if (tryFastPathRequest(details, callback)) return;
      const u = details.url;
      // Skip if this URL is being fetched BY the proxy itself — the
      // proxy operates on defaultSession too, and without this check
      // its own outbound fetches would loop back as new captures.
      if (inFlightProxyTargets.has(u)) return callback({});
      if (details.resourceType === "image") {
        const imageUrl = new URL(u);
        if (isUp4Host(imageUrl.hostname) && imageUrl.pathname.startsWith("/wp-content/uploads/")) {
          return callback({ redirectURL: `${POSTER_PROTOCOL}://anime4up${imageUrl.pathname}${imageUrl.search}` });
        }
      }
      // CRITICAL: match AD_HOST_RE against the HOSTNAME only, not the
      // full URL. The regex contains substrings like "mgid", "popunder",
      // "adcash", "tsyndicate" — testing against a full URL means any
      // CDN path or query token that happens to contain one of those
      // substrings gets cancelled, breaking the embed silently (iframe
      // loads but its player JS / token request returns blocked, page
      // renders black). Hostname-only avoids the false positives.
      const host = (() => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } })();
      if (host && isAdHost(host)) {
        // Media never needs blocking: an ad host serving the actual episode
        // stream does not exist, while legit CDNs on cheap TLDs (anime4up's
        // cdnN.<edge>.shop, streamwish mirrors on .top/.site/.icu) serve
        // playlists, segments and subtitles through these paths. Cancelling
        // them broke playback with a black player.
        const mediaRequest = details.resourceType === "media" ||
          /\.(?:m3u8|mp4|ts|m4s|vtt|key)(?:[?#]|$)/i.test(u);
        if (!mediaRequest) {
          console.info(`[ad-block] cancelled request to ${host}`);
          return callback({ cancel: true });
        }
      }
      // Block well-known ad script filenames / paths that escape the
      // hostname-based AD_HOST_RE (e.g. a CDN mirror hosting both the
      // video player and ad scripts on the same domain).
      if (/[\/.](?:popunder|popads|popmyads|adscripts?|advertisement|bannerads?|overlay|interstitial|prebid|vast|vpaid|adserver|admob|adx|ad[sv]?\d*)\.(?:js|php|html?)/i.test(u)) {
        console.info(`[ad-block] cancelled ad script ${u.split("/").pop()}`);
        return callback({ cancel: true });
      }
      if (/\.(m3u8|mp4)(\?|#|$)/i.test(u) && !isDecoyStream(u)) {
        if (host && isKnownVideoCdn(host)) {
          mainWindow?.webContents.send("pantoufa:video-captured", { url: u });
        }
      }
    } catch {}
    callback({});
  });
  session.defaultSession.webRequest.onBeforeRedirect((details) => {
    // Learn (and un-block) anime4up's rotating mirror before the redirected
    // request reaches the ad filter in onBeforeRequest.
    noteUp4Mirror(details.url, details.redirectURL);
    // Provider embeds hop to rotating mirrors on cheap TLDs (rubyvidhub.com →
    // nuvorel.top) that the TLD ad heuristic cancels — the "streamruby never
    // plays natively" bug. A server-side redirect from a host we already
    // trust is the provider's own mirror; allow it unless the target is a
    // named ad network (TLD rule neutralised by testing it as .com).
    try {
      const from = new URL(details.url).hostname.toLowerCase();
      const to = new URL(details.redirectURL).hostname.toLowerCase();
      if (to && to !== from && (dynamicAllowedHosts.has(from) || providerRefererForHost(from)) &&
          !AD_HOST_RE.test(to.replace(/\.[a-z]+$/, ".com"))) allowHost(details.redirectURL);
    } catch {}
    const token = details.url.match(/^https:\/\/witanime\.site\/watch\/stream-gate\/([a-f0-9]{64})$/i)?.[1];
    if (!token || !/^https?:\/\//i.test(details.redirectURL)) return;
    if (witGateRedirects.size >= 256) witGateRedirects.delete(witGateRedirects.keys().next().value!);
    witGateRedirects.set(token, details.redirectURL);
  });

  // The provider's embed iframe makes its own fetches to its CDN for
  // playlists and segments. Some CDNs (mp4upload, streamwish family)
  // whitelist a specific canonical Referer that doesn't always match
  // what the embed page's natural URL would produce. Force the right
  // one so playback inside the iframe is reliable.
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      // Catch-all — streamwish rotates CDN mirrors (cybervynx.com,
      // ghbrisk.com, etc.) that aren't in any static list. By matching
      // EVERY request and routing headers based on hostname inside the
      // callback, new mirrors get the correct Referer automatically.
      urls: ["*://*/*"],
    },
    (details, callback) => {
      // Only inject Referer for sub-resource requests (xhr, fetch, script,
      // media). Never touch mainFrame/subFrame navigations — the iframe
      // needs to load the embed page with its native Referer chain.
      const rt = (details as any).resourceType;
      if (details.webContentsId != null && cfRenderContents.has(details.webContentsId)) {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      // A packaged file:// frame has no referrer. Identify Pantoufa to the
      // official embed using the installed app ID, leaving player requests alone.
      const playerUrl = new URL(details.url);
      if (rt === "subFrame" && playerUrl.origin === "https://www.youtube.com" &&
          playerUrl.pathname === "/embed/C4EgSpv93AY") {
        const headers = details.requestHeaders;
        for (const key of Object.keys(headers)) if (key.toLowerCase() === "referer") delete headers[key];
        headers.Referer = "https://com.pantoufa.desktop/";
        return callback({ requestHeaders: headers });
      }
      if (/(^|\.)(youtube\.com|googlevideo\.com|ytimg\.com)$/.test(playerUrl.hostname)) {
        return callback({ requestHeaders: details.requestHeaders });
      }
      // Verification requests need the browser's own Origin and Referer.
      if (new URL(details.url).hostname === "challenges.cloudflare.com") {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      if (new URL(details.url).hostname === "witanime.site") {
        const headers = details.requestHeaders;
        // Chromium sends these lowercase; adding a cased key left the original
        // "Microsoft Edge WebView2" brand in place, which witanime 404s.
        for (const k of Object.keys(headers)) if (/^sec-ch-ua/i.test(k)) delete headers[k];
        headers["Sec-CH-UA"] = `"Chromium";v="${process.versions.chrome.split(".")[0]}", "Not_A Brand";v="99"`;
        headers["Sec-CH-UA-Mobile"] = "?0";
        headers["Sec-CH-UA-Platform"] = JSON.stringify(process.platform === "win32" ? "Windows" : "Linux");
      }
      // Our own app frame — never touch.
      if (rt === "mainFrame") {
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      // Embed iframe navigation (mp4upload, ok.ru, voe, dood, uqload, …). In a
      // packaged build the parent app origin is file://, so Chromium sends no
      // Referer here and the provider renders a BLACK player. Force the
      // provider's canonical domain as the frame Referer so the embed plays.
      // We strip any pre-existing file://-/localhost-derived Referer/Origin
      // first so the forged value is the one the provider sees.
      if (rt === "subFrame") {
        try {
          const fhost = new URL(details.url).hostname.toLowerCase();
          const pr = providerRefererForHost(fhost);
          if (pr) {
            const fhdrs = details.requestHeaders;
            for (const k of Object.keys(fhdrs)) {
              const lk = k.toLowerCase();
              if (lk === "referer" || lk === "origin") delete fhdrs[k];
            }
            fhdrs["Referer"] = pr.referer;
            callback({ requestHeaders: fhdrs });
            return;
          }
        } catch {}
        callback({ requestHeaders: details.requestHeaders });
        return;
      }
      const hdrs = details.requestHeaders;
      const proxyMarker = Object.keys(hdrs).find((k) => k.toLowerCase() === "x-pantoufa-proxy");
      if (proxyMarker) {
        delete hdrs[proxyMarker];
        callback({ requestHeaders: hdrs });
        return;
      }
      try {
        const host = new URL(details.url).hostname.toLowerCase();
        const existingRef = (() => {
          const k = Object.keys(hdrs).find((kk) => kk.toLowerCase() === "referer");
          return k ? String(hdrs[k]) : "";
        })();
        const hasReferer = !!existingRef;
        // hls.js XHR/fetch from our own app page always carries the app's own
        // Referer (http://localhost:5173/ in dev, file:// packaged). CDNs 403
        // that, so treat an app-origin Referer as if it were absent and force
        // the provider-canonical value in its place (the direct-play path).
        const appOriginRef = /^(https?:\/\/localhost|https?:\/\/127\.0\.0\.1|file:)/i.test(existingRef);
        let ref = "";
        let ori = "";
        // `force` = override the Referer even if the request already carries
        // one. The mp4upload direct-play path loads the raw .mp4 in a native
        // <video> (NOT through the proxy or an iframe), so the request inherits
        // the app's own file://-/localhost Referer — which mp4upload's CDN
        // rejects with 403, leaving a black player. Only-when-missing injection
        // silently kept that wrong Referer. Every OTHER provider's requests
        // originate inside their embed iframe (correct natural Referer) or go
        // through the proxy, so we leave those only-when-missing to avoid
        // clobbering a working full-path embed Referer.
        let force = false;
        // Set by branches whose CDN wants NO Referer/Origin at all (its own
        // player fetches with credentials omitted and the WAF rejects extras).
        let bare = false;
        if (/mp4upload/.test(host)) {
          ref = "https://www.mp4upload.com/";
          ori = "https://www.mp4upload.com";
          force = true;
        } else if (/streamwish|hgcloud|wishfast|wishembed|jwembed|hlswish|vibuxer|audinifer|masukestin|hanerix/.test(host)) {
          // Mobile parity (videoPlaybackHeaders): streamwish-family CDNs accept
          // the VIDEO host's registrable root (audinifer.com, vibuxer.com, …).
          // The streamwish.to literal and a stale embed origin both trip the
          // mirror's hotlink tarpit — measured live: 7–15s (or a 22s HLS
          // "Initial load exceeded" stall) against 1.2s with the video-host
          // root. This was the hgcloud "loads then stalls" cause.
          const root = host.split(".").slice(-2).join(".");
          ref = `https://${root}/`;
          ori = `https://${root}`;
        } else if (/voe\./.test(host)) {
          ref = "https://voe.sx/";
          ori = "https://voe.sx";
        } else if (/dood/.test(host)) {
          ref = "https://dood.li/";
          ori = "https://dood.li";
        } else if (/(^|\.)uqload\.[a-z]+$/i.test(host)) {
          ori = "https://" + host.split(".").slice(-2).join(".");
          ref = ori + "/";
        } else if (/share4max|megamax/.test(host)) {
          ref = "https://share4max.com/";
          ori = "https://share4max.com";
        } else if (/vid3rb/.test(host)) {
          // anime3rb's CDN (video.vid3rb.com) hotlink-checks the Referer: it
          // accepts the anime3rb.com SITE Referer (same value the extractor and
          // download path send) but tarpits anything else. Without this branch
          // the generic root-domain fallback below stamps https://vid3rb.com/
          // onto the direct <video> request, the CDN hangs the connection, and
          // it surfaces as "video stalled → Initial load exceeded 22000ms".
          // Force it (the request inherits the app's file://-/localhost Referer)
          // and send NO Origin — a cross-origin Origin trips the same check.
          ref = "https://anime3rb.com/";
          ori = "";
          force = true;
        } else if (rt === "image" && /(^|\.)(3asq\.online|lekmanga\.site|mangalik\.net|mangawy\.org|hijala\.(?:com|org))$/i.test(host)) {
          // Manga covers + chapter pages: the WP-Manga hosts and mangawy's
          // image CDN hotlink-check the Referer and 403 the app's
          // file:///localhost origin. Stamp the owning site (the same Referer
          // the mobile reader sends) and NO Origin.
          const site = /3asq/.test(host) ? "https://3asq.online/"
            : /mangawy/.test(host) ? "https://mangawy.org/"
            : /hijala\.org$/.test(host) ? "https://hijala.org/"
            : /hijala/.test(host) ? "https://hijala.com/"
            : "https://lekmanga.site/";
          ref = site;
          ori = "";
          force = true;
          // cf_clearance is bound to the User-Agent that earned it, and the
          // Cloudflare-pass window (pantoufa:cf-render) must keep Electron's
          // own UA — the spoofed Chrome UA never clears. Send the same one.
          for (const k of Object.keys(details.requestHeaders)) {
            if (k.toLowerCase() === "user-agent") delete details.requestHeaders[k];
          }
          details.requestHeaders["User-Agent"] = session.defaultSession.getUserAgent();
        } else if (/images\.anime3rb\.com/.test(host) || /^anime3rb\.com$/.test(host)) {
          // anime3rb's poster CDN (images.anime3rb.com) hotlink-checks the
          // Referer: it 403s the app's file:///localhost Referer but serves
          // 200 with the anime3rb.com site Referer (or none). The search
          // screen's <img> tags inherit the renderer's file:// origin, so
          // without forcing https://anime3rb.com/ here every anime3rb card
          // poster is rejected and the card renders image-less. Force it
          // and send NO Origin — a cross-origin Origin trips the same check.
          ref = "https://anime3rb.com/";
          ori = "";
          force = true;
        } else if (isUp4Host(host)) {
          // anime4up's poster CDN (w1.anime4up.rest/wp-content) hotlink-checks
          // the Referer: it 403s the app's dev localhost Referer but serves 200
          // with an anime4up site Referer (or none). Only witanime posters skip
          // this check, so Home (witanime-primary) looks fine while search —
          // which surfaces anime4up cards up front — renders them image-less.
          // Force the site Referer and send NO Origin (mirrors the anime3rb
          // poster branch). Only the renderer's <img> posters hit this session;
          // page scrapes go through the main-process fetch path.
          ref = "https://w1.anime4up.rest/";
          ori = "";
          force = true;
        } else if (/videa|vidvaita|vidit/.test(host)) {
          ref = "https://videa.hu/";
          ori = "https://videa.hu";
        } else if (/(^|\.)(?:vkuser\.net|okcdn\.ru)$/.test(host) && /^https:\/\/(?:vk\.com|vkvideo\.ru)$/.test(currentDirectEmbedOrigin || "")) {
          ref = "https://vk.com/";
          ori = "https://vk.com";
          force = true;
        } else if (/dailymotion|dmcdn/.test(host)) {
          ref = "https://www.dailymotion.com/";
          ori = "https://www.dailymotion.com";
        } else if (/ok\.ru|odnoklassniki|mycdn\.me/.test(host)) {
          // ok.ru streams its video from *.mycdn.me, which expects the
          // ok.ru embed Referer — not its own CDN domain.
          ref = "https://ok.ru/";
          ori = "https://ok.ru";
        } else if (/^drive\.usercontent\.google\.com$/.test(host)) {
          // Google Drive's download endpoint (the "google" server) is a plain
          // cookieless file URL; a forged Referer/Origin buys nothing and a
          // localhost/file one can only hurt, so send it bare.
          bare = true;
          force = true;
        } else if (/\.shop$/i.test(host) && /[?&]token=/.test(details.url)) {
          // Anime4up's featured-server CDN (cdnN.<edge>.shop/?token=…): the
          // signed URL is accepted without a Referer (the site fetches it with
          // credentials omitted) and the WAF rejects unexpected headers, so
          // strip any inherited Referer/Origin instead of injecting a
          // root-domain one.
          bare = true;
          force = true;
        } else if (!isAdHost(host) && host.includes(".") && !/^\d+\.\d+/.test(host)) {
          // Sub-resource on a CDN host that doesn't match any provider regex
          // (e.g. a rotating streamwish/voe mirror, or ok.ru's mycdn.me). Use
          // the EMBED FRAME's origin to pick the canonical Referer the CDN
          // expects, so token/segment requests aren't rejected (the classic
          // "loads then goes black" symptom on rotating mirrors).
          let frameOrigin = "";
          try { frameOrigin = ((details as any).frame?.origin || "").toLowerCase(); } catch {}
          let frameHost = "";
          try { frameHost = new URL(frameOrigin).hostname.toLowerCase(); } catch {}
          const fromFrame = frameHost ? providerRefererForHost(frameHost) : null;
          if (fromFrame) {
            ref = fromFrame.referer;
            ori = fromFrame.origin;
          } else {
            // Generic fallback: root-domain Referer for any non-ad host.
            const root = host.split(".").slice(-2).join(".");
            ref = `https://${root}/`;
            ori = `https://${root}`;
          }
        }
        // Replace when a branch forces it, when there's no Referer at all, OR
        // when the only Referer is our own app origin (the direct-play XHR case
        // — a real CDN 403s a localhost/file Referer).
        const replaceExisting = force || appOriginRef;
        if (replaceExisting) {
          // Drop any inherited Referer/Origin (any casing) first so we don't
          // emit a duplicate header — Chromium may have set "Referer" while
          // we'd add "referer", and the CDN could read the wrong one.
          for (const k of Object.keys(hdrs)) {
            const lk = k.toLowerCase();
            if (lk === "referer" || lk === "origin") delete hdrs[k];
          }
        }
        if (!bare && ref && (replaceExisting || !hasReferer)) {
          hdrs["Referer"] = ref;
          // Some CDNs (vid3rb) reject a cross-origin Origin — only set it when
          // a branch actually provides one (force already deleted any inherited
          // Origin above, so omitting it sends a bare, Origin-less request).
          if (ori) hdrs["Origin"] = ori;
        }
      } catch {}
      callback({ requestHeaders: hdrs });
    },
  );

  registerVideoProxy();

  ipcMain.handle("pantoufa:scrape", async (_evt, job: ScrapeJob) => {
    try {
      return await enqueue(job);
    } catch (e: any) {
      // Silently handle scraper timeouts (blocked sites, network issues).
      // The renderer already has .catch(() => null) on every scrape call;
      // we just prevent Electron from logging a noisy "Error occurred in
      // handler" every time an ISP blocks anime4up or a CDN mirror.
      return null;
    }
  });

  // Cloudflare pass for the manga hosts in a plain hidden window.
  // lekmanga.site and its s3storm image CDN sit behind CF managed challenges
  // (pages, and the older /manga/arb3/… uploads — e.g. Fight Class 3 ch. 1–142,
  // where a bare <img> gets 403 + cf-mitigated and the reader shows nothing).
  // A debugger-free BrowserWindow in the app's own session clears them in ~4s
  // even on a cold profile (verified live 2026-10-23); the CDP scraper slots
  // never do and the WebView2 helper can sit on "Just a moment…" for 25s+.
  // The cf_clearance it earns lives in defaultSession — bound to this UA + TLS
  // stack — and manga image requests are sent with the same UA, so the
  // reader's <img> requests pass afterwards too.
  const MANGA_CF_HOST_RE = /(^|\.)(lekmanga\.site|mangalik\.net|3asq\.online|mangawy\.org)$/i;
  const cfRenderInflight = new Map<string, Promise<string | null>>();
  const cfImageClearedAt = new Map<string, number>();
  let cfRenderActive = 0;
  const cfRenderWaiters: (() => void)[] = [];
  const CF_CHALLENGE_RE = /just a moment|cf-browser-verification|cf_chl_opt|challenge-platform\/h\/|id=["']cf-please-wait["']/i;

  /** Load `url` in a hidden window until `probe` (evaluated there) returns a string. */
  async function renderPastCloudflare(
    url: URL,
    probe: string,
    timeoutMs: number,
  ): Promise<string | null> {
    // Few windows at a time: a detail page + chapter prefetch + page retries
    // can all ask at once.
    if (cfRenderActive >= 2) await new Promise<void>((r) => cfRenderWaiters.push(r));
    cfRenderActive++;
    const site = `https://${url.hostname.replace(/^[^.]+\.(?=[^.]+\.[^.]+$)/, "")}/`;
    const win = new BrowserWindow({
      show: false,
      width: 1100,
      height: 800,
      webPreferences: { session: session.defaultSession, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    const contentsId = win.webContents.id;
    cfRenderContents.add(contentsId);
    // Keep Electron's own UA: the spoofed Chrome UA (PLAYBACK_UA) disagrees
    // with the Chromium-only client hints and never clears the challenge.
    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    try {
      void win.loadURL(url.toString(), { httpReferrer: site }).catch(() => {});
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 400));
        if (win.isDestroyed()) return null;
        const out = await win.webContents.executeJavaScript(probe, true).catch(() => null);
        if (typeof out === "string") return out;
      }
      return null;
    } finally {
      if (!win.isDestroyed()) win.destroy();
      cfRenderContents.delete(contentsId);
      cfRenderActive--;
      cfRenderWaiters.shift()?.();
    }
  }

  // Render a manga page past Cloudflare and return its HTML once `marker` is
  // present (or the raw body text for JSON endpoints).
  ipcMain.handle("pantoufa:cf-render", async (
    _evt,
    opts: { url: string; marker?: string; rawText?: boolean; timeoutMs?: number },
  ): Promise<string | null> => {
    let target: URL;
    try { target = new URL(String(opts?.url)); } catch { return null; }
    if (target.protocol !== "https:" || !MANGA_CF_HOST_RE.test(target.hostname)) return null;
    const marker = String(opts.marker ?? "");
    const rawText = !!opts.rawText;
    const key = `${rawText}|${marker}|${target}`;
    const existing = cfRenderInflight.get(key);
    if (existing) return existing;
    const probe = `(() => {
      if (document.readyState === "loading") return null;
      const html = document.documentElement ? document.documentElement.outerHTML : "";
      if (new RegExp(${JSON.stringify(CF_CHALLENGE_RE.source)}, "i").test(document.title + html.slice(0, 4000))) return null;
      if (${JSON.stringify(marker)} && html.indexOf(${JSON.stringify(marker)}) < 0) return null;
      const pre = ${rawText} && document.querySelector("body > pre");
      return pre ? pre.textContent : html;
    })()`;
    const pending = renderPastCloudflare(target, probe, Math.max(5000, Math.min(opts.timeoutMs ?? 25_000, 40_000)))
      .finally(() => cfRenderInflight.delete(key));
    cfRenderInflight.set(key, pending);
    return pending;
  });

  // Earn clearance for a challenged page image: navigate to the image itself
  // until the challenge page is replaced by the bitmap. A recent success is
  // reused so a 30-page chapter doesn't open 30 windows.
  ipcMain.handle("pantoufa:clear-image-challenge", async (_evt, rawUrl: string): Promise<boolean> => {
    let target: URL;
    try { target = new URL(String(rawUrl)); } catch { return false; }
    if (target.protocol !== "https:" || !MANGA_CF_HOST_RE.test(target.hostname)) return false;
    const host = target.hostname.toLowerCase();
    if (Date.now() - (cfImageClearedAt.get(host) ?? 0) < 30_000) return true;
    const key = `image|${host}`;
    let pending = cfRenderInflight.get(key);
    if (!pending) {
      pending = renderPastCloudflare(target, `document.contentType.indexOf("image/") === 0 ? "ok" : null`, 20_000)
        .finally(() => cfRenderInflight.delete(key));
      cfRenderInflight.set(key, pending);
    }
    const ok = (await pending) === "ok";
    if (ok) cfImageClearedAt.set(host, Date.now());
    return ok;
  });

  // Mute / unmute the main window's audio. The renderer calls this
  // while the hidden iframe is bootstrapping a provider's player so the
  // user doesn't hear ad audio during the brief URL-capture window. The
  // iframe still plays (capturing requires audio context) — we just
  // silence the speaker for the few seconds it takes to extract.
  // Custom title bar controls (frameless main window).
  ipcMain.handle("pantoufa:window-minimize", (evt) => {
    BrowserWindow.fromWebContents(evt.sender)?.minimize();
  });
  ipcMain.handle("pantoufa:window-toggle-maximize", (evt) => {
    const w = BrowserWindow.fromWebContents(evt.sender);
    if (!w) return;
    if (w.isFullScreen()) w.setFullScreen(false);
    else if (w.isMaximized()) w.unmaximize();
    else w.maximize();
  });
  ipcMain.handle("pantoufa:window-close", (evt) => {
    BrowserWindow.fromWebContents(evt.sender)?.close();
  });
  ipcMain.handle("pantoufa:window-state", (evt) => {
    const w = BrowserWindow.fromWebContents(evt.sender);
    return {
      maximized: !!w?.isMaximized(),
      fullscreen: !!w?.isFullScreen(),
      focused: !!w?.isFocused(),
      platform: process.platform,
    };
  });

  ipcMain.handle("pantoufa:set-muted", async (_evt, muted: boolean) => {
    try {
      mainWindow?.webContents.setAudioMuted(!!muted);
      return true;
    } catch {
      return false;
    }
  });

  // Direct provider extractors. Skip the iframe + capture cycle for
  // providers that expose a public manifest API — we hit the endpoint
  // from the main process and hand the resulting URL straight to the
  // custom player. No ads ever load, no token race.
  ipcMain.handle("pantoufa:direct-extract", async (
    _evt,
    opts: { provider: string; iframeUrl: string; background?: boolean },
  ): Promise<{ url: string; type: "hls" | "mp4"; subtitles?: MediaSubtitle[]; denied?: boolean } | null> => {
    // The embed page itself may sit on a cheap TLD the ad heuristic blocks
    // (anime4up's *.shop player host) — allow it before any fetch.
    allowHost(opts.iframeUrl);
    const run = async (): Promise<{ url: string; type: "hls" | "mp4"; subtitles?: MediaSubtitle[]; denied?: boolean } | null> => {
      if (opts.provider === "dailymotion") {
        return await extractDailymotion(opts.iframeUrl);
      }
      if (opts.provider === "videa") {
        return await extractVidea(opts.iframeUrl, opts.background);
      }
      if (opts.provider === "mega") {
        return await resolveMegaStream(opts.iframeUrl);
      }
      if (opts.provider === "streamwish") {
        return await extractStreamwish(opts.iframeUrl, opts.background);
      }
      if (opts.provider === "mp4upload") {
        return await extractMp4upload(opts.iframeUrl, opts.background);
      }
      if (opts.provider === "anime4upcdn") {
        return await extractAnime4upCdn(opts.iframeUrl);
      }
      if (opts.provider === "okru") {
        return await extractOkru(opts.iframeUrl);
      }
      if (opts.provider === "doodstream") {
        return await extractDood(opts.iframeUrl);
      }
      if (opts.provider === "vk") {
        return await extractVk(opts.iframeUrl, opts.background);
      }
      if (opts.provider === "share4max") {
        const resolved = await extractShare4max(opts.iframeUrl);
        if (resolved) return resolved;
      }
      // mixdrop (signed MP4) and the XFileSharing hosts (uqload, savefiles:
      // POST /dl -> HLS) resolve statically in ~1s; uqload used to wait on the
      // 25s headless capture.
      if (opts.provider === "mixdrop") {
        const resolved = await extractMixdrop(opts.iframeUrl);
        if (resolved) return resolved;
        return await extractViaCapture(opts.iframeUrl, "extract:mixdrop", 25000, opts.background);
      }
      if (opts.provider === "uqload") {
        const resolved = await extractXfs(opts.iframeUrl);
        if (resolved) return resolved;
      }
      if (opts.provider === "vid3rb") {
        return await extractVid3rb(opts.iframeUrl);
      }
      if (opts.provider === "gdrive") {
        return await extractGoogleDrive(opts.iframeUrl);
      }
      // Providers whose player requests a real .m3u8/.mp4 URL. Try the cheap
      // static-HTML pass first (most of these inline the source in packed JS,
      // so it resolves in <1s); the generic headless capture engine is the
      // fallback. Renderer falls back to the iframe on null.
      if (
        opts.provider === "voe" ||
        opts.provider === "share4max" ||
        opts.provider === "streamruby" ||
        opts.provider === "uqload" ||
        // videas.fr embeds inline their source like streamwish; the generic
        // static pass + capture resolves them (mobile has the same pairing).
        opts.provider === "videas" ||
        // luluvdo/lulustream serve plain .m3u8/.mp4 player requests the
        // generic pass captures — keeps them on the native player.
        opts.provider === "luluvdo" || opts.provider === "vikingfile"
      ) {
        const viaHtml = await extractViaHtml(opts.iframeUrl, `extract:${opts.provider}`);
        if (viaHtml) return viaHtml;
        // VikingFile often serves a human verification page with an empty
        // video tag. Don't spend a capture slot per quality during discovery.
        // An explicit selection still gets the full foreground resolver.
        if (opts.provider === "vikingfile" && opts.background) return null;
        // voe/share4max sometimes sit behind Cloudflare → allow extra time.
        const timeout = opts.provider === "uqload" ? 25000 : 32000;
        return await extractViaCapture(opts.iframeUrl, `extract:${opts.provider}`, timeout, opts.background);
      }
      return null;
    };
    try {
      // Key on `background`: a foreground click must never join a background
      // warm-up. The click calls cancelBackgroundScrapes (which may settle
      // that exact job as null) and needs its own priority extraction — the
      // renderer's resolve cache enforces the same separation (api.ts,
      // resolveVideo). Same-class duplicate calls still share one extraction.
      const result = await dedupeInFlight(
        directExtractInFlight,
        `${opts.provider}|${opts.iframeUrl}|${opts.background ? "bg" : "fg"}`,
        run,
      );
      // Whatever host actually serves the media is legitimate — exempt it from
      // the TLD ad heuristic so the renderer's player requests aren't cancelled.
      if (result?.url) allowHost(result.url);
      if (result?.subtitles) for (const track of result.subtitles) allowHost(track.url);
      return result;
    } catch (e) {
      console.warn("[direct-extract] failed:", e);
    }
    return null;
  });

  // Cheap liveness probe for a media URL the renderer is about to play:
  // a Range GET of the first 2 bytes (no full download) tells it whether the
  // URL still resolves before handing it to the <video>/hls.js player.
  // Mobile parity: mobile probes with videoPlaybackHeaders(iframeUrl). The
  // defaultSession onBeforeSendHeaders handler stamps a host-canonical Referer,
  // but streamwish-family mirrors mint their token against the EMBED origin
  // (only known to the renderer), so a failed first attempt is retried with the
  // embed origin explicitly and the X-Pantoufa-Proxy marker, which tells that
  // handler to leave the headers alone (same mechanism the video proxy uses).
  // Is a manga page image still there? Sources delete uploads while the
  // chapter page keeps listing them (3asq Naruto 590-700 are all 404), and the
  // renderer can't read a cross-origin status, so the reader asks here.
  // status 0 = network error/timeout (callers treat it as alive).
  ipcMain.handle("pantoufa:probe-manga-page", async (
    _evt,
    opts: { url: string; referer?: string },
  ): Promise<{ status: number; contentType: string; challenge: boolean }> => {
    try {
      const url = new URL(String(opts?.url || ""));
      if (url.protocol !== "http:" && url.protocol !== "https:") return { status: 0, contentType: "", challenge: false };
      allowHost(url.toString());
      const headers: Record<string, string> = {
        "User-Agent": mainWindow?.webContents.getUserAgent() || PLAYBACK_UA,
        Accept: "image/avif,image/webp,image/*,*/*;q=0.8",
        Range: "bytes=0-1023",
        // Keep our Referer: the onBeforeSendHeaders handler skips marked requests.
        "X-Pantoufa-Proxy": "1",
      };
      if (opts?.referer) headers.Referer = opts.referer;
      const res = await session.defaultSession.fetch(url.toString(), { headers, signal: AbortSignal.timeout(6000), redirect: "follow" });
      void res.body?.cancel().catch(() => {});
      // A Cloudflare challenge is a 403/503 HTML page too — not a deleted file.
      return { status: res.status, contentType: res.headers.get("content-type") || "", challenge: !!res.headers.get("cf-mitigated") };
    } catch {
      return { status: 0, contentType: "", challenge: false };
    }
  });

  ipcMain.handle("pantoufa:probe-media", async (
    _evt,
    opts: { url: string; iframeUrl?: string; hls?: boolean } | string,
  ): Promise<{ ok: boolean; status: number }> => {
    const raw = typeof opts === "string" ? opts : opts?.url;
    const embed = typeof opts === "string" ? "" : opts?.iframeUrl;
    const hls = typeof opts !== "string" && !!opts?.hls;
    if (!hls && (verifiedVidEdges.get(raw) ?? 0) > Date.now()) return { ok: true, status: 206 };
    let origin = "";
    try { if (embed && /^https?:/.test(embed)) origin = new URL(embed).origin; } catch {}
    return probeStream(raw, async (target, range, signal) => {
      allowHost(target);
      const host = new URL(target).hostname;
      const canonical = providerRefererForHost(host);
      const headers: Record<string, string> = {
        "User-Agent": PLAYBACK_UA, "Accept-Language": "en-US,en;q=0.9", Accept: "*/*",
        ...(range ? { Range: range } : {}),
      };
      const request = (extra: Record<string, string>) => fetchVideoUpstream(target, {
        method: "GET", headers: { ...headers, ...extra }, signal, redirect: "follow", cache: "no-store",
      }, range === "bytes=0-1");
      // Start with the shared session's normal provider policy. Retry with
      // the actual embed origin for rotating mirrors under the same deadline.
      const first = await request(canonical ? { Referer: canonical.referer, Origin: canonical.origin } : {});
      if (mediaResponse(first) || !origin || first.status === 429 || first.status === 404) return first;
      void first.body?.cancel().catch(() => {});
      return request({ Referer: origin + "/", Origin: origin, "X-Pantoufa-Proxy": "1" });
    }, 8000, hls);
  });

  // Real download throughput of a resolved stream. Discovery only proves a
  // server ANSWERS; on this user's ISP whole datacenter routes crawl (measured
  // 2026-11-24: Hetzner Falkenstein — vid3rb's files-4/5/6/10 — at 20-80KB/s
  // while every other DC ran at 4-10MB/s), so a reachable server could still
  // never play. Reads a slice of the file (progressive) or of the first media
  // segment (HLS) and reports body throughput plus what the stream needs.
  ipcMain.handle("pantoufa:measure-media", async (
    _evt,
    opts: { url: string; iframeUrl?: string; maxMs?: number },
  ): Promise<{ ok: boolean; kbps: number; needKbps: number; bytes: number; ms: number; host: string; status: number; totalBytes?: number }> => {
    const deadline = Date.now() + Math.min(Math.max(Number(opts?.maxMs) || 6000, 2000), 12000);
    const empty = { ok: false, kbps: 0, needKbps: 0, bytes: 0, ms: 0, host: "", status: 0 };
    const ua = mainWindow?.webContents.getUserAgent() || PLAYBACK_UA;
    let refOrigin = "";
    try { refOrigin = opts?.iframeUrl ? new URL(opts.iframeUrl).origin : ""; } catch {}
    const headersFor = (withRef: boolean, extra: Record<string, string> = {}) => ({
      "User-Agent": ua,
      "Accept-Language": "en-US,en;q=0.9",
      Accept: "*/*",
      ...(withRef && refOrigin ? { Referer: `${refOrigin}/`, Origin: refOrigin, "X-Pantoufa-Proxy": "1" } : {}),
      ...extra,
    });
    // net.request rather than session.fetch: Electron's fetch reports an empty
    // `res.url`, and the FINAL host (vid3rb's files-N box, not video.vid3rb.com)
    // is what a slow verdict must attach to.
    type Opened = { status: number; finalUrl: string; header: (n: string) => string; msg: Electron.IncomingMessage; req: Electron.ClientRequest };
    const openOnce = (url: string, headers: Record<string, string>) => new Promise<Opened | null>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = (v: Opened | null) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
      let req: Electron.ClientRequest;
      try {
        allowHost(url);
        req = net.request({ url, session: session.defaultSession, redirect: "manual", useSessionCookies: true });
        for (const [k, v] of Object.entries(headers)) { try { req.setHeader(k, v); } catch {} }
      } catch { done(null); return; }
      timer = setTimeout(() => { try { req.abort(); } catch {} done(null); }, Math.max(500, deadline - Date.now()));
      let finalUrl = url;
      let hops = 0;
      req.on("redirect", (_status, _method, redirectUrl) => {
        if (++hops > 6) { try { req.abort(); } catch {} done(null); return; }
        finalUrl = redirectUrl;
        try { allowHost(redirectUrl); } catch {}
        try { req.followRedirect(); } catch { done(null); }
      });
      req.on("response", (msg) => {
        done({
          status: msg.statusCode, finalUrl, msg, req,
          header: (n) => { const h = msg.headers[n.toLowerCase()]; return Array.isArray(h) ? h[0] || "" : String(h || ""); },
        });
      });
      req.on("error", () => done(null));
      req.end();
    });
    const get = async (url: string, extra: Record<string, string> = {}) => {
      for (const withRef of refOrigin ? [false, true] : [false]) {
        const r = await openOnce(url, headersFor(withRef, extra));
        if (r && (r.status === 200 || r.status === 206)) return r;
        if (r) { try { r.req.abort(); } catch {} }
        if (Date.now() >= deadline) break;
      }
      return null;
    };
    const readText = (r: Opened) => new Promise<string>((resolve) => {
      const parts: Buffer[] = [];
      let settled = false;
      const finish = () => { if (settled) return; settled = true; clearTimeout(timer); resolve(Buffer.concat(parts).toString("utf8")); };
      const timer = setTimeout(() => { try { r.req.abort(); } catch {} finish(); }, Math.max(300, deadline - Date.now()));
      r.msg.on("data", (c: Buffer) => { parts.push(c); });
      r.msg.on("end", finish);
      r.msg.on("error", finish);
    });
    // Steady-state body throughput. CDNs like vid3rb burst the first MBs then
    // pace (nginx limit_rate_after), so a short read reported 3.7MB/s for a
    // file that then streamed far slower. Once the read spans long enough,
    // only bytes after the first BURST_SKIP_MS count. TTFB excluded: it's
    // latency, not the rate playback can sustain.
    const BURST_SKIP_MS = 1500;
    let interrupted = false;
    const readRate = (r: Opened, maxBytes: number) => new Promise<{ bytes: number; ms: number; kbps: number }>((resolve) => {
      const t0 = Date.now();
      let bytes = 0;
      let markBytes = -1;
      let markAt = 0;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        vidMeasurements.delete(opts.url);
        try { r.req.abort(); } catch {}
        const end = Date.now();
        const ms = Math.max(1, end - t0);
        const steady = markBytes >= 0 && end - markAt >= 1000
          ? (bytes - markBytes) / ((end - markAt) / 1000)
          : bytes / (ms / 1000);
        resolve({ bytes, ms, kbps: Math.round(steady / 1024) });
      };
      const timer = setTimeout(finish, Math.max(300, deadline - Date.now()));
      if (/(^|\.)vid3rb\.com$/i.test(new URL(opts.url).hostname)) {
        vidMeasurements.set(opts.url, () => { interrupted = true; finish(); });
      }
      r.msg.on("data", (c: Buffer) => {
        bytes += c.length;
        if (markBytes < 0 && Date.now() - t0 >= BURST_SKIP_MS) { markBytes = bytes; markAt = Date.now(); }
        if (bytes >= maxBytes) finish();
      });
      r.msg.on("end", finish);
      r.msg.on("error", finish);
    });
    const hostOf = (u: string) => { try { return new URL(u).host; } catch { return ""; } };
    // One probe is one TCP connection, and this ISP gives each connection a
    // random route (0.4-19.7 MB/s to the same server at once, 2026-12-11). The
    // tunnel retires slow lanes and the read-ahead re-rolls them, so what
    // playback actually gets is closer to the best lane seen to the host.
    const withBestLane = (kbps: number, host: string) =>
      Math.max(kbps, Math.round(laneBest(host.replace(/:\d+$/, "")) / 1024));
    try {
      const url = new URL(String(opts?.url || ""));
      if (!/^https?:$/.test(url.protocol)) return empty;
      // Ran out the whole window without an answer: discovery already proved
      // this stream reachable, so silence for seconds is the link crawling
      // (anime4up's CDN took 28s for one 600KB segment) — a zero rate, not
      // "unknown". An HTTP error inside the window stays unknown.
      const timedOut = (host: string, needKbps = 0) => Date.now() >= deadline - 150
        ? { ok: true, kbps: 0, needKbps, bytes: 0, ms: 0, host, status: 0 }
        : { ...empty, needKbps };
      const first = await get(url.toString(), { Range: "bytes=0-" });
      if (!first) return timedOut(url.host);
      const ctype = first.header("content-type").toLowerCase();
      const looksHls = /mpegurl/.test(ctype) || /\.m3u8(\?|$)/i.test(url.pathname + url.search);
      if (!looksHls) {
        // Progressive: the needed rate is the file's average bitrate. Report
        // the full size (Content-Range total, else Content-Length) so the
        // renderer can divide it by the runtime instead of guessing from the
        // quality label.
        const range = /\/(\d+)\s*$/.exec(first.header("content-range"));
        const totalBytes = range ? Number(range[1]) : first.status === 200 ? Number(first.header("content-length") || 0) : 0;
        const { bytes, ms, kbps } = await readRate(first, 4_000_000);
        if (interrupted) return empty;
        const host = hostOf(first.finalUrl);
        return { ok: true, kbps: withBestLane(kbps, host), needKbps: 0, bytes, ms, host, status: first.status, totalBytes };
      }
      // HLS: master → lowest variant (ABR can always fall back to it) → a
      // media segment a few in (the first is often tiny).
      let playlistUrl = first.finalUrl;
      let text = await readText(first);
      let needKbps = 0;
      if (/#EXT-X-STREAM-INF/i.test(text)) {
        const lines = text.split(/\r?\n/);
        let best: { bw: number; uri: string } | null = null;
        for (let i = 0; i < lines.length; i++) {
          const m = /^#EXT-X-STREAM-INF:.*?\bBANDWIDTH=(\d+)/i.exec(lines[i]);
          if (!m) continue;
          const uri = (lines.slice(i + 1).find((l) => l.trim() && !l.startsWith("#")) || "").trim();
          const bw = Number(m[1]);
          if (uri && (!best || bw < best.bw)) best = { bw, uri };
        }
        if (!best) return empty;
        needKbps = Math.round(best.bw / 8 / 1024);
        playlistUrl = new URL(best.uri, playlistUrl).toString();
        const media = await get(playlistUrl);
        if (!media) return timedOut(hostOf(playlistUrl), needKbps);
        playlistUrl = media.finalUrl;
        text = await readText(media);
      }
      const segs = text.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
      if (!segs.length) return empty;
      const segIdx = Math.min(2, segs.length - 1);
      const segUrl = new URL(segs[segIdx], playlistUrl).toString();
      // A bare media playlist has no BANDWIDTH: estimate the bitrate from the
      // segment's size over its EXTINF duration.
      const durs = [...text.matchAll(/#EXTINF:([\d.]+)/gi)].map((m) => Number(m[1]));
      const seg = await get(segUrl);
      if (!seg) return timedOut(hostOf(segUrl), needKbps);
      const total = Number(seg.header("content-length") || 0);
      const { bytes, ms, kbps } = await readRate(seg, 3_000_000);
      if (!needKbps && total > 0 && durs[segIdx] > 0) needKbps = Math.round(total / 1024 / durs[segIdx]);
      // A segment that answered but delivered nothing in the window is a
      // stream that can't play: ok with zero rate, not "unknown".
      const segHost = hostOf(seg.finalUrl);
      return { ok: true, kbps: withBestLane(kbps, segHost), needKbps, bytes, ms, host: segHost, status: seg.status };
    } catch {
      return empty;
    }
  });

  // A user Play-click arrived: drop every queued/in-flight background scrape
  // (warm-ups, home/listing pre-resolves) so the priority extraction starts
  // immediately instead of waiting behind warm-up captures.
  ipcMain.handle("pantoufa:cancel-background-scrapes", async () => ({ cancelled: cancelBackgroundJobs() }));

  // Read-ahead proxy for progressive streams (see electron/readAhead.ts).
  initReadAhead({
    allowHost,
    userAgent: () => mainWindow?.webContents.getUserAgent() || PLAYBACK_UA,
  });
  ipcMain.handle("pantoufa:readahead-open", async (_e, opts: { url: string; runtimeSec?: number }) => {
    // Release the file connection before the player opens its own Range.
    vidMeasurements.get(opts?.url)?.();
    try { return await openReadAhead(String(opts?.url || ""), Number(opts?.runtimeSec) || undefined); }
    catch (e) { console.warn("[read-ahead] open failed:", e); return null; }
  });
  ipcMain.handle("pantoufa:readahead-stats", (_e, id: string) => readAheadStats(String(id || "")));
  ipcMain.handle("pantoufa:readahead-runtime", (_e, opts: { id: string; runtimeSec: number }) => {
    setReadAheadRuntime(String(opts?.id || ""), Number(opts?.runtimeSec) || 0);
    return true;
  });
  ipcMain.handle("pantoufa:readahead-close", (_e, id: string) => { closeReadAhead(String(id || "")); return true; });

  // Sidecar subtitle text (VTT) for the custom player. Fetched here so the
  // renderer gets a same-origin blob URL — a bare <track src> would need CORS
  // the provider CDNs don't send.
  ipcMain.handle("pantoufa:fetch-text", async (_evt, rawUrl: string): Promise<string | null> => {
    try {
      const url = new URL(String(rawUrl || ""));
      if (!/^https?:$/.test(url.protocol)) return null;
      allowHost(url.toString());
      const response = await session.defaultSession.fetch(url.toString(), {
        headers: { "User-Agent": PLAYBACK_UA, Accept: "text/vtt, text/plain, */*", "X-Pantoufa-Proxy": "1" },
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) return await response.text();
      // Same DoH-vs-OS-resolver split as the scrapers: the VTT host can be
      // unreachable through Chromium while the system resolver serves it.
      return await fetchViaSystemDns(url.toString(), { "User-Agent": PLAYBACK_UA, Accept: "text/vtt, text/plain, */*" }, 15000);
    } catch {
      return await fetchViaSystemDns(String(rawUrl || ""), { "User-Agent": PLAYBACK_UA, Accept: "text/vtt, text/plain, */*" }, 15000);
    }
  });

  ipcMain.handle("pantoufa:open-external", async (_evt, url: string) => {
    if (typeof url !== "string" || !/^https?:\/\//.test(url)) return false;
    await shell.openExternal(url);
    return true;
  });

  // WitAnime's current player is a same-session handshake: episode page →
  // sources manifest → prime token → gate redirect. Resolve that redirect in
  // the privileged main process so the renderer receives real provider embeds
  // that its native extractors can play.
  ipcMain.handle("pantoufa:wit-servers", async (evt, rawUrl: string) => {
    try {
      const episode = new URL(rawUrl);
      if (episode.protocol !== "https:" || episode.hostname !== "witanime.site" || !episode.pathname.startsWith("/watch/")) return null;
      // Read metadata in the same browser visit as the manifest. A separate
      // native GET adds an unnecessary request to the site's rate limiter.
      const html = "";
      // Provider from the manifest LABEL — the same mapping the in-page
      // extractor uses. The gate URL carries no provider pattern, so host
      // classification would call every entry generic and the watch screen
      // would drop them (or only iframe-play them).
      const providerForLabel = (label: string) => {
        if (label.includes("mp4upload")) return "mp4upload";
        if (/hgcloud|streamwish|wishfast/.test(label)) return "streamwish";
        if (/megamax|share4max/.test(label)) return "share4max";
        if (/mixdrop|mxdrop/.test(label)) return "mixdrop";
        if (/uqload|savefiles/.test(label)) return "uqload";
        if (label.includes("dood")) return "doodstream";
        if (label.includes("streamruby")) return "streamruby";
        if (label.includes("voe")) return "voe";
        if (label.startsWith("vk")) return "vk";
        if (label.includes("videas")) return "videas";
        if (label.includes("videa")) return "videa";
        if (/vik(?:i|1)ngfile/.test(label)) return "vikingfile";
        if (label.includes("mega")) return "mega";
        // Old shows (e.g. Hundred) carry a "google" row = a Drive /preview embed.
        if (label.includes("google")) return "gdrive";
        return "generic";
      };
      // The player handshake must run INSIDE the witanime page: the gate token
      // is bound to the session cookie AND the page's CSRF token, and
      // main-process fetches have no site context (Chromium withholds SameSite
      // cookies), so priming there created a different session and every gate
      // 404'd — the server list then pointed at dead gate URLs and every native
      // extraction fell back to the embed. One hidden window runs the flow
      // in-page: POST sources manifest → prime each token → GET each gate.
      // The gate's 302 target is captured network-side via onBeforeRedirect
      // (a cross-origin redirect is unreadable from the page's fetch), and is
      // the REAL provider embed the native extractors can play.
      const gateRedirects = witGateRedirects;
      type WitServer = { id: string; name: string; iframeUrl: string; provider: string; sandbox?: string | false; referrerPolicy?: string };
      type HandshakeItem = { label?: string; quality?: string; token?: string; iframeUrl?: string; sandbox?: string | false; referrerPolicy?: string };
      // Gate rows → servers. Unlanded gates ship as stream-gate iframes only in
      // the FINAL result (allowGates); progress emits landed embeds only.
      const toServers = (items: unknown, allowGates: boolean): WitServer[] => {
        const servers: WitServer[] = [];
        if (!Array.isArray(items)) return servers;
        for (const item of items as HandshakeItem[]) {
          const token = String(item?.token || "");
          // Debug/diagnostic rows carry no token — never surface them.
          if (!/^[a-f0-9]{64}$/i.test(token)) continue;
          let target = item.iframeUrl || gateRedirects.get(token) || "";
          if (!/^https?:\/\//i.test(target)) {
            // MEGA only plays through the native stream (no iframe fallback),
            // which needs the real mega.nz link — an unresolved gate is dead.
            if (!allowGates || providerForLabel(String(item.label || "")) === "mega") continue;
            target = `${episode.origin}/watch/stream-gate/${token}`;
          }
          if (servers.some((s) => s.iframeUrl === target)) continue;
          servers.push({
            id: token,
            name: `${item.label || "witanime"} ${item.quality || ""}`.trim(),
            iframeUrl: target,
            provider: providerForLabel(String(item.label || "")),
            sandbox: item.sandbox,
            referrerPolicy: item.referrerPolicy,
          });
        }
        return servers;
      };
      let progressCount = 0;
      const witT0 = Date.now();
      const handshake: unknown = await enqueue({
          onProgress: (value: unknown) => {
            const progress = value as { animeTitle?: string; items?: unknown } | null;
            const servers = toServers(progress?.items, false);
            if (servers.length <= progressCount || evt.sender.isDestroyed()) return;
            progressCount = servers.length;
            console.info(`[wit-servers] +${Date.now() - witT0}ms partial: ${servers.map((s) => s.name).join(", ")}`);
            evt.sender.send("pantoufa:wit-servers-progress", { url: rawUrl, servers, animeTitle: progress?.animeTitle || "" });
          },
          url: episode.toString(),
          injectAfter: `new Promise((resolve) => {
            (async () => {
              try {
                // Cloudflare interstitials / late hydration: wait for the
                // player config to exist before giving up.
                const waitStart = Date.now();
                const __t = { start: waitStart };
                while (!document.querySelector('[x-data*="watchPlayer"]') && Date.now() - waitStart < 20000) {
                  // witanime's rate-limit page never hydrates a player — bail
                  // now instead of idling out the whole 20s wait.
                  if (/طلبات كثيرة|too many requests/i.test(document.title)) {
                    resolve([{ debug: "rate-limited", href: location.href, title: document.title }]);
                    return;
                  }
                  await new Promise((r) => setTimeout(r, 250));
                }
                if (!document.querySelector('[x-data*="watchPlayer"]')) {
                  resolve([{ debug: true, href: location.href, title: document.title, htmlLen: document.documentElement.innerHTML.length }]);
                  return;
                }
                const csrfMeta = document.querySelector('meta[name="csrf-token"]');
                const csrf = (csrfMeta && csrfMeta.content) || "";
                const headers = { "X-CSRF-TOKEN": csrf, "Accept": "application/json" };
                const player = document.querySelector('[x-data*="watchPlayer"]');
                const cfg = (player && player.getAttribute("x-data")) || "";
                const m = cfg.match(/sourcesUrl:\\s*'([^']+)'/);
                if (!m) { resolve([{ debug: "no-sources-url", cfgLen: cfg.length, cfgHead: cfg.slice(0, 120) }]); return; }
                // The x-data attribute stores sourcesUrl with escaped slashes
                // (\u005c/) — unescape without regex-escaping games (same trick
                // the in-page scraper script uses).
                const sourcesUrl = m[1].split(String.fromCharCode(92) + "/").join("/");
                let manifest = null;
                for (let wait = 0; wait < 32; wait++) {
                  const state = window.Alpine && window.Alpine.$data && window.Alpine.$data(player);
                  if (state && state.sourcesLoaded) {
                    if (!state.sourcesError) manifest = { players: state.players };
                    break;
                  }
                  await new Promise((r) => setTimeout(r, 250));
                }
                if (!manifest) {
                  const manifestResp = await fetch(sourcesUrl, { method: "POST", headers });
                  if (!manifestResp.ok) { resolve([{ debug: manifestResp.status === 429 ? "rate-limited" : "manifest-" + manifestResp.status }]); return; }
                  manifest = await manifestResp.json();
                }
                __t.manifest = Date.now() - waitStart;
                const entries = [];
                const seen = {};
                Object.keys(manifest.players || {}).forEach((q) => {
                  (manifest.players[q] || []).forEach((e) => {
                    const label = String(e.label || "witanime").toLowerCase();
                    if (seen[label] || !/^[a-f0-9]{64}$/.test(String(e.token || ""))) return;
                    seen[label] = 1;
                    entries.push({ quality: q, label: label, token: e.token });
                  });
                });
                const provider = ${providerForLabel.toString()};
                const ranks = {streamwish:0, videa:1, videas:1, mp4upload:2, share4max:2,
                  mega:3, gdrive:3, mixdrop:3, uqload:3, doodstream:3, streamruby:3, voe:3, vk:4, vikingfile:5};
                const rank = (l) => ranks[provider(l)] ?? 9;
                entries.sort((a, b) => rank(a.label) - rank(b.label));
                // Every primed token is two more /watch/ hits against a limiter
                // that locks the whole IP out for 20+ minutes. Hosts the app
                // can't play natively (4shared, …) only ever iframe-play, so
                // skip them whenever natively playable ones exist.
                if (entries.filter((e) => rank(e.label) < 9).length >= 2) {
                  for (let i = entries.length - 1; i >= 0; i--) if (rank(entries[i].label) >= 9) entries.splice(i, 1);
                }
                const out = [{ animeTitle: document.querySelector('main h1')?.textContent?.trim() || "", pageTitle: document.title }];
                // ProviderBrowser (WebView2) writes each gate's 302 target into
                // window.__pantoufaGateRedirects as it lands, so wait only until
                // every gate has answered instead of a fixed sleep. The Electron
                // fallback captures redirects main-side, where the page can't
                // see them — it keeps the full wait.
                const inWebView = !!(window.chrome && window.chrome.webview);
                const landedCount = () => {
                  const g = window.__pantoufaGateRedirects || {};
                  return out.filter((item) => item.token && g[item.token]).length;
                };
                // Gates that answer do so within a second or two of their
                // iframe attaching; the rest rarely land later (measured: a
                // fixed 10s wait gained nothing over ~2s of quiet). Stop when
                // every gate landed, or nothing new landed for QUIET_MS, capped
                // at maxMs. Unlanded gates still ship as stream-gate iframes.
                const QUIET_MS = 3000;
                const waitForGates = async (maxMs) => {
                  const start = Date.now();
                  if (!inWebView) { await new Promise((r) => setTimeout(r, maxMs)); return; }
                  const total = out.filter((item) => item.token).length;
                  let seen = landedCount();
                  let lastChange = Date.now();
                  while (Date.now() - start < maxMs) {
                    const now = landedCount();
                    if (now >= total) return;
                    if (now !== seen) { seen = now; lastChange = Date.now(); }
                    else if (Date.now() - lastChange >= QUIET_MS) return;
                    await new Promise((r) => setTimeout(r, 150));
                  }
                };
                // Stream each gate's target out the moment it lands so the
                // player can list (and warm) that server immediately instead
                // of waiting for the slowest gate and the retry round.
                const posted = {};
                const postProgress = () => {
                  if (!inWebView) return;
                  const g = window.__pantoufaGateRedirects || {};
                  if (!out.some((item) => item.token && g[item.token] && !posted[item.token])) return;
                  const items = out.filter((item) => item.token && g[item.token]).map((item) => {
                    posted[item.token] = 1;
                    return { label: item.label, quality: item.quality, token: item.token, iframeUrl: g[item.token], sandbox: item.sandbox, referrerPolicy: item.referrerPolicy };
                  });
                  try { window.chrome.webview.postMessage({ pantoufaProgress: { animeTitle: out[0].animeTitle, items } }); } catch (e) {}
                };
                const progressTimer = setInterval(postProgress, 200);
                __t.prime = [];
                // Pace requests before sending. A fast third request can rate-limit
                // the redirect still in flight for the second player.
                for (const [index, e] of entries.entries()) {
                  if (index > 0) await new Promise((r) => setTimeout(r, index === 1 ? 1200 : 2400));
                  try {
                    const __p0 = Date.now();
                    const ready = await fetch("/watch/stream-source/" + e.token, { method: "POST", headers });
                    __t.prime.push(e.label + ":" + ready.status + ":" + (Date.now() - __p0));
                    // Keep landed servers and respect the source's rate limit.
                    if (ready.status === 429) {
                      out[0].limited = true;
                      if (out.length === 1) out[0].debug = "rate-limited";
                      break;
                    }
                    if (!ready.ok) continue;
                    const settings = await ready.json();
                    const frame = document.createElement("iframe");
                    frame.style.width = "360px";
                    frame.style.height = "200px";
                    frame.referrerPolicy = settings.referrerPolicy === "origin" ? "origin" : "no-referrer";
                    if (settings.sandbox !== false) frame.setAttribute("sandbox", typeof settings.sandbox === "string" ? settings.sandbox : "allow-scripts allow-same-origin allow-presentation allow-forms allow-orientation-lock");
                    frame.src = "/watch/stream-gate/" + e.token;
                    document.body.appendChild(frame);
                    out.push({ label: e.label, quality: e.quality, token: e.token, sandbox: settings.sandbox, referrerPolicy: settings.referrerPolicy });
                  } catch (err) {}
                }
                // The gate's anti-bot layer rejects fetch (Sec-Fetch-Mode:
                // cors) and top-level navigations, but accepts IFRAME
                // navigations (measured live: fetch → 404, iframe → 302).
                // Attach a hidden iframe per gate; main captures each
                // redirectURL via onBeforeRedirect.
                __t.primed = Date.now() - waitStart;
                await waitForGates(inWebView ? 6000 : 10000);
                __t.gates = Date.now() - waitStart;
                // Retry only gates the Windows browser saw fail; no second manifest.
                if (!out[0].limited && window.__pantoufaGateRedirects) {
                  for (const item of out) if (item.token && !window.__pantoufaGateRedirects[item.token]) {
                    await new Promise((r) => setTimeout(r, 700));
                    const ready = await fetch("/watch/stream-source/" + item.token, { method: "POST", headers });
                    if (ready.status === 429) break;
                    if (!ready.ok) continue;
                    const frame = document.createElement("iframe");
                    frame.referrerPolicy = item.referrerPolicy === "origin" ? "origin" : "no-referrer";
                    if (item.sandbox !== false) frame.setAttribute("sandbox", typeof item.sandbox === "string" ? item.sandbox : "allow-scripts allow-same-origin allow-presentation allow-forms allow-orientation-lock");
                    frame.src = "/watch/stream-gate/" + item.token;
                    document.body.appendChild(frame);
                  }
                  await waitForGates(inWebView ? 3000 : 4000);
                }
                for (const item of out) if (item.token) item.iframeUrl = window.__pantoufaGateRedirects?.[item.token];
                clearInterval(progressTimer);
                __t.done = Date.now() - waitStart;
                out[0].timing = __t;
                resolve(out);
              } catch (err) { resolve([{ debug: "catch: " + String(err).slice(0, 160), href: location.href }]); }
            })();
          })`,
          timeoutMs: 60000,
          priority: true,
          stopAfter: true,
        });
      // Electron-fallback visits record gate redirects main-side; give any
      // still in flight a beat to land. WebView2 visits already carry them.
      const needsSettle = Array.isArray(handshake) && (handshake as { token?: string; iframeUrl?: string }[])
        .some((item) => item?.token && !item.iframeUrl);
      if (needsSettle) await new Promise((resolve) => setTimeout(resolve, 800));
      if (Array.isArray(handshake) && handshake.length && (handshake[0] as any)?.debug) {
        console.info(`[wit-servers] handshake detail: ${JSON.stringify(handshake).slice(0, 400)}`);
        // Tell the renderer so it skips its static + headless fallbacks: they
        // hit the same limiter and only extend the lockout.
        if ((handshake[0] as any).debug === "rate-limited") return { servers: [], episodeTitle: "", animeTitle: "", rateLimited: true };
      }
      const servers = toServers(handshake, true);
      console.info(`[wit-servers] handshake ${Date.now() - witT0}ms timing=${JSON.stringify((Array.isArray(handshake) && (handshake[0] as any)?.timing) || null)}`);
      if (servers.length) console.info(`[wit-servers] ${servers.length} ready (${servers.map((s) => `${s.name} → ${s.iframeUrl.slice(0, 50)}`).join(", ")})`);
      const deent = (value: string) => value.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      // The new witanime watch page has no dedicated episode heading: its only
      // <h1> is the anime title and its <h3>s belong to the "related" rails, so
      // the old <main>…<h1> match returned the anime name as the episode title.
      // Take the label from the page <title> ("… الحلقة 10 مترجمة …") or, failing
      // that, from the /watch/<slug>/<n> URL.
      const epHeading = html.match(/class=["'][^"']*(?:episode-title|main-section)[^"']*["'][\s\S]*?<h3[^>]*>([\s\S]*?)<\/h3>/i);
      let episodeTitle = epHeading ? deent(epHeading[1]) : "";
      if (!episodeTitle) {
        const pageTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || "";
        const fromTitle = pageTitle.match(/[\u0600-\u06FF]+\s*\d+/);
        if (fromTitle) episodeTitle = deent(fromTitle[0]);
      }
      if (!episodeTitle) {
        try {
          const path = new URL(rawUrl).pathname;
          const num = path.match(/\/watch\/(?:movie\/)?[^/]+\/(\d+)/)?.[1];
          if (num) episodeTitle = (path.includes("/movie/") ? "\u0641\u064a\u0644\u0645 " : "\u0627\u0644\u062d\u0644\u0642\u0629 ") + num;
        } catch {}
      }
      const pageInfo = Array.isArray(handshake) ? handshake.find((item: any) => item?.animeTitle) as { animeTitle?: string } | undefined : undefined;
      const animeLink = html.match(/anime-page-link[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i);
      const h1 = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
      return {
        servers,
        episodeTitle,
        animeTitle: pageInfo?.animeTitle || (animeLink ? deent(animeLink[1]) : (h1 ? deent(h1[1]) : "")),
      };
    } catch (e) {
      console.warn("[wit-servers] failed:", e);
      return null;
    }
  });

  // Privileged JSON/text fetch from the main process. Used for AniList (schedule,
  // seasons, upcoming, title detail) and the translate endpoint: net.fetch rides
  // the DoH resolver and has NO CORS, so it works where the renderer's
  // cross-origin fetch (from a file:// / localhost origin, or on a network that
  // DNS-blocks these hosts) silently fails. Returns the body text, or null.
  ipcMain.handle("pantoufa:fetch-json", async (
    _evt,
    opts: { url: string; method?: string; body?: string; headers?: Record<string, string> },
  ): Promise<string | null> => {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await net.fetch(opts.url, {
        method: opts.method || "GET",
        headers: opts.headers || {},
        body: opts.body,
        signal: controller.signal,
        redirect: "follow",
      });
      clearTimeout(t);
      if (!res.ok) return null;
      return await res.text();
    } catch {
      clearTimeout(t);
      return null;
    }
  });

  // Privileged HTML fetch from the main process (no CORS, any port). Used to
  // read anime4up episode pages directly: their server list lives in the
  // static HTML (<li data-watch>), so a plain GET is far faster and more
  // reliable than rendering the page in a headless window (which trips
  // anime4up's ad redirects / JS gates). Returns the body text, or null.
  //
  // anime4up is intermittently flaky: a single GET routinely hits a timeout,
  // a 429 rate-limit (the resolve chain fires several GETs in a burst), a 503,
  // or a transient Cloudflare hiccup. The anime4up→servers chain is THREE such
  // GETs back-to-back (search → episode list → server list), so any one of
  // them returning null used to collapse the whole chain and leave the user
  // waiting on the renderer's slow (1.5s–15s) backoff loops — that's the
  // "servers take forever / sometimes never show" symptom. Retry each GET a few
  // times with a short per-attempt timeout and a small growing backoff so a
  // transient miss self-heals in well under a second instead of bubbling up.
  type FetchHtmlOpts = { url: string; referer?: string; attempts?: number; timeoutMs?: number; accept?: string };
  // Renderer asks before spending anime3rb work (see hostHardBlocked).
  ipcMain.handle("pantoufa:host-hard-blocked", (_evt, url: string): boolean => isHostHardBlocked(url));
  // Free qualities of a vid3rb player (e.g. [1080, 720, 480]); also warms the
  // source cache extractVid3rb reuses at play time.
  // Settings: the automatic anime3rb bypass (on by default; "off" disables it).
  ipcMain.handle("pantoufa:bypass-status", async () => { await bypass().load(); return bypass().snapshot(); });
  ipcMain.handle("pantoufa:bypass-set-mode", async (_evt, mode: unknown) => {
    if (mode === "on" || mode === "off") await bypass().setMode(mode);
    return bypass().snapshot();
  });
  ipcMain.handle("pantoufa:vid3rb-resolutions", async (_evt, playerUrl: string): Promise<number[]> => {
    try {
      if (!/(^|\.)vid3rb\.com$/i.test(new URL(playerUrl).hostname)) return [];
    } catch { return []; }
    const got = await loadVid3rbSources(playerUrl);
    return got ? got.sources.map((s) => s.res).filter((r) => r > 0) : [];
  });
  ipcMain.handle("pantoufa:fetch-html", async (_evt, opts: FetchHtmlOpts): Promise<string | null> => {
    // anime4up: go straight to the live mirror (see noteUp4Mirror) and hand the
    // renderer canonical w1.anime4up.rest links whichever host answered.
    const requested = opts.url;
    const isUp4 = (() => { try { return isUp4Host(new URL(requested).hostname); } catch { return false; } })();
    // anime3rb: browser retry when the HTTP paths saw the firewall page, then
    // Wayback once the host is confirmed blocked (no-op for other hosts).
    if (!isUp4) {
      // A recently banned user gets the WARP tunnel back before the request.
      if (isAnime3rbComUrl(opts.url)) await bypass().ensureIfRecentlyBlocked().catch(() => {});
      return (await fetchHtmlOnce(opts)) ?? (await anime3rbFallback(opts.url, () => fetchHtmlOnce(opts)));
    }
    const target = up4FetchUrl(requested);
    let html = await fetchHtmlOnce({ ...opts, url: target });
    // The remembered mirror rotated away — retry via the canonical host, whose
    // redirect teaches us the new mirror.
    if (!html && target !== requested) {
      if (up4ActiveMirror && target.includes(up4ActiveMirror)) up4ActiveMirror = null;
      html = await fetchHtmlOnce(opts);
    }
    return html ? canonicalizeUp4Html(html) : html;
  });

  // anime4up hashed servers (2026-11-29). data-watch no longer holds embed
  // URLs: each server is an opaque 64-hex id the site's player resolves with
  //   POST <episode page>?a4sl_media=1   ep=<episodeId>&kind=watch&id=<hex>
  // → {"play": embedUrl}. The endpoint checks Origin/Referer against the LIVE
  // mirror host ({"message":"Origin not allowed"} for w1.anime4up.rest), so
  // the POST goes to the mirror noted by noteUp4Mirror (learned from the 307
  // on the page GET, or here if it isn't known yet). Returned URLs are
  // canonicalized to w1.anime4up.rest like every other anime4up link we hand
  // the renderer. Null entries = that id didn't resolve.
  ipcMain.handle("pantoufa:up4-resolve-watch", async (
    _evt,
    opts: { episodeUrl: string; ep: string; ids: string[] },
  ): Promise<(string | null)[]> => {
    const ids = (opts.ids || []).filter((id) => /^[a-f0-9]{64}$/.test(id)).slice(0, 40);
    if (!ids.length || !/^\d+$/.test(String(opts.ep || ""))) return ids.map(() => null);
    let pageUrl: string;
    try {
      if (!up4ActiveMirror) {
        const probe = await net.fetch(opts.episodeUrl, { method: "HEAD", redirect: "follow" }).catch(() => null);
        if (probe?.url) noteUp4Mirror(opts.episodeUrl, probe.url);
      }
      pageUrl = up4FetchUrl(opts.episodeUrl).split(/[?#]/)[0];
    } catch {
      return ids.map(() => null);
    }
    const origin = new URL(pageUrl).origin;
    const init = (id: string) => ({
      method: "POST",
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
        Origin: origin,
        Referer: pageUrl,
      },
      body: `ep=${encodeURIComponent(opts.ep)}&kind=watch&id=${id}`,
    });
    const playFrom = async (res: Response | null): Promise<string | null> => {
      if (!res?.ok) return null;
      try {
        const play = (JSON.parse(await res.text()) as { play?: unknown })?.play;
        return typeof play === "string" && /^https?:\/\//i.test(play) ? canonicalizeUp4Html(play) : null;
      } catch {
        return null;
      }
    };
    const resolveOne = async (id: string): Promise<string | null> => {
      // Node's client first: Chromium's net.fetch strips the Origin/Referer this
      // endpoint keys on (verified: every id came back null through it). net.fetch
      // stays as the fallback for networks that DNS-block the mirror (DoH path).
      const viaNode = await playFrom(await fetch(`${pageUrl}?a4sl_media=1`, { ...init(id), signal: AbortSignal.timeout(9000) }).catch(() => null));
      if (viaNode) return viaNode;
      return playFrom(await net.fetch(`${pageUrl}?a4sl_media=1`, { ...init(id), signal: AbortSignal.timeout(9000) }).catch(() => null));
    };
    // 4 at a time: a 16-server burst invites a 429, serial adds seconds.
    const out: (string | null)[] = ids.map(() => null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (next < ids.length) {
        const i = next++;
        out[i] = await resolveOne(ids[i]);
      }
    }));
    return out;
  });

  async function fetchHtmlOnce(opts: FetchHtmlOpts): Promise<string | null> {
    // Cloudflare FIREWALL block remembered for this host: every path (edge,
    // Chromium, OS resolver) gets the same block page — fail instantly.
    if (isHostHardBlocked(opts.url)) return null;
    // anime3rb's edge does NOT 404 unknown paths — it TARPITS them (the
    // connection hangs until our timeout), and a burst of stalled probes gets
    // the whole site blackholed for a while. Callers probing such hosts pass
    // attempts/timeoutMs overrides so a miss costs seconds, not half a minute.
    const ATTEMPTS = Math.max(1, Math.min(opts.attempts ?? 3, 5));
    // While the WARP bypass routes this host, only Chromium's stack (which
    // follows the session's PAC routing) may carry it: the edge path and the
    // Node/system-DNS fallbacks would go around the tunnel. Tunnelled pages
    // also get 1.5x the budget (measured: One Piece's title page took 8.5 s of
    // its 15 s through WARP) — not more, since anime3rb tarpits slug misses.
    const tunneled = bypass().socksPortFor(opts.url) != null;
    const PER_ATTEMPT_TIMEOUT_MS = Math.max(1000, Math.min((opts.timeoutMs ?? 9000) * (tunneled ? 1.5 : 1), 30000));
    // lekmanga.site (mangalik) answers a desktop Chrome UA with a Cloudflare
    // challenge but serves the page to an Android one (verified 2026-10-31) —
    // without it every mangalik page fell to the slow hidden-window path and
    // works like Naruto lost their mangalik chapters.
    const mobileUaHost = (() => { try { return /(^|\.)(lekmanga\.site|mangalik\.net)$/i.test(new URL(opts.url).hostname); } catch { return false; } })();
    const sourceHeaders = {
      "User-Agent": mobileUaHost
        ? "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36"
        : "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      // witanime's /new-episodes pager answers JSON only when asked for it.
      "Accept": opts.accept || "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "ar,en;q=0.9",
      ...(opts.referer ? { Referer: opts.referer } : {}),
    };
    await awaitHostCooldown(opts.url);
    // The normal resolver can blackhole both source sites. Use the reachable
    // edge first so title/episode lookups avoid the 8–12 second timeout.
    if (!tunneled) {
      const viaEdge = await fetchSourceViaWorkingEdge(opts.url, sourceHeaders, PER_ATTEMPT_TIMEOUT_MS);
      if (viaEdge) return viaEdge;
      if (isHostHardBlocked(opts.url) || firewallSeenRecently(opts.url)) return null;
    }
    // JSON endpoints (witanime's /new-episodes pager) 404 through Chromium's
    // net stack — it rewrites the request headers the route keys on — so ask
    // the plain Node client first and keep net.fetch as the DNS-block fallback.
    if (opts.accept && !tunneled) {
      const viaNode = await fetchViaSystemDns(opts.url, sourceHeaders, PER_ATTEMPT_TIMEOUT_MS);
      if (viaNode) return viaNode;
    }
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      await awaitHostCooldown(opts.url);
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), PER_ATTEMPT_TIMEOUT_MS);
      let retryDelayMs = 600 * attempt;
      try {
        // net.fetch (Chromium net stack) instead of global fetch (Node/undici)
        // so this rides the DoH host resolver configured in whenReady — undici
        // uses the system resolver and would still hit the ISP's DNS block,
        // which is exactly why anime4up/anime3rb servers go missing on some
        // WiFi networks but show on mobile data.
        const res = await net.fetch(opts.url, {
          signal: controller.signal,
          headers: sourceHeaders,
        });
        clearTimeout(t);
        if (res.url && res.url !== opts.url) noteUp4Mirror(opts.url, res.url);
        if (res.ok) {
          clearHostHardBlock(opts.url);
          return await res.text();
        }
        if (res.status === 403) {
          const body = await res.text().catch(() => "");
          if (looksLikeCfHardBlock(body)) {
            noteFirewallSeen(opts.url);
            return null;
          }
        }
        // Retry the transient/edge statuses (rate-limit, Cloudflare, 5xx);
        // a hard 4xx (404/410) won't change on retry, so bail immediately.
        const retryable = res.status === 429 || res.status === 403 || res.status >= 500;
        if (!retryable) return null;
        // 429/503 mean "too fast": honour the server's Retry-After and step back
        // harder than the generic 600ms, otherwise the retry lands inside the
        // same rate-limit window and every attempt is wasted.
        if (res.status === 429 || res.status === 503) {
          const retryAfter = retryAfterMs(res.headers.get("retry-after"));
          if (res.status === 429 || retryAfter > 0) noteHostThrottle(hostFrom(opts.url), retryAfter);
          retryDelayMs = Math.max(retryAfter, 1200 * attempt);
        }
      } catch {
        clearTimeout(t);
      }
      // The DoH resolver can hand back unreachable parked IPs for
      // Cloudflare-hosted sources (see fetchViaSystemDns) — before burning a
      // retry on Chromium, try the same GET through the OS resolver.
      const viaNode = tunneled ? null : await fetchViaSystemDns(opts.url, sourceHeaders, PER_ATTEMPT_TIMEOUT_MS);
      if (viaNode) return viaNode;
      if (attempt === ATTEMPTS) return null;
      // Growing backoff between attempts (0.6s, 1.2s, or the server's own
      // Retry-After) — long enough to ride out a rate-limit burst, short enough
      // that recovery stays near-instant.
      await new Promise((r) => setTimeout(r, retryDelayMs));
    }
    return null;
  }

  // ── Offline downloads ──
  // Stream a resolved progressive .mp4 to <userData>/downloads/<id>.mp4 with the
  // per-provider Referer the signed URL needs, emitting throttled progress to
  // the renderer. The renderer resolves the URL (lib/api resolveDownloadUrl) and
  // owns the metadata index (lib/downloads) — this handler only moves bytes.
  ipcMain.handle("pantoufa:download-start", async (
    _evt,
    opts: { id: string; url: string; provider: string },
  ): Promise<{ ok: boolean; total?: number }> => {
    const { id, url, provider } = opts;
    if (!id || !url) return { ok: false };
    if (activeDownloads.has(id)) return { ok: false };
    const dest = downloadPathFor(id);
    const partial = `${dest}.part`;
    const controller = new AbortController();
    activeDownloads.set(id, controller);
    const headers: Record<string, string> = { "User-Agent": VIDEO_UA };
    if (provider === "mp4upload") headers.Referer = "https://www.mp4upload.com/";
    else if (provider === "vid3rb") headers.Referer = "https://anime3rb.com/";
    let ws: fs.WriteStream | null = null;
    try {
      try { fs.unlinkSync(dest); } catch {}
      try { fs.unlinkSync(partial); } catch {}
      const resp = await session.defaultSession.fetch(url, {
        method: "GET",
        headers,
        redirect: "follow",
        signal: controller.signal,
        cache: "no-store",
      });
      if (!resp.ok || !resp.body) { activeDownloads.delete(id); return { ok: false }; }
      const total = parseInt(resp.headers.get("content-length") || "0", 10) || 0;
      ws = fs.createWriteStream(partial);
      const reader = (resp.body as ReadableStream<Uint8Array>).getReader();
      let bytes = 0;
      let lastEmit = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          bytes += value.byteLength;
          await new Promise<void>((res, rej) => ws!.write(Buffer.from(value), (e) => (e ? rej(e) : res())));
          const now = Date.now();
          if (now - lastEmit > 400) {
            lastEmit = now;
            mainWindow?.webContents.send("pantoufa:download-progress", { id, bytes, total });
          }
        }
      }
      await new Promise<void>((res) => ws!.end(res));
      ws = null;
      if (!isValidDownloadedMp4(partial)) {
        try { fs.unlinkSync(partial); } catch {}
        activeDownloads.delete(id);
        return { ok: false };
      }
      fs.renameSync(partial, dest);
      activeDownloads.delete(id);
      mainWindow?.webContents.send("pantoufa:download-progress", { id, bytes, total: total || bytes });
      return { ok: true, total: total || bytes };
    } catch (e) {
      activeDownloads.delete(id);
      try { ws?.end(); } catch {}
      try { fs.unlinkSync(partial); } catch {}
      try { fs.unlinkSync(dest); } catch {}
      return { ok: false };
    }
  });

  ipcMain.handle("pantoufa:download-delete", async (_evt, id: string): Promise<boolean> => {
    const ctrl = activeDownloads.get(id);
    if (ctrl) { try { ctrl.abort(); } catch {} activeDownloads.delete(id); }
    const dest = downloadPathFor(id);
    try { fs.unlinkSync(dest); } catch {}
    try { fs.unlinkSync(`${dest}.part`); } catch {}
    return true;
  });

  ipcMain.handle("pantoufa:download-query", async (_evt, id: string) => {
    const filePath = downloadPathFor(id);
    try {
      const stat = fs.statSync(filePath);
      return { exists: true, valid: isValidDownloadedMp4(filePath), size: stat.size };
    } catch {
      return { exists: false, valid: false, size: 0 };
    }
  });

  // Kept for backwards compatibility; no-op now that we proxy.
  ipcMain.handle("pantoufa:set-video-referer", (_e, embedUrl: string | null) => {
    try { currentDirectEmbedOrigin = embedUrl ? new URL(embedUrl).origin : null; }
    catch { currentDirectEmbedOrigin = null; }
    return true;
  });

  // Track which iframe the renderer is currently watching so did-fail-load
  // can ignore sub-resource failures (ad iframes inside embed pages) and
  // only fast-advance when the actual embed iframe fails.
  ipcMain.handle("pantoufa:set-active-iframe", (_evt, url: string | null) => {
    activeIframeUrl = url;
  });

  ipcMain.handle("pantoufa:install-update", () => {
    try { autoUpdater.quitAndInstall(); return true; } catch { return false; }
  });

  // Manual "check for updates" trigger (Settings). Reuses the same function
  // the periodic check calls (assigned below in the packaged-only block).
  ipcMain.handle("pantoufa:check-updates", async (): Promise<{ ok: boolean; error?: string }> => {
    if (!runUpdateCheck) return { ok: false, error: "update checks are only available in packaged builds" };
    try {
      return await runUpdateCheck();
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Renderer-requested OS notification (no server push — fires while the app
  // runs). A click focuses the app and forwards its payload to the renderer.
  ipcMain.handle("pantoufa:notify", (_evt, opts: { title: string; body: string; data?: unknown }) => {
    if (!Notification.isSupported()) return false;
    try {
      const n = new Notification({ title: String(opts?.title ?? ""), body: String(opts?.body ?? "") });
      n.on("click", () => {
        if (!mainWindow) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send("pantoufa:notification-click", opts?.data ?? null);
      });
      n.show();
      return true;
    } catch {
      return false;
    }
  });

  createMainWindow();

  // Auto-updater: check GitHub releases on launch + every hour. Notifies the
  // renderer when an update is available (so we can show our own popup) and
  // when it's downloaded and ready to install.
  //
  // Everything is logged to <userData>/updater.log so silent failures (check,
  // download, or install) are diagnosable on the user's machine — previously
  // errors were swallowed (.catch(() => {}) + a console.warn that goes nowhere
  // in a packaged build), so a non-updating install looked identical to a
  // working one. Errors are also forwarded to the renderer for a visible toast.
  if (!isDev) {
    const log = createUpdaterLogger();

    autoUpdater.logger = log as unknown as typeof autoUpdater.logger;
    autoUpdater.autoDownload = true;
    autoUpdater.autoInstallOnAppQuit = true;

    log.info(`init — installed v${app.getVersion()}, feed = github:techvibedz/anime-desktop`);

    autoUpdater.on("checking-for-update", () => log.info("checking for update…"));
    autoUpdater.on("update-available", (info) => {
      log.info(`update available: v${info.version}`);
      mainWindow?.webContents.send("pantoufa:update-available", {
        version: info.version,
        releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : "",
      });
    });
    autoUpdater.on("update-not-available", (info) => {
      log.info(`no update — already on the latest (v${info?.version ?? app.getVersion()})`);
    });
    autoUpdater.on("download-progress", (p) => {
      log.info(`downloading ${Math.round(p.percent)}% — ${Math.round(p.transferred / 1e6)}/${Math.round(p.total / 1e6)} MB`);
    });
    autoUpdater.on("update-downloaded", (info) => {
      log.info(`downloaded v${info.version} — ready to install on restart`);
      mainWindow?.webContents.send("pantoufa:update-downloaded", {
        version: info.version,
        releaseNotes: typeof info.releaseNotes === "string" ? info.releaseNotes : "",
      });
    });
    autoUpdater.on("error", (err) => {
      log.error("error:", err);
      mainWindow?.webContents.send("pantoufa:update-error", {
        message: err?.message || String(err),
      });
    });

    const check = async (): Promise<{ ok: boolean; error?: string }> => {
      try {
        await autoUpdater.checkForUpdates();
        return { ok: true };
      } catch (e) {
        log.error("checkForUpdates threw:", e);
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
    };
    runUpdateCheck = check;
    setTimeout(check, 5000);
    updateCheckInterval = setInterval(check, 60 * 60 * 1000);
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

}

app.on("window-all-closed", () => {
  if (updateCheckInterval) { clearInterval(updateCheckInterval); updateCheckInterval = null; }
  if (process.platform !== "darwin") {
    if (isDev) {
      // Dev mode: exit immediately so concurrently -k detects it
      // and kills the Vite dev server. app.exit() skips the event
      // loop, terminates all child processes instantly.
      app.exit(0);
    } else {
      // Production: normal quit so autoInstaller can apply updates.
      app.quit();
    }
  }
});
