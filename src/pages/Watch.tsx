import { isOfficialFallback, osnFinale, trustedSources, mergeEpisodes } from "../lib/supplementalEpisodes";
import { useEffect, useRef, useState, useCallback, useMemo } from "react";
import { createPortal } from "react-dom";
import { useParams, useSearchParams, Link, useNavigate } from "react-router-dom";
import Hls from "hls.js";
import {
  fetchVideoServers, fetchCompleteVideoServers, enrichServersFromUp4, resolveVideo, fetchEpisodes, fetchEpisodesUp4, fetchAnime3rbEpisodes,
  resolveUp4EpisodeUrl, fetchAnime3rbServers, fetchAnime3rbServersByUrl,
  isDefinitiveMiss, clearDefinitiveMiss, prefetchAnime3rbServers,
  invalidateServersCache, invalidateResolveCache, invalidateNetworkCaches,
  type VideoServer, type Episode,
} from "../lib/api";
import {
  STREAM_BUFFER_POLICY,
  applyAudioIntent,
  autoSwitchDelayMs,
  bufferAheadSeconds,
  createGenerationGuard,
  mergeVideoServers,
  pickNextServer,
  recoveryDelayMs,
  serverFailureKey,
  sortVideoServers,
  hasNativeExtractor,
  type AudioIntent,
  isUp4Url,
} from "../lib/videoProviders";
import { saveProgress, getProgress } from "../lib/history";
import { subscribeSpeed, groupHosts, groupKey, serverVerdict, serverTier, tierRank, measureServerSpeed, speedSampleFor, markPlaybackSlow, progressiveNeedKbps, setExpectedDurationSec, setPlayingStream } from "../lib/linkSpeed";
import { cueAt, parseVtt, type SubtitleCue } from "../lib/subtitles";
import { recordEpisodeWatched } from "../lib/completion";
import { extractEpisodeNumber } from "../lib/episode-utils";
import { toAnimeUrl } from "../lib/favorites";
import {
  subscribeDownloads, getDownloadByEpisode,
  type DownloadStatus, type DownloadMeta,
} from "../lib/downloads";
import { DownloadPicker } from "../components/DownloadPicker";
import { AnswerText, CompanionPanel } from "../components/CompanionPanel";
import { t } from "../lib/i18n";
import { useAuth } from "../lib/auth";
import { useWatchPartySync, createRoom } from "../lib/watchParty";
import { getAutoplayNext, getAutoSkipIntro, getPrefetchNext, getShowReactions, getSkipFiller } from "../lib/settings";
import { askCompanion } from "../lib/companion";
import { dismissRecapOffer, getRecapOffer, type RecapOffer } from "../lib/recap";
import { bridgeIsShowable, getMangaBridge, type BridgeInfo } from "../lib/mangaBridge";
import { MangaBridgeCard } from "../components/MangaBridgeCard";
import { getFillerData, isSkippable, nextCanonEpisode, type EpKind } from "../lib/filler";
import {
  REACTIONS, addLocalReaction, bucketOf, fetchReactions, floatsForBucket, formatClock, glyphOf,
  heatSegments, hottestBucket, postReaction, reactionAnimeKey, totalReactions,
  type ReactionId, type ReactionMap,
} from "../lib/reactions";
import { createMoment } from "../lib/moments";
import {
  fastestKey, getServerHealth, healthBucket, healthKey, healthTier, peekServerHealth, reportServerResult, successRate,
  type HealthStat,
} from "../lib/serverHealth";
import {
  getEpisodeSkipTimes, activeSkipInterval,
  type EpisodeSkipTimes, type ActiveSkip,
} from "../lib/aniskip";
import {
  NEXT_EPISODE_COUNTDOWN_SECONDS, nextSleepPreset, sleepMinutesLeft,
} from "../lib/playerExtras";
import { seasonNum, slugToTitle } from "../lib/relations";
import { LogoLoader } from "../components/LogoLoader";

type ServerWithSource = VideoServer & { source?: string };

// Fire-and-forget mute toggle. The IPC handler in main.ts wraps
// mainWindow.webContents.setAudioMuted(), which can transiently fail
// while the window is initializing or being destroyed. We don't track
// the system mute state in React — every call site simply asserts the
// state it wants and we trust the IPC to converge.
function setMutedSafe(muted: boolean) {
  window.pantoufa.setMuted?.(muted).catch(() => {});
}

// Carries the measured bandwidth across hls.js instances so a server switch /
// next episode starts at a rendition the link can actually sustain instead of
// re-probing from the optimistic default (which over-picks on slow links and
// shows up as "keeps loading" until ABR catches up).
let lastBandwidthEstimate = 0;

// "Anime3rb 1080p" → 1080; 0 when the name carries no resolution.
function resOf(name: string): number {
  return parseInt(name.match(/(\d{3,4})p/i)?.[1] || "0", 10);
}

// Sidecar subtitle overlay prefs: size in px, bottom offset in % of the player
// box (anime4up servers are the only ones with sidecar tracks, and their text
// size/placement vary per episode). Persisted so the user tunes them once.
const SUBTITLE_PREFS_KEY = "pantoufa_subtitle_prefs";
const SUBTITLE_SIZE_DEFAULT = 24;
const SUBTITLE_BOTTOM_DEFAULT = 18;
type SubtitlePrefs = { size: number; bottom: number };

function clampSubtitle(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function readSubtitlePrefs(): SubtitlePrefs {
  try {
    const raw = localStorage.getItem(SUBTITLE_PREFS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<SubtitlePrefs>;
      return {
        size: clampSubtitle(parsed.size, 12, 60, SUBTITLE_SIZE_DEFAULT),
        bottom: clampSubtitle(parsed.bottom, 2, 60, SUBTITLE_BOTTOM_DEFAULT),
      };
    }
  } catch {}
  return { size: SUBTITLE_SIZE_DEFAULT, bottom: SUBTITLE_BOTTOM_DEFAULT };
}

// Providers we can re-extract cheaply. If extraction returns an iframe
// fallback for one of these, it was almost certainly a transient miss, so we
// re-extract once (the resolve cache no longer keeps the stale fallback) to
// land the direct stream WITHOUT the user manually re-clicking the server.
// The slow capture providers (voe/share4max/uqload) are deliberately left out
// — a second ~30s capture attempt isn't worth the wait, so we accept their
// iframe fallback and let the embed play.
const FAST_REEXTRACT_PROVIDERS = new Set([
  "mp4upload", "streamwish", "okru", "doodstream", "vk", "streamruby",
  // videa resolves via its XML API in well under a second — a re-extract
  // after a transient miss is essentially free.
  "videa",
  // vid3rb resolves from one static player-page GET — also essentially free.
  "vid3rb",
  // anime4upcdn is one static page GET plus (since the dead-edge failover) a
  // bounded stream probe — cheap enough that an empty/denied first extraction
  // deserves one automatic retry before the server is marked broken.
  "anime4upcdn",
]);

function displayName(s: VideoServer): string {
  const n = (s.name || "").trim();
  if (!n || /^(server\s*\d*|4up\s*s\d*)$/i.test(n)) {
    return s.provider.charAt(0).toUpperCase() + s.provider.slice(1);
  }
  return n;
}

function proxify(rawUrl: string, embedUrl: string): string {
  if (rawUrl.startsWith("pantoufa-video:")) return rawUrl;
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return `pantoufa-video://x/?u=${encodeURIComponent(rawUrl)}&ref=${encodeURIComponent(embedUrl)}`;
  }
  const originEnc = encodeURIComponent(`${u.protocol}//${u.host}`);
  const refEnc = encodeURIComponent(embedUrl);
  const sep = u.search ? "&" : "?";
  return `pantoufa-video://x/${originEnc}${u.pathname}${u.search}${sep}__pantoufa_ref=${refEnc}`;
}

function formatTime(s: number): string {
  if (!isFinite(s) || s < 0) return "0:00";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = Math.floor(s % 60);
  if (h > 0) return `${h}:${m.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
  return `${m}:${sec.toString().padStart(2, "0")}`;
}

const STALL_THRESHOLD_MS = 15000;
// How long a stream measured too slow (lib/linkSpeed) may sit loading or
// rebuffering before we move to a faster server.
const SLOW_LINK_GRACE_MS = 5000;
// The mobile app owns server discovery now. Keep the previous source-specific
// effects in place as an easy rollback path, but do not run them alongside the
// shared three-source pipeline (that would duplicate requests and race state).
const USE_COMPLETE_SERVER_DISCOVERY = true;

// Skip-intro heuristic. Anime openings run ~85s but don't always start at
// second 0 — a cold-open/recap often pushes the OP a few minutes in. We have
// no per-episode intro markers, so we keep the "Skip Intro" affordance eligible
// across the first several minutes (covering late openings), jump forward by a
// fixed amount when tapped, and auto-fade the pill so it isn't glued on screen.
const INTRO_SKIP_SECONDS = 85;
const INTRO_WINDOW_END_SECONDS = 360;
// How long the pill stays up after appearing / after the last mouse move.
const SKIP_PILL_VISIBLE_MS = 6000;

export function WatchPage() {
  const { episode } = useParams<{ episode: string }>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const episodeUrl = episode ? decodeURIComponent(episode) : "";
  const up4Param = params.get("up4");
  const a3rbParam = params.get("a3rb");
  const imgParam = params.get("img");
  const animeParam = params.get("anime");
  const titleParam = params.get("title") || "";
  const epParam = Number(params.get("ep"));
  const localParam = params.get("local") || "";
  const isOffline = localParam.startsWith("pantoufa-file:");
  // Shared moment: start at this second (overrides saved progress) + who shared it.
  const momentTParam = params.get("t") || "";
  const momentSec = /^\d{1,5}$/.test(momentTParam) ? parseInt(momentTParam, 10) : null;
  const momentFrom = params.get("from") || "";

  const [servers, setServers] = useState<ServerWithSource[]>([]);
  // Direct anime4up episode URL harvested off the witanime episode page by
  // the server scrape. When present we enrich anime4up servers immediately,
  // skipping the slow cross-source title-search + sibling-match chain.
  const [harvestedUp4, setHarvestedUp4] = useState<string | null>(null);
  // anime4up episode URL resolved directly from the anime title + episode
  // number via no-headless HTTP fetches. This is the robust fallback when
  // there's no ?up4= and witanime carried no anime4up link (e.g. One Piece).
  const [directUp4, setDirectUp4] = useState<string | null>(null);
  const [meta, setMeta] = useState<{ episodeTitle: string; animeTitle: string }>({ episodeTitle: "", animeTitle: "" });
  const [activeIdx, setActiveIdx] = useState<number | null>(null);
  const [resolved, setResolved] = useState<{ url: string; type: "hls" | "mp4" | "dailymotion" | "iframe"; embed: string; subtitles?: { url: string; label?: string; lang?: string }[] } | null>(null);
  const [status, setStatus] = useState<"idle" | "resolving" | "playing" | "failed">("idle");
  const [loadingServers, setLoadingServers] = useState(true);
  const [serverError, setServerError] = useState(false);
  const [retryServersNonce, setRetryServersNonce] = useState(0);
  const [brokenIds, setBrokenIds] = useState<Set<string>>(new Set());
  const [retryNonce, setRetryNonce] = useState(0);
  const [userActivated, setUserActivated] = useState(false);

  // Iframe-direct playback. We render the provider's embed page and
  // let the user click play inside it — the iframe is the source of
  // truth for the picture. Audio is muted via the system mute IPC for
  // a brief window so ad noise during embed initialization doesn't
  // hit the speaker; once `iframe.onLoad` fires we unmute.
  //
  // `fallbackReload` is bumped by `triggerReextract` so a same-URL
  // re-mount (Dailymotion HLS-extract → iframe budget exhaustion)
  // forces a fresh iframe — React would otherwise reuse the element.
  const [fallbackReload, setFallbackReload] = useState(0);
  const [iframeLoaded, setIframeLoaded] = useState(false);
  // How many HLS/MP4 re-extract cycles we've attempted on the current
  // server before giving up and falling back to the iframe.
  const reextractCount = useRef(0);
  const MAX_REEXTRACTS_BEFORE_FALLBACK = 2;
  // Mid-watch failures get a bigger budget: the player is already showing
  // video, and a fresh signed token usually fixes an expired one — swapping to
  // the embed (a full player reload) or stopping playback is far worse than a
  // couple more re-extracts.
  const MAX_REEXTRACTS_MIDWATCH = 3;
  const iframeFailedRef = useRef(false);
  // True once the active embed iframe has fired `onLoad`. After a successful
  // load, any `did-fail-load` reported by the main process is an internal
  // redirect / sub-navigation inside the embed (ok.ru, videa, mp4upload all
  // re-navigate after their landing page), NOT the embed dying — so we must
  // NOT advance to the next server. Reset to false whenever a new embed URL
  // is mounted. This is the renderer-side counterpart to the main process
  // ignoring ERR_ABORTED, and it hot-reloads (the main change needs a restart).
  const iframeLoadedRef = useRef(false);
  // Pending "advance to next server" scheduled by a main-process
  // did-fail-load report. We don't advance instantly: some embeds
  // (mp4upload, ok.ru) fail their first navigation with a real error code
  // and then load successfully a moment later. We give the iframe a short
  // grace window — if its onLoad fires meanwhile, the advance is cancelled.
  const pendingAdvanceTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // anime4up enrichment retry machinery. The anime4up scrape is flaky and
  // frequently comes back empty on the first try (ad gates / JS redirects, or
  // a burst of requests during initial page load getting rate-limited), which
  // is why anime4up servers used to only appear after a manual refresh. We keep
  // retrying on a steady backoff until anime4up servers actually land
  // (up4ServerCount > 0) or a generous wall-clock deadline passes — a small
  // fixed attempt cap gave up while the site was briefly congested, then the
  // manual refresh (fresh budget) "magically" worked. The deadline only starts
  // counting once we actually have an anime4up URL to try, so slow cross-source
  // resolution never eats into the retry window.
  const ENRICH_RETRY_DEADLINE_MS = 3 * 60 * 1000;
  const enrichAttemptsRef = useRef(0);
  const enrichStartedAtRef = useRef(0);
  const enrichInFlightRef = useRef(false);
  const enrichRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [enrichNonce, setEnrichNonce] = useState(0);
  // True once the retry deadline passes without landing any anime4up server —
  // used to stop showing the "searching for more servers" indicator.
  const [enrichExhausted, setEnrichExhausted] = useState(false);
  // Latest server embed URLs, read at cleanup time to flush their
  // resolve-cache entries when the user leaves the episode.
  const serverUrlsRef = useRef<string[]>([]);
  // Distinguish "effect re-fired (deps changed)" from "user left this episode"
  // inside settled async handlers: a cancelled run whose episode is still the
  // current one produced a result we WANT — discarding it (and scheduling no
  // retry) was a remaining "anime4up servers never show until reload" hole.
  const episodeUrlRef = useRef(episodeUrl);
  useEffect(() => { episodeUrlRef.current = episodeUrl; }, [episodeUrl]);
  const unmountedRef = useRef(false);
  useEffect(() => () => { unmountedRef.current = true; }, []);

  // Sibling episode navigation
  const [siblings, setSiblings] = useState<Episode[]>([]);
  const [up4Siblings, setUp4Siblings] = useState<Episode[]>([]);
  const [animeTitleFromDetail, setAnimeTitleFromDetail] = useState<string>("");
  const [posterFromDetail, setPosterFromDetail] = useState<string>("");

  // Custom player state
  const videoRef = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const playerRef = useRef<HTMLDivElement>(null);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  // The user's audio intent, independent of the media element (see
  // applyAudioIntent). React's volume/muted state only mirrors the element, so
  // it cannot heal a drifted mute or carry a deliberate mute across a
  // re-extract; this ref can.
  const userAudioIntentRef = useRef<AudioIntent>({ muted: false, volume: 1 });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [showRateMenu, setShowRateMenu] = useState(false);
  const [subtitlePrefs, setSubtitlePrefs] = useState<SubtitlePrefs>(readSubtitlePrefs);
  const [showSubtitleMenu, setShowSubtitleMenu] = useState(false);
  const updateSubtitlePrefs = useCallback((patch: Partial<SubtitlePrefs>) => {
    setSubtitlePrefs((prev) => {
      const next: SubtitlePrefs = {
        size: clampSubtitle(patch.size ?? prev.size, 12, 60, SUBTITLE_SIZE_DEFAULT),
        bottom: clampSubtitle(patch.bottom ?? prev.bottom, 2, 60, SUBTITLE_BOTTOM_DEFAULT),
      };
      try { localStorage.setItem(SUBTITLE_PREFS_KEY, JSON.stringify(next)); } catch {}
      return next;
    });
  }, []);
  const [showVolumeBar, setShowVolumeBar] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const hideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // True while something needs the chrome to stay up (paused, a menu or the
  // reaction tray open) — the auto-hide timer and mouse-leave respect it.
  const holdControlsRef = useRef(false);
  // Mid-stream buffering (video `waiting` → `playing`/`canplay`) — drives the
  // centred logo loader over the picture.
  const [isBuffering, setIsBuffering] = useState(false);
  const [videoHeight, setVideoHeight] = useState(0);
  // Double-click side seek feedback (stacks while the user keeps clicking).
  const [seekFlash, setSeekFlash] = useState<{ side: -1 | 1; secs: number; key: number } | null>(null);
  const seekFlashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const clickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Press-and-hold anywhere on the picture → temporary 2× speed.
  const [holdBoost, setHoldBoost] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const holdFiredRef = useRef(false);
  const holdPrevRateRef = useRef(1);
  const [showRemaining, setShowRemaining] = useState(false);
  const [seekHover, setSeekHover] = useState<{ x: number; t: number } | null>(null);
  const [skipIntroVisible, setSkipIntroVisible] = useState(false);
  const skipHideTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reextractUsedRef = useRef(false);
  const transportFallbackRef = useRef<(() => boolean) | null>(null);
  // True once the CURRENT stream actually played a frame. Distinguishes a
  // never-started server (iframe fallback is acceptable) from a mid-watch
  // failure (keep the custom player and re-extract in place instead).
  const hasPlayedRef = useRef(false);
  // Late-bound handlers used by earlier effects/callbacks (defined further down).
  const finishAttemptRef = useRef<(ok: boolean) => void>(() => {});
  const goNextRef = useRef<(auto: boolean) => void>(() => {});
  // True while the user has deliberately paused. The stall-recovery handler
  // uses it to avoid force-resuming a pause the user actually wanted (a pause
  // aborts the media fetch, which fires `stalled`).
  const userPausedRef = useRef(false);

  // ── PLAYER EXTRAS (AniSkip · autoplay-next · sleep timer · PiP · companion) ──
  // AniSkip OP/ED intervals for this episode. `activeSkip` drives the manual
  // skip pill; with auto-skip on we seek instantly and never set it. The 85s
  // heuristic further down stays as the fallback when AniSkip has no data.
  const [skipTimes, setSkipTimes] = useState<EpisodeSkipTimes | null>(null);
  const [activeSkip, setActiveSkip] = useState<ActiveSkip | null>(null);
  const autoSkipIntroRef = useRef(false);
  const skippedIntervalsRef = useRef<Set<string>>(new Set());
  // Next-episode autoplay countdown (gated by the Settings preference).
  const [nextCountdown, setNextCountdown] = useState<number | null>(null);
  const autoplayNextRef = useRef(true);
  const autoAdvancedRef = useRef(false);
  const prefetchNextRef = useRef(true);
  const a3rbPrefetchGuardRef = useRef<string | null>(null);
  const nextEpisodeRef = useRef<Episode | null>(null);
  // Sleep timer: chosen preset in minutes (null = off), wall-clock deadline,
  // and a 30s-refreshed "minutes left" label.
  const [sleepPreset, setSleepPreset] = useState<number | null>(null);
  const [sleepEndsAt, setSleepEndsAt] = useState<number | null>(null);
  const [sleepMinutes, setSleepMinutes] = useState(0);
  // Small HUD pill for skip / sleep-timer feedback (mobile's showToast).
  const [hudToast, setHudToast] = useState<string | null>(null);
  const [isPip, setIsPip] = useState(false);
  const [companionOpen, setCompanionOpen] = useState(false);
  // Sidecar subtitle on/off (mobile's cycle ends at "off"); the size/position
  // prefs above are unaffected.
  const [subtitlesOn, setSubtitlesOn] = useState(true);

  // Load the player preferences once.
  useEffect(() => {
    getAutoplayNext().then((v) => { autoplayNextRef.current = v; }).catch(() => {});
    getAutoSkipIntro().then((v) => { autoSkipIntroRef.current = v; }).catch(() => {});
    getPrefetchNext().then((v) => { prefetchNextRef.current = v; }).catch(() => {});
  }, []);

  useEffect(() => {
    if (hudToast == null) return;
    const timer = window.setTimeout(() => setHudToast(null), 2200);
    return () => window.clearTimeout(timer);
  }, [hudToast]);

  // ── WATCH PARTY ──
  // Sync this player with a room. Host broadcasts its <video> state on a
  // heartbeat; client follows it (see lib/watchParty). Inert when not in a room.
  const { user } = useAuth();
  const [partyPanelOpen, setPartyPanelOpen] = useState(false);
  const [partyReadyUrl, setPartyReadyUrl] = useState("");
  const autoStart = params.get("auto") === "1";
  // Query params re-broadcast so a client can reopen the SAME episode.
  const partyNavParams = useMemo<Record<string, string>>(() => {
    const p: Record<string, string> = {};
    if (up4Param) p.up4 = up4Param;
    if (a3rbParam) p.a3rb = a3rbParam;
    if (imgParam) p.img = imgParam;
    if (animeParam) p.anime = animeParam;
    if (titleParam) p.title = titleParam;
    if (Number.isFinite(epParam) && epParam > 0) p.ep = String(epParam);
    return p;
  }, [up4Param, a3rbParam, imgParam, animeParam, titleParam, epParam]);
  const party = useWatchPartySync({
    videoRef,
    episode: episodeUrl,
    navParams: partyNavParams,
    selfReady: !!resolved && partyReadyUrl === resolved.url,
    onPaused: (paused) => { userPausedRef.current = paused; },
  });
  const isPartyClient = party.role === "client";
  // Read through a ref so the control handlers can see the live role.
  const partyClientRef = useRef(false);
  useEffect(() => { partyClientRef.current = isPartyClient; }, [isPartyClient]);
  const partyHoldPlaybackRef = useRef(party.holdPlayback);
  useEffect(() => { partyHoldPlaybackRef.current = party.holdPlayback; }, [party.holdPlayback]);
  useEffect(() => {
    if (party.role === "host" && party.holdPlayback) setPartyPanelOpen(true);
  }, [party.role, party.holdPlayback]);
  const startParty = useCallback(() => {
    if (!user) return;
    createRoom(user).catch(() => {});
    setPartyPanelOpen(true);
  }, [user]);

  // Crowdsourced per-host reliability/speed (last 24h, all devices, shared
  // with the mobile app).
  const [serverHealth, setServerHealth] = useState<Map<string, HealthStat>>(() => peekServerHealth());
  useEffect(() => {
    let alive = true;
    void getServerHealth().then((m) => { if (alive) setServerHealth(m); });
    return () => { alive = false; };
  }, []);
  // Health order is frozen once playback was started on this episode: a late
  // health refresh must never shift indexes under the active server.
  const healthForSortRef = useRef<Map<string, HealthStat>>(serverHealth);
  // Fold fresh crowd data into the ordering only until the user starts playback.
  if (!userActivated) healthForSortRef.current = serverHealth;
  // Measured link speed per stream (lib/linkSpeed). Bumped on every new
  // reading so the order below re-ranks crawling hosts last.
  // The server the user chose by hand (not the auto-pick / auto-switch) —
  // exempt from speed-based switching.
  const manualPickUrlRef = useRef<string | null>(null);
  const [speedTick, setSpeedTick] = useState(0);
  useEffect(() => subscribeSpeed(() => setSpeedTick((n) => n + 1)), []);
  const sortedServers = useMemo(() => {
    const ordered = (() => {
      // Hide unrecognized witanime embeds (mega.nz etc.), but always keep
      // anime4up-sourced servers — their data-watch URLs often don't match
      // a known provider regex yet still play fine in an iframe.
      const visible = servers
        .filter((s) => s.provider !== "generic" || s.source === "anime4up" || s.source === "offline" || /witanime\.site\/watch\/stream-gate\//i.test(s.iframeUrl));
      // Once two natively playable servers exist, iframe-only ones (generic
      // hosts, vikingfile, gates) are noise the auto-switch walk wastes time
      // on — hide them (mobile parity). With fewer, keep everything.
      const native = visible.filter((s) => hasNativeExtractor(s.provider));
      const base = sortVideoServers(native.length >= 2 ? native : visible);
      const stats = healthForSortRef.current;
      if (stats.size === 0) return base;
      const statOf = (s: ServerWithSource) => stats.get(healthKey(s.source, s.provider));
      // Crowd says a host is failing today → bottom; otherwise coarse health
      // buckets, then the provider/quality order above (stable).
      return base
        .map((s, i) => ({ s, i }))
        .sort((a, b) => {
          const ua = healthTier(statOf(a.s)) === "unstable" ? 1 : 0;
          const ub = healthTier(statOf(b.s)) === "unstable" ? 1 : 0;
          if (ua !== ub) return ua - ub;
          const ha = healthBucket(statOf(a.s));
          const hb = healthBucket(statOf(b.s));
          if (ha !== hb) return hb - ha;
          return a.i - b.i;
        })
        .map(({ s }) => s);
    })();
    // Measured link speed outranks the static provider order, graded by
    // headroom: ≥3× the bitrate, ≥2×, ≥1.3×, then unmeasured, then servers
    // measured (or proven by playback) unable to sustain their bitrate. A
    // pass/fail verdict let a 52KB/s anime3rb file outrank a 1.9MB/s anime4up
    // stream on the static order alone. Stable within each tier.
    const hosts = groupHosts(ordered);
    const tier = (srv: ServerWithSource) => tierRank(serverTier(srv, hosts.get(groupKey(srv))));
    return ordered.map((srv, i) => ({ srv, i, t: tier(srv) }))
      .sort((a, b) => a.t - b.t || a.i - b.i)
      .map(({ srv }) => srv);
  }, [servers, serverHealth, speedTick]);

  const serverDiscoveryGuardRef = useRef(createGenerationGuard());
  const activeServerUrlRef = useRef<string | null>(null);
  // Latest-value views of the discovery state for callbacks whose identity
  // must stay stable while playback runs. `sortedServers` gets a fresh array
  // on every discovery emission (late sources stream in during playback), so
  // callbacks that close over it directly changed identity constantly —
  // re-running the resolve/wiring effects and visibly reloading the video
  // mid-watch for no user-visible reason.
  const sortedServersRef = useRef(sortedServers);
  useEffect(() => { sortedServersRef.current = sortedServers; }, [sortedServers]);
  const activeIdxRef = useRef(activeIdx);
  useEffect(() => { activeIdxRef.current = activeIdx; }, [activeIdx]);
  const brokenIdsRef = useRef(brokenIds);
  useEffect(() => { brokenIdsRef.current = brokenIds; }, [brokenIds]);

  // Auto-switch walk bookkeeping. The walk used to retry the first non-broken
  // server every 1.2s forever — against rate-limited sources (429) that loop
  // was itself the bug: it hammered every ~800ms-1.2s and never backed off.
  // `autoSwitchCountRef` grows the per-switch delay (1.2s → capped 10s);
  // `recoveryRoundRef` grows the pause before retrying the whole list once
  // every server has failed (45s → capped 5min). Both reset the moment
  // playback succeeds, and the recovery timer is deliberately NOT owned by the
  // auto-advance effect's cleanup — late discovery emissions re-run that
  // effect constantly and must not keep pushing the recovery out.
  const autoSwitchCountRef = useRef(0);
  const recoveryRoundRef = useRef(0);
  const recoveryTimerRef = useRef<number | null>(null);

  // Mobile-parity discovery: WitAnime, Anime4up, and Anime3rb start together,
  // candidates appear as each source answers, and direct streams are warmed in
  // provider/quality order. One source failing never hides the others.
  useEffect(() => {
    if (!episodeUrl) return;
    const generation = serverDiscoveryGuardRef.current.next();
    const isCurrent = () => serverDiscoveryGuardRef.current.isCurrent(generation);
    let deliveredAny = false;
    // Clear servers when episode changes so the loading state shows
    // properly. This prevents showing servers for the wrong episode
    // during prev/next navigation.
    setServers([]);
    activeServerUrlRef.current = null;
    setActiveIdx(null);
    setBrokenIds(new Set());
    autoSwitchCountRef.current = 0;
    recoveryRoundRef.current = 0;
    if (recoveryTimerRef.current) { clearTimeout(recoveryTimerRef.current); recoveryTimerRef.current = null; }
    if (autoAdvanceTimer.current !== null) { clearTimeout(autoAdvanceTimer.current); autoAdvanceTimer.current = null; }
    autoAdvanceTargetRef.current = null;
    setResolved(null);
    setStatus("idle");
    hasPlayedRef.current = false;
    userPausedRef.current = false;
    stepDownSeekRef.current = 0;
    setUserActivated(false);
    setHarvestedUp4(null);
    setDirectUp4(null);
    // Clear the titles too: on watch→watch navigation the component stays
    // mounted, so a stale meta.animeTitle from the PREVIOUS anime would pair
    // with the new URL's episode number and make the title-based resolvers
    // (anime3rb, direct anime4up) fetch the WRONG anime's episode — which
    // then merges a wrong-anime server into this episode's list.
    setMeta({ episodeTitle: "", animeTitle: "" });
    setLoadingServers(true);
    setServerError(false);
    if (isOffline) {
      const offline: ServerWithSource = {
        id: "offline",
        name: t.watchOffline,
        iframeUrl: localParam,
        videoUrl: localParam,
        provider: "local",
        source: "offline",
      };
      setServers([offline]);
      activeServerUrlRef.current = localParam;
      setActiveIdx(0);
      setUserActivated(true);
      setMeta({
        animeTitle: titleParam,
        episodeTitle: Number.isFinite(epParam) && epParam > 0 ? `${t.episode} ${epParam}` : t.downloadOffline,
      });
      if (imgParam) setPosterFromDetail(imgParam);
      setStatus("resolving");
      setLoadingServers(false);
      // The resolve effect is activation-keyed; a "Refresh servers" click
      // re-runs this branch and resets resolved/status, so bump the counter to
      // re-wire the local file — otherwise the refresh leaves a dead spinner.
      setRetryNonce((n) => n + 1);
      return () => { serverDiscoveryGuardRef.current.next(); };
    }
    console.info(`[player] discovering all sources for episode: ${episodeUrl}`);

    const applyPayload = (payload: Awaited<ReturnType<typeof fetchCompleteVideoServers>>) => {
      if (!isCurrent() || payload.data.servers.length === 0) return;
      deliveredAny = true;
      // Put the newer group first so a warmed candidate upgrades the existing
      // row with videoUrl instead of being discarded by URL deduplication.
      setServers((prev) => mergeVideoServers([payload.data.servers, prev]));
      if (payload.data.up4EpisodeUrl) setHarvestedUp4(payload.data.up4EpisodeUrl);
      setMeta((prev) => ({
        episodeTitle: payload.data.episodeTitle || prev.episodeTitle,
        animeTitle: payload.data.animeTitle || prev.animeTitle,
      }));
      setServerError(false);
      setLoadingServers(false);
    };

    fetchCompleteVideoServers({
      episodeUrl,
      url4up: up4Param,
      url3rb: a3rbParam,
      animeHref: animeParam,
      animeTitle: titleParam,
      episodeNumber: Number.isFinite(epParam) && epParam > 0 ? epParam : null,
      force: retryServersNonce > 0,
      onCandidates: applyPayload,
      onPartial: applyPayload,
    })
      .then((payload) => {
        if (!isCurrent()) return;
        applyPayload(payload);
        if (!deliveredAny && payload.data.servers.length === 0) setServerError(true);
        setLoadingServers(false);
      })
      .catch((err) => {
        if (!isCurrent()) return;
        console.error("[player] complete server discovery failed", err);
        if (!deliveredAny) setServerError(true);
        setLoadingServers(false);
      });
    return () => { serverDiscoveryGuardRef.current.next(); };
  }, [episodeUrl, up4Param, a3rbParam, animeParam, titleParam, epParam, retryServersNonce, isOffline, localParam, imgParam]);

  // Fetch parent anime to populate prev/next + back-to-anime button.
  // Falls back to slug-deriving the anime URL from the episode URL when
  // the watch link didn't carry an explicit ?anime= (e.g. recently
  // updated tap, continue-watching history).
  const resolvedAnimeHref = useMemo(() => {
    if (animeParam) return animeParam;
    if (!episodeUrl) return null;
    return toAnimeUrl(episodeUrl);
  }, [animeParam, episodeUrl]);

  useEffect(() => {
    if (!resolvedAnimeHref || isOffline) return;
    let cancelled = false;
    // This effect only re-fires when the PARENT ANIME changes, so clear the
    // previous anime's data immediately: stale siblings would let prev/next
    // (and the up4-sibling number match, and the title-based resolvers) act
    // on the wrong anime until the new fetch lands.
    setSiblings([]);
    setUp4Siblings([]);
    setAnimeTitleFromDetail("");
    let current: Awaited<ReturnType<typeof fetchEpisodes>>["data"] | undefined;
    let up4: Episode[] = [], a3rb: Episode[] = [];
    let up4Href: string | undefined;
    const update = () => {
      if (cancelled || !current) return;
      const verified = trustedSources(current.episodes, up4, a3rb, current.title, up4Href);
      setSiblings(mergeEpisodes(current, [...verified.up4, ...verified.a3rb]).episodes);
    };
    fetchEpisodes(resolvedAnimeHref, fresh => { current = fresh.data; update(); })
      .then((r) => {
        if (cancelled) return;
        current ??= r.data;
        update();
        if (!/anime3rb\.com/i.test(resolvedAnimeHref)) {
          void fetchAnime3rbEpisodes(r.data.title).then(rows => { a3rb = rows; update(); }).catch(() => {});
        }
        setUp4Siblings(r.data.episodes4up || []);
        if (r.data.title) setAnimeTitleFromDetail(r.data.title);
        if (r.data.poster) setPosterFromDetail(r.data.poster);
        // fetchEpisodes never resolves the anime4up cross-source list
        // (episodes4up is always []). Resolve it here so anime4up servers
        // can be enriched even when the watch link didn't carry ?up4=.
        if (!isUp4Url(resolvedAnimeHref)) {
          fetchEpisodesUp4(resolvedAnimeHref, r.data.title || null, r.data.up4Hint)
            .then(result => {
              if (cancelled || !result.episodes4up.length) return;
              up4 = result.episodes4up;
              up4Href = result.merged?.anime4up;
              setUp4Siblings(up4);
              update();
            })
            .catch(() => {});
        }
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [resolvedAnimeHref, isOffline]);

  // Episode number of the currently playing episode (used to match the
  // anime4up sibling when no explicit ?up4= was supplied).
  const currentEpNumber = useMemo(() => {
    if (Number.isFinite(epParam) && epParam > 0) return epParam;
    let decoded = episodeUrl;
    try { decoded = decodeURIComponent(episodeUrl); } catch {}
    // anime4up …الحلقة-N, witanime /watch/<slug>/<n>, anime3rb /episode/<slug>/<n>.
    const m = decoded.match(/الحلقة[\s\-_]*(\d+)/) || decoded.match(/\/(?:watch|episode)\/(?!movie\/)[^/]+\/(\d+)(?:[/?#]|$)/i);
    if (m) return parseInt(m[1], 10);
    const byHref = siblings.find((e) => {
      try { return decodeURIComponent(e.href || "").replace(/\/+$/, "") === decodeURIComponent(episodeUrl).replace(/\/+$/, ""); }
      catch { return false; }
    });
    return byHref?.number ?? null;
  }, [episodeUrl, siblings, epParam]);

  // Effective anime4up episode URL: the explicit ?up4= if present, else
  // the cross-source sibling matched by episode number.
  const effectiveUp4 = useMemo(() => {
    if (up4Param) return up4Param;
    // Direct link harvested off the witanime page — available as soon as the
    // servers load, so anime4up enrichment doesn't wait on the cross-source
    // sibling lookup.
    if (harvestedUp4) return harvestedUp4;
    if (currentEpNumber == null) return null;
    const sibling = up4Siblings.find((u) => u.number === currentEpNumber)?.href;
    if (sibling) return sibling;
    // Last resort: the URL resolved directly from the anime title + ep number.
    return directUp4;
  }, [up4Param, harvestedUp4, currentEpNumber, up4Siblings, directUp4]);

  // Anime title derived from the witanime episode URL slug
  // (…/episode/<anime-slug>-الحلقة-N/). Available synchronously on mount, so
  // the direct anime4up resolution below can start IMMEDIATELY instead of
  // waiting many seconds for the witanime scrape to report the real title.
  const slugTitle = useMemo(() => {
    if (!episodeUrl) return "";
    try {
      const d = decodeURIComponent(episodeUrl);
      // new URL().pathname RE-percent-encodes non-ASCII, so the Arabic الحلقة
      // marker comes back as %D8%A7… and the split below silently fails —
      // leaving "%D8%A7%D9%84… 11" junk in the title. That junk made every
      // attempt-1 cross-source lookup (anime4up AND anime3rb) search for a
      // garbage title: wasted round-trips at best, a wrong-anime match at
      // worst. Decode the slug again before cutting.
      const slug = decodeURIComponent(new URL(d).pathname.replace(/\/+$/, "").split("/").pop() || "");
      const cut = slug.split(/-?\s*الحلقة/)[0] || "";
      return cut.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    } catch { return ""; }
  }, [episodeUrl]);

  // Retry machinery for the direct anime4up resolution below. The cross-source
  // search + episode-list fetch is heavier than enrichment, so we retry on a
  // longer backoff and a shorter deadline — enough to ride out a flaky first
  // attempt (which used to leave anime4up servers permanently absent) without
  // hammering the site. Bumping the nonce re-runs the resolution effect.
  const DIRECT_UP4_DEADLINE_MS = 90 * 1000;
  const directUp4AttemptsRef = useRef(0);
  const directUp4StartedAtRef = useRef(0);
  const directUp4RetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [directUp4Nonce, setDirectUp4Nonce] = useState(0);
  useEffect(() => {
    directUp4AttemptsRef.current = 0;
    directUp4StartedAtRef.current = 0;
    if (directUp4RetryTimer.current) { clearTimeout(directUp4RetryTimer.current); directUp4RetryTimer.current = null; }
  }, [episodeUrl]);
  useEffect(() => () => { if (directUp4RetryTimer.current) clearTimeout(directUp4RetryTimer.current); }, []);

  // Direct anime4up resolution — runs independently of the sibling chain
  // (fetchEpisodes/fetchEpisodesUp4), which can silently fail when the
  // anime URL is derived/guessed (e.g. One Piece, no embedded anime4up link).
  // Only kicks in when no other source has produced an anime4up URL yet.
  useEffect(() => {
    if (USE_COMPLETE_SERVER_DISCOVERY) return;
    if (up4Param || harvestedUp4) return;          // already have a better source
    if (directUp4) return;                          // already resolved (e.g. via slug title)
    if (isUp4Url(episodeUrl)) return;       // primary is already anime4up
    if (currentEpNumber == null) return;            // can't match without ep number
    if (up4Siblings.some((u) => u.number === currentEpNumber)) return; // sibling will cover it
    // Slug-derived title lets this fire on mount (no waiting on the scrape);
    // when the real title differs and the slug search found nothing, the
    // effect re-runs with the better title once the scrape reports it.
    const title = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle;
    if (!title) return;                             // wait until we know the title
    let cancelled = false;
    const epAtStart = episodeUrl;
    if (!directUp4StartedAtRef.current) directUp4StartedAtRef.current = Date.now();
    directUp4AttemptsRef.current += 1;
    const attempt = directUp4AttemptsRef.current;
    console.info(`[player] resolving anime4up directly for "${title}" ep ${currentEpNumber} (attempt ${attempt})`);
    // A flaky empty result is no longer cached (see api.ts), so re-running the
    // lookup genuinely re-queries anime4up. Keep retrying on a backoff until it
    // resolves or the deadline passes.
    const scheduleRetry = () => {
      if (cancelled) return;
      // A definitive "this episode isn't on anime4up" verdict won't change on a
      // retry — stop instead of hammering to the deadline.
      if (isDefinitiveMiss("anime4up", title, currentEpNumber)) {
        console.info(`[player] anime4up has no ep ${currentEpNumber} for "${title}" — stopping retries`);
        return;
      }
      if (Date.now() - directUp4StartedAtRef.current > DIRECT_UP4_DEADLINE_MS) {
        console.warn(`[player] direct anime4up resolution gave up after ${attempt} attempts`);
        return;
      }
      const delay = Math.min(5000 * attempt, 15000);
      directUp4RetryTimer.current = setTimeout(() => setDirectUp4Nonce((n) => n + 1), delay);
    };
    resolveUp4EpisodeUrl(title, currentEpNumber)
      .then((url) => {
        if (!url) { if (!cancelled) scheduleRetry(); return; }
        // Accept a found URL even if this run was cancelled by a dep change
        // (e.g. the scrape reporting a better title mid-flight) — as long as
        // the user is still on this episode the result is exactly what the
        // replacement run is about to re-fetch. Discarding it wasted the
        // round-trip and delayed anime4up servers for no reason.
        if (unmountedRef.current || episodeUrlRef.current !== epAtStart) return;
        console.info(`[player] direct anime4up episode resolved: ${url}`);
        setDirectUp4(url);
      })
      .catch((e) => { if (cancelled) return; console.warn(`[player] direct anime4up resolution failed:`, e); scheduleRetry(); });
    return () => { cancelled = true; };
  }, [up4Param, harvestedUp4, directUp4, episodeUrl, currentEpNumber, up4Siblings, titleParam, meta.animeTitle, animeTitleFromDetail, slugTitle, directUp4Nonce]);

  // Reset the enrichment retry state whenever the episode changes (or a
  // manual/auto refresh is requested via retryServersNonce).
  useEffect(() => {
    enrichAttemptsRef.current = 0;
    enrichStartedAtRef.current = 0;
    enrichInFlightRef.current = false;
    setEnrichExhausted(false);
    if (enrichRetryTimer.current) { clearTimeout(enrichRetryTimer.current); enrichRetryTimer.current = null; }
  }, [episodeUrl, retryServersNonce]);

  // How many anime4up servers we've successfully attached so far. Once this
  // is > 0 the enrichment effect considers itself done and stops retrying.
  const up4ServerCount = useMemo(
    () => servers.filter((s) => s.source === "anime4up").length,
    [servers],
  );

  // Keep the latest server URLs available to the unmount cleanup.
  useEffect(() => { serverUrlsRef.current = servers.map((s) => s.iframeUrl); }, [servers]);

  // When the user leaves an episode (navigates back/away or to another
  // episode), drop its cached server list and per-embed resolve entries so
  // returning re-scrapes fresh instead of replaying a stale, saved state.
  useEffect(() => {
    if (!episodeUrl) return;
    return () => {
      invalidateServersCache(episodeUrl);
      for (const u of serverUrlsRef.current) invalidateResolveCache(u);
    };
  }, [episodeUrl]);

  // Clear any pending enrichment-retry timer on unmount.
  useEffect(() => () => {
    if (enrichRetryTimer.current) { clearTimeout(enrichRetryTimer.current); enrichRetryTimer.current = null; }
    if (recoveryTimerRef.current) { clearTimeout(recoveryTimerRef.current); recoveryTimerRef.current = null; }
    if (autoAdvanceTimer.current !== null) { clearTimeout(autoAdvanceTimer.current); autoAdvanceTimer.current = null; }
    autoAdvanceTargetRef.current = null;
  }, []);

  // Manual "refresh servers" — re-scrape the primary list AND restart the
  // anime4up enrichment retry loop from scratch. Busts the servers cache so
  // the re-scrape is genuinely fresh rather than replaying the cached list.
  const refreshServers = useCallback(() => {
    invalidateServersCache(episodeUrl);
    // Wipe any "definitively absent" verdict so a manual refresh genuinely
    // re-queries anime4up/anime3rb instead of short-circuiting on the miss.
    const rt = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle;
    if (rt) clearDefinitiveMiss(rt);
    enrichAttemptsRef.current = 0;
    enrichStartedAtRef.current = 0;
    enrichInFlightRef.current = false;
    if (enrichRetryTimer.current) { clearTimeout(enrichRetryTimer.current); enrichRetryTimer.current = null; }
    // Also drop the directly-resolved anime4up URL and restart its resolution
    // loop, so a refresh can recover the "anime4up never showed" case (a flaky
    // first resolution) instead of only re-running enrichment against a URL we
    // never found. The resolution caches no longer pin failures (see api.ts),
    // so this genuinely re-tries the cross-source lookup.
    setDirectUp4(null);
    directUp4AttemptsRef.current = 0;
    directUp4StartedAtRef.current = 0;
    if (directUp4RetryTimer.current) { clearTimeout(directUp4RetryTimer.current); directUp4RetryTimer.current = null; }
    setRetryServersNonce((n) => n + 1);
  }, [episodeUrl, titleParam, meta.animeTitle, animeTitleFromDetail, slugTitle]);

  // Connection switched (Wi-Fi ↔ hotspot, wake from sleep): the main process
  // has already flushed Chromium's resolver/socket state and re-checked DoH.
  // Drop this session's negative/empty network caches, then re-run discovery
  // when nothing is playing, so a server that failed during the swap comes
  // back without an app restart. Mid-playback we only clear the broken marks
  // — re-running discovery would tear down the stream; if it died from the
  // swap, the player's own error path re-extracts against the reset network.
  useEffect(() => {
    const off = window.pantoufa.onNetworkChanged?.(() => {
      console.info("[player] network changed — invalidating caches");
      invalidateNetworkCaches();
      if (status === "playing") {
        // Reconnected network: every "failed" verdict was collected against
        // the dead link, so forget them (and any waiting recovery pause).
        setBrokenIds(new Set());
        autoSwitchCountRef.current = 0;
        recoveryRoundRef.current = 0;
        if (recoveryTimerRef.current) { clearTimeout(recoveryTimerRef.current); recoveryTimerRef.current = null; }
      }
      else refreshServers();
    });
    return off;
  }, [refreshServers, status]);

  // Merge anime4up servers once an anime4up URL is known (explicit ?up4=
  // or resolved cross-source). Runs CONCURRENTLY with the primary witanime
  // scrape — when the anime4up URL is already known up front (?up4= or
  // harvested) the two fetches race instead of serializing, so anime4up
  // servers appear without waiting on the slower witanime render. The
  // append-only merge (here and in the primary load) means neither run can
  // clobber the other's servers. Runs only once per episode/URL.
  useEffect(() => {
    if (USE_COMPLETE_SERVER_DISCOVERY) return;
    if (!effectiveUp4) return;
    if (isUp4Url(episodeUrl)) return;
    if (up4ServerCount > 0) return;             // already enriched successfully
    if (enrichInFlightRef.current) return;      // a run is already going
    if (enrichStartedAtRef.current && Date.now() - enrichStartedAtRef.current > ENRICH_RETRY_DEADLINE_MS) {
      setEnrichExhausted(true);
      return;
    }

    const epAtStart = episodeUrl;
    // True only when the user actually left this episode — the one case where
    // this run's outcome is genuinely unwanted. An effect-cleanup `cancelled`
    // flag can't tell: it also flips when the effect merely re-fires
    // (effectiveUp4 settles on a different URL mid-flight), and the re-fired
    // run bails on the in-flight latch above, so if we dropped the result AND
    // scheduled nothing here the retry chain would be dead until a manual
    // refresh — anime4up servers "never show" until the user reloads.
    const leftEpisode = () => unmountedRef.current || episodeUrlRef.current !== epAtStart;
    enrichInFlightRef.current = true;
    enrichAttemptsRef.current += 1;
    if (!enrichStartedAtRef.current) enrichStartedAtRef.current = Date.now();
    const attempt = enrichAttemptsRef.current;
    console.info(`[player] enriching with anime4up servers (attempt ${attempt}) from: ${effectiveUp4}`);

    // Schedule a backoff retry. Backoff grows with the attempt count but is
    // capped, so a persistently-empty anime4up keeps getting polled steadily
    // (without hammering it) until it responds or the wall-clock deadline
    // passes. Bumping enrichNonce re-runs this effect.
    const scheduleRetry = () => {
      if (leftEpisode()) return;
      if (Date.now() - enrichStartedAtRef.current > ENRICH_RETRY_DEADLINE_MS) {
        console.warn(`[player] anime4up enrichment gave up after ${attempt} attempts (deadline reached)`);
        setEnrichExhausted(true);
        return;
      }
      const delay = Math.min(1500 * attempt, 6000);
      if (enrichRetryTimer.current) clearTimeout(enrichRetryTimer.current);
      enrichRetryTimer.current = setTimeout(() => setEnrichNonce((n) => n + 1), delay);
    };

    enrichServersFromUp4(servers, effectiveUp4)
      .then((enriched) => {
        // Always clear the in-flight latch FIRST, before any bail-out. If this
        // run was cancelled by a dependency change (e.g. the primary scrape
        // appending to `servers`) and we bailed here without resetting the
        // flag, the `enrichInFlightRef.current` guard above would stay latched
        // forever — no further enrichment, no retry — and anime4up servers
        // would never appear until a manual refresh.
        enrichInFlightRef.current = false;
        // Note: deliberately NOT bailing on `cancelled` alone. A cancelled run
        // on the SAME episode still merges its result below (the append-only
        // merge against the latest state is safe), because the effect run that
        // cancelled us already bailed on the in-flight latch — nobody else
        // will deliver these servers or schedule a retry.
        if (leftEpisode()) return;
        // Merge into the LATEST state, append-only, deduped by URL. A second
        // enrichment run can capture a stale `servers` snapshot; replacing
        // wholesale with its result would wipe out anime4up servers an earlier
        // run already added whenever the flaky anime4up scrape comes back
        // short. Merging instead means no run can ever drop servers another
        // run contributed.
        let added = 0;
        setServers((prev) => {
          const have = new Set(prev.map((s) => s.iframeUrl));
          const additions = enriched.filter((s) => !have.has(s.iframeUrl));
          added = additions.length;
          if (additions.length === 0) return prev;
          console.info(`[player] enriched: +${additions.length} anime4up servers (${prev.length + additions.length} total)`);
          return [...prev, ...additions];
        });
        // The flaky anime4up scrape came back empty — try again shortly.
        if (added === 0) {
          console.warn(`[player] anime4up enrichment empty (attempt ${attempt}), scheduling retry`);
          scheduleRetry();
        }
      })
      .catch((e) => {
        enrichInFlightRef.current = false;
        if (leftEpisode()) return;
        console.warn(`[player] anime4up enrichment threw (attempt ${attempt}), scheduling retry`, e);
        scheduleRetry();
      });
    // No cleanup: a re-fired run bails on the in-flight latch, and the settled
    // handlers above decide staleness from leftEpisode(), not a cancel flag.
    // `servers` is deliberately NOT a dependency. The primary witanime scrape
    // appends to `servers` moments after enrichment starts; with `servers` as a
    // dep that append cancels the in-flight run and re-fires the effect, which
    // both wastes an anime4up round-trip and (previously) latched the in-flight
    // guard. enrichServersFromUp4 only reads `servers` to seed its dedup set,
    // and the setServers merge above re-dedups against the LATEST state, so
    // running with a slightly stale snapshot is harmless. Omitting it stops a
    // fast-resolved up4 URL (cache / harvest) from racing the primary scrape.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveUp4, episodeUrl, up4ServerCount, enrichNonce]);

  // ── anime3rb enrichment ──
  // Third server source, fully independent of the witanime/anime4up chains:
  // anime3rb episode URLs are constructible from the anime title + episode
  // number alone (/episode/<slug>/<n>), so there is no sibling-matching or
  // harvested-link machinery — just resolve + fetch with the same
  // retry-on-backoff-until-deadline shape as the other sources. The title
  // resolution is cached in api.ts, so retries and later episodes are cheap.
  const A3RB_RETRY_DEADLINE_MS = 2 * 60 * 1000;
  const a3rbAttemptsRef = useRef(0);
  const a3rbStartedAtRef = useRef(0);
  const a3rbInFlightRef = useRef(false);
  const a3rbRetryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [a3rbNonce, setA3rbNonce] = useState(0);
  const a3rbServerCount = useMemo(
    () => servers.filter((s) => s.source === "anime3rb").length,
    [servers],
  );
  useEffect(() => {
    a3rbAttemptsRef.current = 0;
    a3rbStartedAtRef.current = 0;
    a3rbInFlightRef.current = false;
    if (a3rbRetryTimer.current) { clearTimeout(a3rbRetryTimer.current); a3rbRetryTimer.current = null; }
  }, [episodeUrl, retryServersNonce]);
  useEffect(() => () => { if (a3rbRetryTimer.current) clearTimeout(a3rbRetryTimer.current); }, []);

  useEffect(() => {
    if (USE_COMPLETE_SERVER_DISCOVERY) return;
    if (currentEpNumber == null) return;        // can't construct an episode URL
    if (a3rbServerCount > 0) return;            // already enriched successfully
    if (a3rbInFlightRef.current) return;        // a run is already going
    if (a3rbStartedAtRef.current && Date.now() - a3rbStartedAtRef.current > A3RB_RETRY_DEADLINE_MS) return;
    // Slug-derived title lets this fire on mount; the effect re-runs with the
    // real title once the scrape reports it (and the resolution caches by
    // title, so the re-run is a different cache key — both stay cheap).
    const title = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle;
    if (!title) return;
    const epAtStart = episodeUrl;
    // Same staleness rule as the anime4up enrichment: only the user actually
    // leaving this episode makes the result unwanted — a dep-change re-fire
    // bails on the in-flight latch, so the settled handler must still merge.
    const leftEpisode = () => unmountedRef.current || episodeUrlRef.current !== epAtStart;
    a3rbInFlightRef.current = true;
    if (!a3rbStartedAtRef.current) a3rbStartedAtRef.current = Date.now();
    a3rbAttemptsRef.current += 1;
    const attempt = a3rbAttemptsRef.current;
    console.info(`[player] resolving anime3rb servers for "${title}" ep ${currentEpNumber} (attempt ${attempt})`);
    const scheduleRetry = () => {
      if (leftEpisode()) return;
      // Title proven absent from anime3rb this session — retrying only re-probes
      // slugs that tarpit the site. Stop.
      if (isDefinitiveMiss("anime3rb", title)) {
        console.info(`[player] anime3rb has no match for "${title}" — stopping retries`);
        return;
      }
      if (Date.now() - a3rbStartedAtRef.current > A3RB_RETRY_DEADLINE_MS) {
        console.warn(`[player] anime3rb enrichment gave up after ${attempt} attempts`);
        return;
      }
      const delay = Math.min(4000 * attempt, 15000);
      if (a3rbRetryTimer.current) clearTimeout(a3rbRetryTimer.current);
      a3rbRetryTimer.current = setTimeout(() => setA3rbNonce((n) => n + 1), delay);
    };
    const request = a3rbParam
      ? fetchAnime3rbServersByUrl(a3rbParam)
      : /anime3rb\.com\/episode\//i.test(episodeUrl)
        ? fetchAnime3rbServersByUrl(episodeUrl)
        : fetchAnime3rbServers(title, currentEpNumber);
    request
      .then((found) => {
        a3rbInFlightRef.current = false;
        if (leftEpisode()) return;
        if (found.length === 0) { scheduleRetry(); return; }
        setServers((prev) => {
          const have = new Set(prev.map((s) => s.iframeUrl));
          const additions = found
            .filter((s) => !have.has(s.iframeUrl))
            .map((s, i) => ({ ...s, id: `a3rb_${prev.length + i}`, source: "anime3rb" }));
          if (additions.length === 0) return prev;
          console.info(`[player] enriched: +${additions.length} anime3rb server(s) (${prev.length + additions.length} total)`);
          return [...prev, ...additions];
        });
      })
      .catch((e) => {
        a3rbInFlightRef.current = false;
        if (leftEpisode()) return;
        console.warn(`[player] anime3rb enrichment threw (attempt ${attempt}), scheduling retry`, e);
        scheduleRetry();
      });
    // No cleanup — same rationale as the anime4up enrichment effect above.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentEpNumber, a3rbServerCount, episodeUrl, retryServersNonce, a3rbParam, titleParam, meta.animeTitle, animeTitleFromDetail, slugTitle, a3rbNonce]);

  // Auto-pick the highest-ranked NON-broken server (highlight only).
  useEffect(() => {
    if (sortedServers.length === 0) return;
    const firstGood = sortedServers.findIndex((s) => !brokenIds.has(serverFailureKey(s)));
    if (firstGood < 0) return;
    // Until Play is pressed the pick is only a highlight, so keep it on the
    // best-ranked server: a speed reading that demotes a crawling host must
    // move the pick off it BEFORE the click, not after a minute of buffering.
    const pickedUrl = sortedServers[firstGood].iframeUrl;
    if (activeIdx === null || (!userActivated && activeServerUrlRef.current !== pickedUrl)) {
      activeServerUrlRef.current = pickedUrl;
      setActiveIdx(firstGood);
    }
  }, [sortedServers, brokenIds, activeIdx, userActivated]);

  // Late source arrivals can insert a higher-ranked server before the selected
  // row. Keep selection attached to its URL so discovery never switches video
  // underneath a user who already pressed Play.
  useEffect(() => {
    const activeUrl = activeServerUrlRef.current;
    if (!activeUrl) return;
    const stableIdx = sortedServers.findIndex((server) => server.iframeUrl === activeUrl);
    if (stableIdx >= 0 && stableIdx !== activeIdx) setActiveIdx(stableIdx);
  }, [sortedServers, activeIdx]);

  // Pre-resolve the auto-picked server the moment it's known, so the user's
  // Play click serves a cached stream URL instantly instead of kicking off
  // extraction. resolveVideo caches by embed URL (RESOLVE_TTL), so the click
  // path reuses this result or the still-in-flight promise. Capped at 2
  // distinct servers per episode (the pick can shift as anime4up servers
  // stream in) so we never burn scraper slots speculatively.
  const prefetchedRef = useRef<Set<string>>(new Set());
  // When the current server was (re)activated, and how many times this
  // episode was moved off a server for speed (startup race + drain switch) —
  // bounded so a link where everything crawls can't loop.
  const activatedAtRef = useRef(0);
  const speedSwitchesRef = useRef(0);
  useEffect(() => { prefetchedRef.current = new Set(); manualPickUrlRef.current = null; speedSwitchesRef.current = 0; }, [episodeUrl]);
  useEffect(() => {
    if (userActivated) return;            // real resolve flow has taken over
    if (activeIdx === null) return;
    const srv = sortedServers[activeIdx];
    if (!srv) return;
    // The complete pipeline warms its direct candidates; skip those. Servers
    // it could NOT pre-resolve (capture-based mirrors, later arrivals) are the
    // ones that made the Play click wait 10-30s — resolve them ahead of time.
    if (srv.videoUrl) return;
    if (prefetchedRef.current.has(srv.iframeUrl) || prefetchedRef.current.size >= 2) return;
    prefetchedRef.current.add(srv.iframeUrl);
    console.info(`[player] prefetching resolve for ${srv.provider}`);
    resolveVideo(srv.iframeUrl, srv.provider, { background: true }).catch(() => {});
  }, [sortedServers, activeIdx, userActivated, episodeUrl]);

  const activateServer = useCallback((idx: number) => {
    // The user picked a server — drop queued background warm-up jobs so they
    // don't hold the scraper slots ahead of this click (mobile's
    // scraper/bus.ts _cancelBackground does the same on pickServer).
    void window.pantoufa.cancelBackgroundScrapes?.().catch(() => {});
    // Any (re)activation supersedes a waiting full-list recovery retry and a
    // scheduled auto-switch — a manual pick must never be overridden by a
    // timer that was already in flight.
    if (recoveryTimerRef.current) { clearTimeout(recoveryTimerRef.current); recoveryTimerRef.current = null; }
    if (autoAdvanceTimer.current !== null) { clearTimeout(autoAdvanceTimer.current); autoAdvanceTimer.current = null; }
    autoAdvanceTargetRef.current = null;
    if (hasPlayedRef.current && videoRef.current) stepDownSeekRef.current = videoRef.current.currentTime;
    activatedAtRef.current = Date.now();
    activeServerUrlRef.current = sortedServersRef.current[idx]?.iframeUrl || null;
    setActiveIdx(idx);
    setUserActivated(true);
    setResolved(null);
    setStatus("resolving");
    setRetryNonce((n) => n + 1);
    reextractCount.current = 0;
    hasPlayedRef.current = false;
    userPausedRef.current = false;
    iframeFailedRef.current = false;
    setIframeLoaded(false);
  }, []);

  // Slow-connection quality step-down. The anime3rb qualities are separate
  // servers over fixed-bitrate progressive MP4s — no ABR exists, so when the
  // connection is slower than the file's bitrate the stream rebuffers forever
  // and the only real fix is the lower-quality sibling (1080p → 720p → 480p).
  // Returns false when there's nothing to step down to (non-vid3rb server,
  // already lowest, sibling broken). stepDownSeekRef carries the exact
  // position across the switch (saved progress only lands every 10s).
  const stepDownSeekRef = useRef(0);
  const stepDownQuality = useCallback((): boolean => {
    const idx = activeIdxRef.current;
    if (idx === null) return false;
    const list = sortedServersRef.current;
    const cur = list[idx];
    if (!cur || cur.provider !== "vid3rb") return false;
    const curRes = resOf(cur.name);
    if (!curRes) return false;
    let best = -1, bestRes = 0;
    const hosts = groupHosts(list);
    list.forEach((s, i) => {
      if (s.provider !== "vid3rb" || brokenIdsRef.current.has(serverFailureKey(s))) return;
      // Same file box: a sibling measured (or inheriting) slow would stall too.
      if (serverVerdict(s, hosts.get(groupKey(s))) === "slow") return;
      const r = resOf(s.name);
      if (r > 0 && r < curRes && r > bestRes) { best = i; bestRes = r; }
    });
    if (best === -1) return false;
    console.warn(`[player] ${cur.name} keeps rebuffering — stepping down to ${list[best].name}`);
    stepDownSeekRef.current = videoRef.current?.currentTime || 0;
    activateServer(best);
    return true;
  }, [activateServer]);

  // Auto-activate for party clients (auto=1) and autoplay hops — skip the
  // click-to-start gate so the client plays immediately and syncs to the host.
  useEffect(() => {
    if (autoStart && !userActivated && activeIdx !== null) activateServer(activeIdx);
  }, [autoStart, userActivated, activeIdx, activateServer]);

  function hasNativeAlternative() {
    const current = activeServerUrlRef.current;
    if (!current || current === manualPickUrlRef.current) return false;
    const list = sortedServersRef.current;
    const active = list.find(s => s.iframeUrl === current);
    return list.some(s => s.videoUrl && s.iframeUrl !== current &&
      (!active || serverFailureKey(s) !== serverFailureKey(active)) &&
      !brokenIdsRef.current.has(serverFailureKey(s)));
  }

  const advanceToNext = useCallback(() => {
    const list = sortedServersRef.current;
    // The failure belongs to the server the resolve effect actually selected
    // (tracked by URL); the index can have drifted when a late discovery
    // emission inserted a row. Marking the wrong row left the failing server
    // eligible and the walk looped back onto it.
    const failed = list.find((s) => s.iframeUrl === activeServerUrlRef.current)
      || list[activeIdxRef.current ?? -1];
    finishAttemptRef.current(false);
    if (failed) {
      const key = serverFailureKey(failed);
      // Count consecutive failures (not scheduling churn): the walk's backoff
      // uses this, so it only grows when a server genuinely failed.
      if (!brokenIdsRef.current.has(key)) autoSwitchCountRef.current += 1;
      setBrokenIds((prev) => (prev.has(key) ? prev : new Set(prev).add(key)));
    }
    setStatus("failed");
  }, []);

  // A failed server used to leave the player stopped on a "failed" state until
  // the user manually picked another one. Auto-switch to the next non-broken
  // server (mobile parity) after a short beat so a failure reads as a switch,
  // not a dead end.
  //
  // Bounded walk: servers are remembered as broken by `serverFailureKey`
  // (stable across merge re-iding and vid3rb token refreshes), the walk never
  // reselects the current server, each consecutive failure doubles the wait
  // (capped), and when EVERY server is broken we stop entirely and retry the
  // whole list on a much longer, growing timer. Before this, a rate-limited
  // source (429) was hammered every ~800ms-1.2s indefinitely.
  const autoAdvanceTimer = useRef<number | null>(null);
  // The switch decision the pending timer encodes. Discovery re-runs this
  // effect constantly while late sources stream in; without remembering the
  // target, every emission reset the timer and once the backoff delay grew
  // past the emission interval the switch could be starved for minutes. Same
  // target = same decision = let the scheduled timer run out.
  const autoAdvanceTargetRef = useRef<string | null>(null);
  useEffect(() => {
    const clearPendingAdvance = () => {
      if (autoAdvanceTimer.current !== null) {
        clearTimeout(autoAdvanceTimer.current);
        autoAdvanceTimer.current = null;
      }
      autoAdvanceTargetRef.current = null;
    };
    if (status !== "failed" || !userActivated || isOffline) { clearPendingAdvance(); return; }
    const next = pickNextServer(sortedServers, brokenIds, activeServerUrlRef.current);
    if (next < 0) {
      clearPendingAdvance();
      if (recoveryTimerRef.current) return;
      const delay = recoveryDelayMs(recoveryRoundRef.current);
      recoveryRoundRef.current += 1;
      console.info(`[player] every server failed — retrying the full list in ${Math.round(delay / 1000)}s`);
      recoveryTimerRef.current = window.setTimeout(() => {
        recoveryTimerRef.current = null;
        if (unmountedRef.current) return;
        setBrokenIds(new Set());
        if (sortedServersRef.current.length > 0) activateServer(0);
      }, delay);
      return;
    }
    // A real candidate exists again (new discovery emission) — drop any
    // pending full-list recovery and switch to it normally.
    if (recoveryTimerRef.current) { clearTimeout(recoveryTimerRef.current); recoveryTimerRef.current = null; }
    const targetUrl = sortedServers[next]?.iframeUrl ?? null;
    if (autoAdvanceTargetRef.current === targetUrl && autoAdvanceTimer.current !== null) return;
    clearPendingAdvance();
    const delay = autoSwitchDelayMs(autoSwitchCountRef.current);
    autoAdvanceTargetRef.current = targetUrl;
    autoAdvanceTimer.current = window.setTimeout(() => {
      autoAdvanceTimer.current = null;
      autoAdvanceTargetRef.current = null;
      const idx = sortedServersRef.current.findIndex((server) => server.iframeUrl === targetUrl);
      if (idx < 0) return;
      console.info(`[player] server failed — auto-switching to ${sortedServersRef.current[idx]?.name}`);
      activateServer(idx);
    }, delay);
  }, [status, userActivated, sortedServers, brokenIds, activateServer, isOffline]);

  // Startup race. The pick at Play is only as good as the readings that had
  // landed by then: an early click locked the player onto whatever was first —
  // an hgcloud server whose resolve took 25s and then crawled at half its
  // bitrate — while anime4up streams measured at 1.4MB/s sat ready below it.
  // Until the first frame, an auto-picked server still resolving/loading after
  // 4s (a normal start is 2-3.5s) yields to a READY (pre-resolved) server
  // measured clearly faster.
  // Nothing is on screen yet, so the switch is invisible. Manual picks stay.
  useEffect(() => {
    if (!userActivated || hasPlayedRef.current || isOffline) return;
    if (status !== "resolving" && status !== "playing") return;
    if (speedSwitchesRef.current >= 3) return;
    const list = sortedServers;
    const cur = list.find((s) => s.iframeUrl === activeServerUrlRef.current);
    if (!cur || manualPickUrlRef.current === cur.iframeUrl) return;
    const hosts = groupHosts(list);
    const rankOf = (s: ServerWithSource) => tierRank(serverTier(s, hosts.get(groupKey(s))));
    const curRank = rankOf(cur);
    if (curRank === 0) return;
    const cand = list.find((s) => s.iframeUrl !== cur.iframeUrl && !!s.videoUrl
      && !brokenIds.has(serverFailureKey(s)) && rankOf(s) <= 1 && rankOf(s) < curRank);
    if (!cand) return;
    const timer = window.setTimeout(() => {
      if (hasPlayedRef.current || activeServerUrlRef.current !== cur.iframeUrl) return;
      const idx = sortedServersRef.current.findIndex((s) => s.iframeUrl === cand.iframeUrl);
      if (idx < 0) return;
      speedSwitchesRef.current += 1;
      console.info(`[player] startup: ${cur.name} still loading — switching to ready, faster ${cand.name}`);
      activateServer(idx);
    }, Math.max(0, 4000 - (Date.now() - activatedAtRef.current)));
    return () => window.clearTimeout(timer);
  }, [sortedServers, status, userActivated, brokenIds, activateServer, isOffline]);

  // Size-based bitrate estimates need the runtime: saved progress knows it
  // for a resumed episode, the media element once metadata lands.
  useEffect(() => {
    setExpectedDurationSec(/\/movie\//i.test(episodeUrl) ? 100 * 60 : null);
    let alive = true;
    void getProgress(episodeUrl).then((p) => {
      if (alive && p && p.durationMs > 60_000) setExpectedDurationSec(p.durationMs / 1000);
    }).catch(() => {});
    return () => { alive = false; };
  }, [episodeUrl]);
  useEffect(() => { if (duration > 60) setExpectedDurationSec(duration); }, [duration]);

  // Fast advance when iframe fails to load (did-fail-load in main process).
  // Fires within ~1s vs the iframe onError which takes ~5s on some platforms.
  useEffect(() => {
    const off = window.pantoufa.onIframeFailed(({ url }) => {
      // The embed already loaded successfully — this failure is an internal
      // redirect/sub-navigation, not the embed dying. Keep playing.
      if (iframeLoadedRef.current) {
        console.info(`[player] ignoring post-load iframe failure (embed already loaded): ${url}`);
        return;
      }
      // Don't advance instantly — the embed may fail its first navigation and
      // then load. Wait a grace window; if onLoad fires meanwhile (which clears
      // this timer) we keep the embed. Only a still-unloaded iframe advances.
      if (pendingAdvanceTimer.current) return; // already scheduled
      console.info(`[player] main process reports iframe failure, scheduling advance: ${url}`);
      pendingAdvanceTimer.current = setTimeout(() => {
        pendingAdvanceTimer.current = null;
        if (iframeLoadedRef.current) {
          console.info(`[player] iframe recovered during grace window, not advancing: ${url}`);
          return;
        }
        console.info(`[player] iframe failure confirmed, advancing: ${url}`);
        iframeFailedRef.current = true;
        advanceToNext();
      }, 3000);
    });
    return () => {
      off();
      if (pendingAdvanceTimer.current) { clearTimeout(pendingAdvanceTimer.current); pendingAdvanceTimer.current = null; }
    };
  }, [advanceToNext]);

  // Tell the main process which iframe URL is currently active so
  // did-fail-load can ignore sub-resource failures (ad iframes inside
  // embed pages) and only fast-advance for the actual embed iframe.
  useEffect(() => {
    const url = resolved?.type === "iframe" ? resolved.url : null;
    // New embed mounting — it hasn't loaded yet, so honor did-fail-load until
    // its onLoad fires (a genuine "can't connect" failure happens pre-load).
    if (url) iframeLoadedRef.current = false;
    // Drop any failure-advance scheduled for the previous embed.
    if (pendingAdvanceTimer.current) { clearTimeout(pendingAdvanceTimer.current); pendingAdvanceTimer.current = null; }
    window.pantoufa.setActiveIframe(url);
  }, [resolved?.url, resolved?.type]);

  // anime3rb's player URL is tokenized (?token=…&expires=…). When the token
  // dies, re-extracting the SAME URL 403s forever — re-scrape the episode page
  // for a fresh one at the same quality before the retry.
  const refreshA3rbPlayerUrl = useCallback(async (name: string, title: string, number: number | null): Promise<string | null> => {
    const ep = a3rbParam || (/anime3rb\.com\/episode\//i.test(episodeUrl) ? episodeUrl : "");
    const fresh = await (ep
      ? fetchAnime3rbServersByUrl(ep)
      : title && number != null ? fetchAnime3rbServers(title, number, true) : Promise.resolve([]))
      .catch(() => [] as { name: string; iframeUrl: string }[]);
    if (!fresh.length) return null;
    const want = resOf(name);
    const match = (want > 0 ? fresh.find((s) => resOf(s.name) === want) : null) || fresh[0];
    return match?.iframeUrl || null;
  }, [a3rbParam, episodeUrl]);

  // Resolve the active server only after user clicks (lazy-load to prevent
  // tokenized stream URLs from expiring while the user is reading the page).
  // Deliberately depends on the activation counter (every act of picking a
  // server / re-extract bumps it), NOT on `sortedServers`/`activeIdx` — a late
  // discovery emission used to re-run this effect mid-playback, which nulled
  // `resolved`, unmounted the player, re-resolved and re-seeked: the video
  // "reloaded by itself" while watching. Selection is tracked by
  // `activeServerUrlRef` so list reordering can't switch the stream either.
  useEffect(() => {
    if (!userActivated) return;
    const list = sortedServersRef.current;
    const idx = activeIdxRef.current;
    if (idx === null || !list[idx]) return;
    const srv = list.find((server) => server.iframeUrl === activeServerUrlRef.current)
      || list[idx];
    let cancelled = false;
    setResolved(null);
    setStatus("resolving");

    // Only local files bypass the resolver. Warm network URLs must go through
    // its TTL so an idle page cannot pin an expired token indefinitely.
    if (srv.videoUrl && srv.provider === "local") {
      setResolved({
        url: srv.videoUrl,
        type: "mp4",
        embed: srv.iframeUrl,
      });
      setStatus("playing");
      return () => { cancelled = true; };
    }

    // Extraction is intermittently flaky: a transient Cloudflare check or a
    // slow embed can make a provider we CAN normally extract come back as an
    // iframe fallback (or throw). That used to silently drop the custom player
    // to the embed / advance, so the user had to manually re-click until
    // extraction happened to succeed. For cheap-to-extract providers we now
    // re-extract once automatically (busting the cache first) so the direct
    // stream lands on its own.
    (async () => {
      const fastRetry = FAST_REEXTRACT_PROVIDERS.has(srv.provider);
      const MAX_ATTEMPTS = fastRetry ? 2 : 1;
      let resolveUrl = srv.iframeUrl;
      let refreshedA3rb = false;
      for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
        // Before a vid3rb retry, swap in a freshly-scraped player URL — the
        // stored one's token may be what's dead, and retrying it 403s forever.
        if (attempt > 1 && srv.provider === "vid3rb" && !refreshedA3rb) {
          refreshedA3rb = true;
          const fresh = await refreshA3rbPlayerUrl(srv.name, titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle, currentEpNumber).catch(() => null);
          if (cancelled) return;
          if (fresh && fresh !== resolveUrl) {
            console.info(`[player] vid3rb player URL stale — refreshed from episode page`);
            invalidateResolveCache(fresh);
            resolveUrl = fresh;
            // Keep the row's identity (broken/selected state) while pointing
            // future re-extracts at the live player URL.
            const prevUrl = srv.iframeUrl;
            setServers((prev) => prev.map((s) => (s.iframeUrl === prevUrl ? { ...s, iframeUrl: fresh } : s)));
            activeServerUrlRef.current = fresh;
          }
        }
        try {
          const r = await resolveVideo(resolveUrl, srv.provider, { fresh: attempt > 1 });
          if (cancelled) return;
          // Don't hold an automatic choice on an embed retry when another
          // provider already has a native stream. Manual picks still retry.
          if ((!r.success || r.data.type === "iframe") && hasNativeAlternative()) {
            advanceToNext();
            return;
          }
          if (r.success && r.data?.videoUrl) {
            const gotDirect = r.data.type === "hls" || r.data.type === "mp4";
            // Expected a direct stream but got the iframe fallback → extraction
            // missed this round. Re-extract once before accepting the embed.
            if (!gotDirect && fastRetry && attempt < MAX_ATTEMPTS) {
              console.warn(`[player] ${srv.provider}: iframe fallback, re-extracting (attempt ${attempt}/${MAX_ATTEMPTS})`);
              invalidateResolveCache(resolveUrl);
              await new Promise((res) => setTimeout(res, 800));
              continue;
            }
            console.info(`[player] ${srv.provider}: ${r.data.type} → ${r.data.videoUrl}`);
            setResolved({
              url: r.data.videoUrl,
              type: r.data.type as "hls" | "mp4" | "dailymotion" | "iframe",
              embed: resolveUrl,
              subtitles: r.data.subtitles,
            });
            setStatus("playing");
            return;
          }
          // Extraction came up totally empty — retry once if cheap, else advance.
          if (attempt < MAX_ATTEMPTS) {
            console.warn(`[player] ${srv.provider}: extraction empty, retrying (attempt ${attempt}/${MAX_ATTEMPTS})`);
            invalidateResolveCache(resolveUrl);
            await new Promise((res) => setTimeout(res, 800));
            continue;
          }
          console.warn(`[player] ${srv.provider}: extraction empty, advancing`);
          advanceToNext();
          return;
        } catch (e) {
          if (cancelled) return;
          if (attempt < MAX_ATTEMPTS) {
            console.warn(`[player] ${srv.provider}: resolve threw, retrying (attempt ${attempt}/${MAX_ATTEMPTS})`, e);
            invalidateResolveCache(resolveUrl);
            await new Promise((res) => setTimeout(res, 800));
            continue;
          }
          console.warn(`[player] ${srv.provider}: resolve threw, advancing`, e);
          advanceToNext();
          return;
        }
      }
    })();

    return () => { cancelled = true; };
  }, [userActivated, retryNonce, refreshA3rbPlayerUrl, advanceToNext]);

  // Mark the embed we're capturing for once the iframe is rendering.
  // The captured-URL listener uses this to ignore stale captures from
  // a previous server / page. Also mute the window so the user doesn't
  // hear ad audio from the hidden iframe while it bootstraps the
  // Iframe-mount lifecycle. Advances to the next server if the embed
  // failed to load (set by iframe.onError → iframeFailedRef). Audio is
  // unmuted on mount so the user hears the embed's playback.
  useEffect(() => {
    if (resolved?.type !== "iframe") return;
    setMutedSafe(false);
    if (iframeFailedRef.current) advanceToNext();
  }, [resolved, advanceToNext]);

  // Some embed pages keep ad iframes loading forever, so `iframe.onLoad`
  // never fires and the "Loading embed player…" spinner gets stuck on
  // top of an already-usable player. Force-clear the spinner after a
  // grace period — the iframe is the source of truth from that point.
  useEffect(() => {
    if (resolved?.type !== "iframe") return;
    const t = setTimeout(() => setIframeLoaded(true), 8000);
    return () => clearTimeout(t);
  }, [resolved]);

  // Unmute the window when we swap from iframe → custom player so the
  // user hears their show, and on unmount so leaving the page doesn't
  // leave the system muted.
  useEffect(() => {
    if (resolved && resolved.type !== "iframe") setMutedSafe(false);
  }, [resolved]);
  useEffect(() => () => setMutedSafe(false), []);

  // Mirror `resolved` into a ref so the swap effect can read it
  // without re-firing on every resolved change. Without this, a
  // re-extract that flips resolved back to iframe causes the swap
  // effect to immediately re-fire with the OLD capturedStream — the
  // stale URL whose token just expired — and the player goes right
  // back into the failure loop.
  const resolvedRef = useRef(resolved);
  useEffect(() => { resolvedRef.current = resolved; }, [resolved]);

  // Sidecar subtitles (Anime4up ships its Arabic track as a separate VTT).
  // Fetched in the main process (no CDN CORS) and painted by our own overlay —
  // a native <track> renders Chromium's black caption box and sits flush at the
  // very bottom of the frame, neither of which we want.
  const [subtitleCues, setSubtitleCues] = useState<SubtitleCue[] | null>(null);
  const [subtitleText, setSubtitleText] = useState<string | null>(null);
  const subtitleTrackLabel = resolved?.subtitles?.[0]?.label || resolved?.subtitles?.[0]?.lang || t.subtitleTrack(1);
  useEffect(() => {
    const track = resolved?.subtitles?.[0];
    if (!track?.url || !window.pantoufa?.fetchText) {
      setSubtitleCues(null);
      setSubtitleText(null);
      return;
    }
    let cancelled = false;
    (async () => {
      const text = await window.pantoufa.fetchText(track.url).catch(() => null);
      if (cancelled || !text) return;
      setSubtitleCues(parseVtt(text));
    })();
    return () => { cancelled = true; };
  }, [resolved?.subtitles]);
  useEffect(() => {
    if (!subtitleCues || subtitleCues.length === 0) { setSubtitleText(null); return; }
    const tick = () => {
      const v = videoRef.current;
      const next = v ? cueAt(subtitleCues, v.currentTime) : null;
      setSubtitleText((prev) => (prev === next ? prev : next));
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [subtitleCues, resolved?.url]);

  // Centralized re-extract trigger. Counts attempts so we don't loop
  // forever on a doomed server; once the budget is spent we fall back
  // to the iframe so the user keeps seeing video instead of a stuck
  // loading spinner. The `fallbackReload` bump forces the iframe to
  // remount even when `resolved.url` happens to equal the embed URL
  // already (same-URL React reconciliation would otherwise reuse the
  // old element with its expired player state).
  const triggerReextract = useCallback((reason: string) => {
    if (reextractUsedRef.current) return;
    reextractUsedRef.current = true;
    reextractCount.current += 1;

    const embed = resolvedRef.current?.embed;
    // Mid-watch: keep the exact position across the re-resolve instead of
    // snapping back to the 10s-granularity saved progress.
    const midWatch = hasPlayedRef.current;
    if (midWatch && videoRef.current) {
      stepDownSeekRef.current = videoRef.current.currentTime || 0;
    }
    const budget = midWatch ? MAX_REEXTRACTS_MIDWATCH : MAX_REEXTRACTS_BEFORE_FALLBACK;

    if (reextractCount.current > budget) {
      const shouldAdvance = midWatch || !embed || hasNativeAlternative();
      console.warn(
        `[player] ${reason}: re-extract budget exhausted (${reextractCount.current})${shouldAdvance ? " — switching server" : ", falling back to iframe"}`,
      );
      // Keep manual startup choices eligible for the embed fallback.
      if (shouldAdvance) {
        advanceToNext();
      } else {
        setFallbackReload((n) => n + 1);
        setResolved({ url: embed, type: "iframe", embed });
      }
      return;
    }

    console.warn(`[player] ${reason}: re-extracting (attempt ${reextractCount.current})`);
    // Drop warm-resolved stream URLs so the resolve effect re-extracts instead
    // of replaying the same dead tokenized URL (vid3rb's CDN tokens live ~40
    // min — the discovery warm-up used to pin that dead URL for the whole
    // session and every "never runs" click replayed it).
    setServers((prev) => prev.map((s) => (s.videoUrl ? { ...s, videoUrl: undefined } : s)));
    if (embed) invalidateResolveCache(embed);
    setRetryNonce((n) => n + 1);
  }, [advanceToNext]);

  // Primitive views of the resolved stream for the wiring effect. Depending
  // on the `resolved` OBJECT re-ran the effect when a sidecar subtitle track
  // attached mid-playback (same URL, same bytes, new object) — which destroyed
  // the engine, reloaded the stream and seeked back to the last 10s progress
  // mark. Same for the stable callbacks below.
  const resolvedUrl = resolved?.url;
  const resolvedType = resolved?.type;
  const resolvedEmbed = resolved?.embed;

  // Wire HLS / direct mp4 + stall watchdog. Skip when an iframe is
  // rendering — the provider's own player handles itself.
  useEffect(() => {
    if (!resolvedUrl || !resolvedType || !videoRef.current) return;
    if (resolvedType === "dailymotion" || resolvedType === "iframe") return;
    const v = videoRef.current;
    transportFallbackRef.current = null;
    const recoveryController = new AbortController();
    // A remounted element starts unmuted at volume 1 — carry the user's audio
    // intent over (a deliberate mute must survive a server swap).
    applyAudioIntent(v, userAudioIntentRef.current);
    if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
    const proxied = proxify(resolvedUrl, resolvedEmbed || resolvedUrl);
    // Link-speed guard (lib/linkSpeed). The server being played — by URL, the
    // index can drift as late sources stream in.
    const currentServer = () => sortedServersRef.current.find((s) => s.iframeUrl === activeServerUrlRef.current);
    {
      const cur = currentServer();
      // Normally already measured during discovery warm-up; a manual pick or
      // a server resolved on click gets measured now.
      if (cur && /^https?:/i.test(resolvedUrl) && !speedSampleFor(cur.iframeUrl)) {
        void measureServerSpeed(cur, resolvedUrl, resolvedType);
      }
    }
    // Re-measure the stream being played when it stalls (at most every 30s);
    // the new reading re-ranks the list and linkTooSlow picks it up.
    let lastRemeasureAt = 0;
    // Read-ahead session serving this progressive stream (electron/readAhead).
    // Its own download rate replaces re-probing: a second connection to a
    // vid3rb file gets 503'd and splits the link the player is using.
    let raId: string | null = null;
    let raStats: { total: number; kbps: number; needKbps: number; aheadSec: number; downloading: boolean; host: string; fatal: number } | null = null;
    let raStatsAt = 0;
    const remeasureOnStall = () => {
      const cur = currentServer();
      if (raId) return;
      if (!cur || !/^https?:/i.test(resolvedUrl) || Date.now() - lastRemeasureAt < 30_000) return;
      lastRemeasureAt = Date.now();
      void measureServerSpeed(cur, resolvedUrl, resolvedType, { force: true });
    };
    // True when this server was measured unable to sustain its bitrate AND a
    // candidate not known to be slow is available. A server the user picked
    // by hand is theirs to wait on — never yanked for speed.
    const linkTooSlow = (): boolean => {
      const cur = currentServer();
      if (!cur || manualPickUrlRef.current === cur.iframeUrl) return false;
      const list = sortedServersRef.current;
      const hosts = groupHosts(list);
      if (serverVerdict(cur, hosts.get(groupKey(cur))) !== "slow") return false;
      return list.some((s) => s.iframeUrl !== cur.iframeUrl
        && !brokenIdsRef.current.has(serverFailureKey(s))
        && serverVerdict(s, hosts.get(groupKey(s))) !== "slow");
    };
    // Reset re-extract gate for the new stream — covers both HLS and
    // mp4 paths so the second error path also has a recovery shot.
    reextractUsedRef.current = false;

    // HLS can fill a four-second cushion while paused. Chromium can suspend
    // progressive preload sooner, so use its native can-play readiness there.
    let startupReleased = false;
    const maybeStartPlayback = () => {
      if (startupReleased || userPausedRef.current || partyHoldPlaybackRef.current) return;
      let end = 0;
      let position = v.currentTime;
      try {
        for (let i = 0; i < v.buffered.length; i++) {
          const start = v.buffered.start(i);
          // Some HLS tracks begin at a positive timestamp (e.g. 125ms).
          // Only bridge a small initial gap, never a resume point or user seek.
          if (i === 0 && position === 0 && !v.seeking && start > 0 && start <= 0.5) position = start;
          if (start <= position + 0.1 && v.buffered.end(i) > position) {
            end = v.buffered.end(i);
            break;
          }
        }
      } catch {}
      const ahead = bufferAheadSeconds(position, end) || 0;
      const fullyBuffered = Number.isFinite(v.duration) && v.duration > 0 && end >= v.duration - 0.1;
      const nativeReady = resolvedType !== "hls" && v.readyState >= 3 && ahead > 0;
      if (!nativeReady && ahead < STREAM_BUFFER_POLICY.minBufferForPlaybackSeconds && !fullyBuffered) return;
      if (position > 0 && v.currentTime === 0 && !v.seeking) {
        try { v.currentTime = position; } catch { return; }
      }
      startupReleased = true;
      v.play().catch(() => { startupReleased = false; });
    };

    let played = false;
    let advanced = false;
    let lastTime = 0;
    let lastTimeUpdate = Date.now();
    // Mid-stream stalls on progressive direct streams get an in-place reload
    // before we give up on the server (see checkStall).
    let inPlaceRecoveries = 0;
    const MAX_INPLACE_RECOVERIES = 2;
    // Cumulative stall count for THIS stream — unlike inPlaceRecoveries it is
    // never reset by a brief resume, so the slow-connection stutter loop
    // (play 5s → stall 15s → recover → …) can't grind forever: on the 3rd
    // stall we step down to the lower anime3rb quality instead.
    let totalMidStreamStalls = 0;
    // Consecutive healthy 1s ticks. 30s of real progress refills the recovery
    // budget — resetting it on every `playing` blip instead made a
    // "play 1s → stall → v.load() → play 1s" cycle reset the bound forever
    // (the player "keeps refreshing completely" and never advances).
    let healthyTicks = 0;
    // Absolute wall clock for initial load. A stream that keeps RECEIVING
    // bytes (progress events) but has no metadata yet is not dead — it must
    // be allowed to reach its moov atom. vid3rb's progressive files carry the
    // moov ~1.8MB in, and the CDN throttles to ~80KB/s, so ~22s of loading
    // can pass before ANY metadata; the old hard deadline (10s for vid3rb,
    // 22s otherwise) bailed out seconds before playback could start, stepped
    // down, and finally dropped the user into the iframe. The no-data guard
    // still fails a truly dead stream quickly; the hard deadline below now
    // only bounds a stream that drips forever without becoming playable.
    let loadStartedAt = Date.now();
    const INITIAL_LOAD_DEADLINE_MS = 22000;
    // vid3rb's per-quality progressive files are the one provider with a real
    // step-down target, and its dead qualities fail FAST (zero bytes, no
    // metadata) rather than dripping — so give them a shorter no-data window
    // before stepping down instead of waiting out the deadline.
    const isVid3rbStream = /vid3rb\.com/i.test(resolvedUrl);
    const startDeadlineMs = isVid3rbStream ? 10000 : INITIAL_LOAD_DEADLINE_MS;
    const noDataLimitMs = isVid3rbStream ? 10000 : STALL_THRESHOLD_MS;
    const metadataDeadlineMs = isVid3rbStream ? 60000 : 45000;
    // Track buffered-end growth so a slow-but-alive link isn't yanked to
    // another (equally slow) server mid-download. On bad internet the 22s
    // hard-deadline used to fire while bytes were still flowing → endless
    // server roulette. We only give up on initial load if the deadline passed
    // AND the buffer hasn't grown for STALL_THRESHOLD_MS (stream truly dead).
    let lastBufferedEnd = 0;
    let lastBufferGrowthAt = Date.now();

    // ── Can't-keep-up detector ──
    // Probes see a connection's opening seconds; playback sees the sustained
    // rate. A stream that rebuffers twice in 90s, or whose buffer stays thin
    // and stops growing for 25s, is downloading no faster than it plays — it
    // WILL keep stalling (the old 15s stall threshold never fired on 2-3s
    // micro-stalls: an mp4upload FHD file at 1.3× its guessed bitrate stalled
    // 5 times in a minute and was never switched). Move to a server proven to
    // keep up BEFORE the picture freezes again. Manual picks are respected.
    let firstFrameAt = 0;
    let lastSeekAt = 0;
    let drainLastCt = -1;
    let stuckTicks = 0;
    const rebufferTimes: number[] = [];
    const aheadSamples: { t: number; ahead: number }[] = [];
    const onSeeking = () => { lastSeekAt = Date.now(); };
    const bufferAheadNow = (): number => {
      try {
        for (let i = 0; i < v.buffered.length; i++) {
          if (v.buffered.start(i) <= v.currentTime + 0.25 && v.buffered.end(i) > v.currentTime) return v.buffered.end(i) - v.currentTime;
        }
      } catch {}
      return 0;
    };
    const speedSwitch = (reason: string): boolean => {
      const cur = currentServer();
      if (!cur || manualPickUrlRef.current === cur.iframeUrl || speedSwitchesRef.current >= 3) return false;
      const list = sortedServersRef.current;
      const hosts = groupHosts(list);
      const rankOf = (s: ServerWithSource) => tierRank(serverTier(s, hosts.get(groupKey(s))));
      // Only servers MEASURED to keep up (great/good/ok); pre-resolved first.
      const best = list
        .filter((s) => s.iframeUrl !== cur.iframeUrl && !brokenIdsRef.current.has(serverFailureKey(s)) && rankOf(s) <= 2)
        .sort((a, b) => rankOf(a) - rankOf(b) || Number(!!b.videoUrl) - Number(!!a.videoUrl))[0];
      if (!best) return false;
      const need = raStats?.needKbps
        || speedSampleFor(cur.iframeUrl)?.needKbps
        || (resolvedType === "hls" ? 90 : progressiveNeedKbps(cur.name, resolvedUrl, raStats?.total || 0));
      const idx = list.findIndex((s) => s.iframeUrl === best.iframeUrl);
      if (idx < 0) return false;
      speedSwitchesRef.current += 1;
      advanced = true;
      console.warn(`[player] ${cur.name} can't keep up (${reason}) — switching to ${best.name}`);
      markPlaybackSlow(cur.iframeUrl, need);
      activateServer(idx);
      return true;
    };
    const checkCantKeepUp = (now: number): boolean => {
      const ct = v.currentTime;
      if (!played || v.paused || v.ended || userPausedRef.current || partyHoldPlaybackRef.current) {
        drainLastCt = ct; stuckTicks = 0;
        return false;
      }
      const stuck = drainLastCt >= 0 && Math.abs(ct - drainLastCt) < 0.05;
      drainLastCt = ct;
      // A seek's own refill is not the link failing.
      const seekQuiet = now - lastSeekAt > 8000;
      stuckTicks = stuck ? stuckTicks + 1 : 0;
      if (stuckTicks === 2 && seekQuiet) rebufferTimes.push(now);
      while (rebufferTimes.length && now - rebufferTimes[0] > 90_000) rebufferTimes.shift();
      const dur = v.duration;
      if (Number.isFinite(dur) && dur > 0 && dur - ct < 45) return false; // finishing anyway
      if (!firstFrameAt || now - firstFrameAt < 10_000) return false;    // startup jitter
      // Depth of what's downloaded ahead: hls.js keeps up to 300s in the
      // element; a read-ahead stream keeps it in the proxy's cache.
      const raDepth = raId && raStats && raStats.total > 0 ? raStats.aheadSec : null;
      const ahead = bufferAheadNow() + (raDepth ?? 0);
      if (!stuck && seekQuiet) {
        aheadSamples.push({ t: now, ahead });
        while (aheadSamples.length && now - aheadSamples[0].t > 40_000) aheadSamples.shift();
      } else if (!seekQuiet) aheadSamples.length = 0;
      const rebufferedTwice = rebufferTimes.length >= 2;
      let draining = false;
      if ((resolvedType === "hls" || raDepth != null) && !stuck) {
        const old = aheadSamples.find((x) => now - x.t >= 25_000);
        draining = !!old && ahead < 15 && ahead <= old.ahead + 1;
      }
      if (!rebufferedTwice && !draining) return false;
      const why = rebufferedTwice ? `rebuffered ${rebufferTimes.length}× in 90s` : `buffer stuck at ${ahead.toFixed(0)}s ahead`;
      if (speedSwitch(why)) return true;
      // Nothing measured faster: a lower anime3rb quality is the remaining fix.
      if (rebufferedTwice && stepDownQuality()) { advanced = true; return true; }
      // Don't re-fire every second on the same evidence.
      rebufferTimes.length = 0;
      aheadSamples.length = 0;
      return false;
    };

    const checkStall = () => {
      if (advanced) return;
      const now = Date.now();
      if (raId && now - raStatsAt > 2000) {
        raStatsAt = now;
        const id = raId;
        void window.pantoufa?.readAheadStats?.(id).then((st) => { if (raId === id) raStats = st; }).catch(() => {});
      }
      if (checkCantKeepUp(now)) return;
      const isInitialLoading = !played && !v.paused;
      const isBufferingMidStream = played && !v.paused && !v.ended && v.currentTime === lastTime;
      // Initial-load-never-started, INDEPENDENT of v.paused. With autoPlay, a
      // <video> whose CDN delivers zero fragments never leaves paused (playback
      // can't begin with no data), so `isInitialLoading` (which requires
      // !v.paused) stays false and the watchdog goes inert while hls.js grinds
      // its whole retry budget — a dead streamwish CDN (fragLoadTimeOut loop)
      // "buffers for minutes then fails". The buffer-growth guard below is the
      // real safety: it only fires when NOTHING loaded, so decoupling the
      // deadline from paused can't yank a slow-but-working (buffer-growing) or
      // a genuinely user-paused-mid-buffer stream.
      const neverStarted = !played;

      try {
        const be = v.buffered.length ? v.buffered.end(v.buffered.length - 1) : 0;
        if (be > lastBufferedEnd + 0.01) { lastBufferedEnd = be; lastBufferGrowthAt = now; }
      } catch {}

      // `lastTimeUpdate` is refreshed by progress events while never-started
      // (onProgress), so it doubles as "last bytes received". A stream dies
      // only when BOTH buffer growth and incoming bytes stop. The hard
      // metadata deadline still fires for a stream that drips but never
      // becomes playable (corrupt/truncated file, bitrate far above link).
      // Measured too slow for this bitrate: waiting out the 10-22s deadlines,
      // the proxy retry and a step-down onto the same crawling host is what
      // made "servers don't work" — go straight to a server that can keep up.
      if (neverStarted && now - loadStartedAt > 6000) remeasureOnStall();
      if (neverStarted && !userPausedRef.current && !partyHoldPlaybackRef.current
          && now - loadStartedAt > SLOW_LINK_GRACE_MS && linkTooSlow()) {
        advanced = true;
        console.warn("[player] link measured too slow for this server — switching");
        advanceToNext();
        return;
      }

      const dataIdleMs = now - lastTimeUpdate;
      const streamDead = dataIdleMs > noDataLimitMs && now - lastBufferGrowthAt > noDataLimitMs;
      const metadataHardOut = now - loadStartedAt > metadataDeadlineMs;
      if (neverStarted && !userPausedRef.current && !partyHoldPlaybackRef.current && now - loadStartedAt > startDeadlineMs
          && (streamDead || metadataHardOut)) {
        advanced = true;
        if (transportFallbackRef.current?.()) { advanced = false; return; }
        // A vid3rb quality that produced ZERO bytes is the CDN throttling THAT
        // file — measured on Re:Zero S2 ep11: the 1080p source never answered
        // while 720p streamed in 0.6s. Re-extracting or reloading the same dead
        // file just burns another ~20s, so step down to the next quality now.
        if (stepDownQuality()) {
          console.warn(`[player] no data after ${noDataLimitMs}ms — stepped down quality`);
          return;
        }
        console.warn(`[player] Initial load exceeded ${INITIAL_LOAD_DEADLINE_MS}ms with no buffer growth — advancing`);
        triggerReextract(`${resolvedType.toUpperCase()} initial load timed out`);
        return;
      }

      if (isInitialLoading || isBufferingMidStream) {
        healthyTicks = 0;
        const elapsed = now - lastTimeUpdate;
        if (elapsed > 4000) remeasureOnStall();
        if (isBufferingMidStream && elapsed > SLOW_LINK_GRACE_MS && linkTooSlow()) {
          advanced = true;
          console.warn(`[player] rebuffering on a link measured too slow (${elapsed}ms) — switching server`);
          advanceToNext();
          return;
        }
        if (elapsed > STALL_THRESHOLD_MS) {
          if (isBufferingMidStream && transportFallbackRef.current?.()) return;
          // Mid-stream stall on a progressive direct stream (vid3rb /
          // mp4upload / videa): these CDNs throttle throughput to ~2.5× the
          // file bitrate and intermittently drop connections, and Chromium
          // sometimes never revives the dropped media request on its own.
          // The signed URL is still valid (tokens live ~40 min), so reload
          // the SAME source in place and seek back instead of yanking the
          // user to a different server — vid3rb's "keeps loading" symptom.
          // HLS gets the same courtesy: the 15s watchdog used to fire while
          // hls.js was still inside its own frag retry budget (30s timeout ×
          // 5 retries), so one transient CDN drop yanked the server. Kick
          // the loader and nudge past a possible buffer gap instead.
          // Repeated mid-stream stalls = the link can't sustain this bitrate.
          // In-place reloads can't fix that; a lower quality can.
          if (isBufferingMidStream && ++totalMidStreamStalls >= 3 && stepDownQuality()) {
            advanced = true;
            return;
          }
          if (isBufferingMidStream && inPlaceRecoveries < MAX_INPLACE_RECOVERIES) {
            inPlaceRecoveries++;
            const pos = v.currentTime;
            if (resolvedType === "hls" && hlsRef.current) {
              console.warn(`[player] mid-stream HLS stall ${elapsed}ms — flush + reload #${inPlaceRecoveries} @ ${pos.toFixed(1)}s`);
              // A bare startLoad() resumes from hls.js's internal load pointer
              // and will NOT abort a fragment request that's hung inside its
              // 30s fragLoadTimeOut — so the stream stays frozen. stopLoad()
              // cancels the stuck request, then startLoad(pos) forces a fresh
              // fetch of the fragment at the playhead. This is the documented
              // recovery for a wedged mid-stream HLS load.
              const nudged = pos + 0.1;
              try { hlsRef.current.stopLoad(); } catch {}
              // Tiny forward seek jumps Chromium over a sub-100ms buffer
              // hole hls.js's gap controller occasionally leaves behind.
              try { v.currentTime = nudged; } catch {}
              try { hlsRef.current.startLoad(nudged); } catch {}
              v.play().catch(() => {});
            } else {
              console.warn(`[player] mid-stream stall ${elapsed}ms — in-place reload #${inPlaceRecoveries} @ ${pos.toFixed(1)}s`);
              try {
                v.load();
                let resumed = false;
                const resume = () => {
                  if (resumed) return;
                  resumed = true;
                  try {
                    // Always restore the position. The old guard skipped the
                    // seek when duration was still unknown at loadedmetadata,
                    // so the reload restarted the episode from 0 — literally
                    // "refreshing completely". The browser clamps if needed.
                    if (pos > 0) v.currentTime = pos;
                    if (!userPausedRef.current && !partyHoldPlaybackRef.current) v.play().catch(() => {});
                  } catch {}
                };
                v.addEventListener("loadedmetadata", resume, { once: true, signal: recoveryController.signal });
                v.addEventListener("loadeddata", resume, { once: true, signal: recoveryController.signal });
              } catch {}
            }
            lastTimeUpdate = Date.now();
            return;
          }
          advanced = true;
          console.warn(`[player] Stalled for ${elapsed}ms (initial=${isInitialLoading}) — advancing to next server`);
          advanceToNext();
        }
      } else {
        lastTime = v.currentTime;
        lastTimeUpdate = now;
        if (++healthyTicks >= 30) {
          healthyTicks = 0;
          inPlaceRecoveries = 0;
          totalMidStreamStalls = 0;
        }
      }
    };

    const onPlaying = () => {
      startupReleased = true;
      played = true;
      if (!firstFrameAt) firstFrameAt = Date.now();
      hasPlayedRef.current = true;
      autoSwitchCountRef.current = 0;
      recoveryRoundRef.current = 0;
      lastTime = v.currentTime;
      lastTimeUpdate = Date.now();
      // Heal a mute/drift the element picked up mid-stream (anything other
      // than the user's own controls) and leave a log so a stuck mute is
      // diagnosable from the console instead of "the sound died".
      const before = `${v.muted ? "muted" : "unmuted"}@${v.volume.toFixed(2)}`;
      if (applyAudioIntent(v, userAudioIntentRef.current)) {
        console.warn(`[player] audio drift corrected: ${before} → ${v.muted ? "muted" : "unmuted"}@${v.volume.toFixed(2)}`);
      }
    };

    const onTimeUpdate = () => {
      if (v.currentTime !== lastTime) {
        lastTime = v.currentTime;
        lastTimeUpdate = Date.now();
      }
    };

    const onProgress = () => {
      if (!played) {
        lastTimeUpdate = Date.now();
      }
      maybeStartPlayback();
    };

    // Fast recovery for chunk drops — the `stalled` event fires when the
    // browser can't download data quickly enough (unlike the 15s stall
    // timer which is the last resort). This catches transient CDN drops.
    const onStalled = () => {
      console.warn("[player] video stalled — chunk drop detected, attempting recovery");
      // Only auto-resume a stall the user didn't cause. A deliberate pause also
      // aborts the in-flight media fetch → fires `stalled`; without this guard
      // the recovery re-plays the video the instant the user pauses it.
      if (!played) maybeStartPlayback();
      else if (v.paused && !userPausedRef.current && !partyHoldPlaybackRef.current) {
        v.play().catch(() => {});
      }
    };

    v.addEventListener("playing", onPlaying);
    v.addEventListener("timeupdate", onTimeUpdate);
    v.addEventListener("progress", onProgress);
    v.addEventListener("canplay", maybeStartPlayback);
    v.addEventListener("loadeddata", maybeStartPlayback);
    v.addEventListener("stalled", onStalled);
    v.addEventListener("seeking", onSeeking);
    const onMetaRuntime = () => {
      if (raId && Number.isFinite(v.duration) && v.duration > 60) void window.pantoufa?.readAheadRuntime?.(raId, v.duration);
    };
    v.addEventListener("loadedmetadata", onMetaRuntime);

    const interval = setInterval(checkStall, 1000);

    if (resolvedType === "hls" && Hls.isSupported()) {
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startLevel: -1,
        backBufferLength: 90,
        // These rehoster HLS packagers (streamruby .urlset etc.) leave small
        // gaps at fragment boundaries. hls.js's default 0.1s hole tolerance
        // freezes the playhead AT the gap even though buffered data sits right
        // past it — the "plays the initial burst then freezes in place" stall,
        // which otherwise sits frozen until the 15s app watchdog. Widen the
        // jump and give the nudge more tries so hls.js steps over the hole
        // itself, instantly, instead of stalling.
        maxBufferHole: 0.5,
        nudgeOffset: 0.2,
        nudgeMaxRetry: 6,
        // Bigger forward cushion to mask the throttled anime3rb/vid3rb CDN —
        // accumulate surplus during the throttled download so a delayed or
        // dropped fragment never surfaces as a mid-stream stall. (Mirrors the
        // mobile expo-video 300s forward-buffer change.)
        maxBufferLength: STREAM_BUFFER_POLICY.preferredForwardBufferSeconds,
        maxMaxBufferLength: Math.max(600, STREAM_BUFFER_POLICY.preferredForwardBufferSeconds),
        // Mobile uses maxBufferBytes=0 + prioritizeTimeOverSizeThreshold. hls.js
        // has no zero-as-unlimited mode, so use its largest safe numeric budget
        // and let the 300-second time target control the forward buffer.
        maxBufferSize: Number.MAX_SAFE_INTEGER,
        // Generous timeouts.
        manifestLoadingTimeOut: 20000,
        manifestLoadingMaxRetry: 3,
        manifestLoadingRetryDelay: 1500,
        levelLoadingTimeOut: 20000,
        levelLoadingMaxRetry: 3,
        levelLoadingRetryDelay: 1500,
        // Bumped fragment retries — transient CDN errors are common.
        // Timeout MUST stay under the 15s stall watchdog: at 30s a wedged
        // fragment froze playback (buffer drained) for 15s+ before hls.js
        // even retried it, and the watchdog's recovery fired first against a
        // still-in-flight request. 12s lets hls.js abandon + retry a stuck
        // frag before the buffer runs dry, and 5 retries still tolerate a
        // flaky CDN.
        fragLoadingTimeOut: 12000,
        fragLoadingMaxRetry: 5,
        fragLoadingRetryDelay: 2000,
        // Slow-connection ABR: seed with the bandwidth measured on the LAST
        // stream (default estimate over-picks on slow links → long initial
        // buffer), start loading before the play click, and demand real
        // headroom (2× instead of the default 1.4×) before switching up so a
        // marginal link doesn't oscillate into a rebuffer.
        abrEwmaDefaultEstimate: lastBandwidthEstimate || 500000,
        abrBandWidthFactor: 0.8,
        abrBandWidthUpFactor: 0.5,
        startFragPrefetch: true,
        // Direct-play like mobile: hls.js fetches the raw CDN URL and the
        // main-process onBeforeSendHeaders stamps the canonical Referer/Origin.
        // withCredentials stays false so the CDN's wildcard CORS is accepted.
        xhrSetup: (xhr) => { xhr.withCredentials = false; },
      });
      let recoveryUsed = false;
      let mediaRecoveryCount = 0;
      // Tell main which embed mirror minted this stream's token — streamwish
      // rotates mirrors and its CDN whitelists that mirror's Referer.
      window.pantoufa?.setVideoReferer?.(resolvedEmbed || null);
      // Switch transport once before re-extracting, keeping the playhead when
      // a direct CDN request fails during playback (DNS / Referer / CORS).
      let usingDirect = true;
      let directFallbackUsed = false;
      const fallbackToProxy = (): boolean => {
        if (directFallbackUsed || !usingDirect) return false;
        directFallbackUsed = true;
        usingDirect = false;
        const position = v.currentTime;
        console.warn("[player] direct HLS failed — retrying via proxy");
        played = false;
        startupReleased = false;
        lastBufferedEnd = 0;
        loadStartedAt = Date.now();
        lastBufferGrowthAt = Date.now();
        lastTimeUpdate = Date.now();
        try { hls.stopLoad(); } catch {}
        // Manifest parsing autostarts from config; an early startLoad alone loses the seek.
        hls.config.startPosition = position > 0 ? position : -1;
        try { hls.loadSource(proxied); } catch {}
        try { hls.startLoad(hls.config.startPosition); } catch {}
        return true;
      };
      transportFallbackRef.current = fallbackToProxy;
      hls.loadSource(resolvedUrl);
      hls.attachMedia(v);
      hls.on(Hls.Events.FRAG_LOADED, () => {
        if (!played) lastTimeUpdate = Date.now();
        if (hls.bandwidthEstimate > 0) lastBandwidthEstimate = hls.bandwidthEstimate;
        maybeStartPlayback();
      });
      hls.on(Hls.Events.LEVEL_LOADED, () => { if (!played) lastTimeUpdate = Date.now(); });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { if (!played) lastTimeUpdate = Date.now(); maybeStartPlayback(); });
      hls.on(Hls.Events.ERROR, (_e, data) => {
        // hls.js owns non-fatal retries and their backoff. Restarting its
        // loader here cancels that recovery and can hammer a throttled CDN.
        if (!data.fatal) {
          // If the response carries a 401/403/410 status, the token is
          // expired regardless of whether hls.js considers it fatal.
          // Skip the recovery loop — retrying a dead URL wastes ~22s.
          const nfStatus = (data.response as any)?.code;
          if (nfStatus === 410 || nfStatus === 403 || nfStatus === 401) {
            if (fallbackToProxy()) return;
            triggerReextract(`HLS auth error ${nfStatus} (non-fatal)`);
            return;
          }
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            const status = data.response?.code || 0;
            if (!played && status === 0 && fallbackToProxy()) return;
          }
          return;
        }

        // Fatal from here on.

        // Proxy returned 410/403/401 → signed URL expired or rejected.
        const status = (data.response as any)?.code;
        if (status === 410 || status === 403 || status === 401) {
          if (fallbackToProxy()) return;
          triggerReextract(`HLS auth error ${status}`);
          return;
        }

        // Media errors — fragment parsing, decode failures. Recover up to 3x.
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          mediaRecoveryCount++;
          if (mediaRecoveryCount <= 3) {
            console.warn(`[player] media error (${data.details}), recoverMediaError #${mediaRecoveryCount}`);
            // "Failed to send audio packet for decoding" recurring across
            // recoveries = audio-codec mismatch in the init segment (HE-AAC
            // declared as AAC-LC etc. — common on these rehoster HLS packagers,
            // e.g. streamruby .urlset). recoverMediaError alone re-appends the
            // same broken track, so on the 2nd+ attempt swap the audio codec
            // first (the documented hls.js recipe for this exact symptom).
            if (mediaRecoveryCount >= 2) hls.swapAudioCodec();
            hls.recoverMediaError();
            return;
          }
          // Media recovery genuinely exhausted — a fresh signed token can't fix
          // undecodable content, so re-extracting is pure wasted time for
          // decode-class failures. Advance straight to the next server.
          advanced = true; advanceToNext();
          return;
        }

        // Network errors — manifest/level load timeouts. Recover up to 2x.
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
          if (fallbackToProxy()) return;
          if (!recoveryUsed) {
            recoveryUsed = true;
            console.warn("[player] HLS fatal network, startLoad attempt", data.details);
            try { hls.startLoad(); } catch { advanced = true; advanceToNext(); }
            return;
          }
        }

        // All recoveries exhausted. Re-extract once before advancing.
        if (!reextractUsedRef.current) {
          triggerReextract("HLS all recoveries exhausted");
        } else {
          advanced = true; advanceToNext();
        }
      });
      hlsRef.current = hls;
    } else {
      // Known progressive providers start with native Range streaming. The
      // proxy now streams too, and is the fallback for blocked DNS/transport;
      // other providers start there for its Referer strategies and cookies.
      const isLocalFile = resolvedUrl.startsWith("pantoufa-file:");
      const playsDirect = isLocalFile || /mp4upload|videa\.hu|vidvaita|vidit|vid3rb\.com/i.test(resolvedUrl);
      if (!playsDirect || isLocalFile) {
        v.src = playsDirect ? resolvedUrl : proxied;
      } else {
        // Transport ladder: read-ahead proxy (minutes of cushion) → the CDN
        // URL directly (Chromium's ~20s buffer) → the main-process proxy (for
        // blocked DNS/transport). Each failure steps down once, keeping the
        // playhead. A token the CDN rejected skips straight to re-extraction:
        // a dead URL fails the same way on every transport.
        const ladder: { label: string; src: string }[] = [
          { label: "direct CDN", src: resolvedUrl },
          { label: "proxy", src: proxied },
        ];
        let step = -1;
        const switchTo = (next: { label: string; src: string }) => {
          const position = v.currentTime || stepDownSeekRef.current;
          console.warn(`[player] progressive transport failed — retrying via ${next.label}`);
          played = false;
          startupReleased = false;
          lastBufferedEnd = 0;
          loadStartedAt = lastTimeUpdate = lastBufferGrowthAt = Date.now();
          const resume = () => {
            if (position > 0) v.currentTime = position;
            if (!userPausedRef.current && !partyHoldPlaybackRef.current) v.play().catch(() => {});
          };
          v.addEventListener("loadedmetadata", resume, { once: true, signal: recoveryController.signal });
          v.src = next.src;
        };
        transportFallbackRef.current = () => {
          if (raStats && [401, 403, 404, 410].includes(raStats.fatal)) return false;
          if (step + 1 >= ladder.length) return false;
          step += 1;
          if (raId) { void window.pantoufa?.readAheadClose?.(raId); raId = null; raStats = null; setPlayingStream(null); }
          switchTo(ladder[step]);
          return true;
        };
        const open = window.pantoufa?.readAheadOpen;
        const runtime = Number.isFinite(v.duration) && v.duration > 60 ? v.duration : undefined;
        if (!open) {
          step = 0;
          v.src = resolvedUrl;
        } else {
          open(resolvedUrl, runtime).then((r) => {
            if (recoveryController.signal.aborted) { if (r) void window.pantoufa?.readAheadClose?.(r.id); return; }
            if (step >= 0) return; // a fallback already took over
            if (r?.src) {
              raId = r.id;
              setPlayingStream(currentServer()?.iframeUrl || null);
              console.info(`[player] read-ahead proxy for ${new URL(resolvedUrl).host}`);
              v.src = r.src;
            } else {
              step = 0;
              v.src = resolvedUrl;
            }
          }).catch(() => {
            if (recoveryController.signal.aborted || step >= 0) return;
            step = 0;
            v.src = resolvedUrl;
          });
        }
      }
    }

    return () => {
      clearInterval(interval);
      recoveryController.abort();
      transportFallbackRef.current = null;
      window.pantoufa?.setVideoReferer?.(null);
      v.removeEventListener("playing", onPlaying);
      v.removeEventListener("timeupdate", onTimeUpdate);
      v.removeEventListener("progress", onProgress);
      v.removeEventListener("canplay", maybeStartPlayback);
      v.removeEventListener("loadeddata", maybeStartPlayback);
      v.removeEventListener("stalled", onStalled);
      v.removeEventListener("seeking", onSeeking);
      v.removeEventListener("loadedmetadata", onMetaRuntime);
      if (raId) { void window.pantoufa?.readAheadClose?.(raId); raId = null; setPlayingStream(null); }
      // Chromium does NOT pause a media element just because React detached
      // it from the DOM — a direct-src <video> (vid3rb/videa/mp4upload, the
      // top-ranked providers) keeps playing audio in the background after the
      // user leaves the page. Explicitly silence it. hls.destroy() handles the
      // MediaSource detach + object-URL revocation for the HLS path itself;
      // removeAttribute("src") (not src="") avoids load() re-fetching the page.
      try { v.pause(); } catch {}
      if (hlsRef.current) { hlsRef.current.destroy(); hlsRef.current = null; }
      try { v.removeAttribute("src"); v.load(); } catch {}
    };
  }, [resolvedUrl, resolvedType, resolvedEmbed, advanceToNext, stepDownQuality, activateServer]);

  // Resume position — wait for metadata before seeking.
  useEffect(() => {
    if (!episodeUrl || !videoRef.current || !resolvedUrl) return;
    const v = videoRef.current;
    let cancelled = false;

    const doSeek = () => {
      if (cancelled) return;
      // A quality step-down carries the exact in-session position — prefer it
      // over saved progress (which only lands every 10s).
      const stepDownPos = stepDownSeekRef.current;
      stepDownSeekRef.current = 0;
      // A shared moment opens at its timestamp (until playback really started).
      const momentMs = momentSec != null && momentSec > 0 && !hasPlayedRef.current ? momentSec * 1000 : 0;
      getProgress(episodeUrl).then((p) => {
        if (cancelled || !v) return;
        const savedMs = p && p.positionMs >= 5000 ? p.positionMs : 0;
        const targetMs = stepDownPos > 0 ? stepDownPos * 1000 : momentMs > 0 ? momentMs : savedMs;
        if (targetMs <= 0) return;
        const target = targetMs / 1000;
        // Only seek if metadata is available and the target is valid.
        if (v.duration > 0 && target < v.duration) {
          try { v.currentTime = target; } catch {}
        } else {
          // Retry after metadata loads.
          const onMeta = () => {
            try {
              if (v.duration > 0 && target < v.duration) v.currentTime = target;
            } catch {}
            v.removeEventListener("loadedmetadata", onMeta);
          };
          v.addEventListener("loadedmetadata", onMeta, { once: true });
        }
      }).catch(() => {});
    };

    if (v.duration > 0) {
      doSeek();
    } else {
      v.addEventListener("loadedmetadata", doSeek, { once: true });
    }

    return () => { cancelled = true; };
  }, [episodeUrl, resolvedUrl]);

  // Wire video element ↔ custom-player React state
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    const onPlay = () => setIsPlaying(true);
    const onPause = () => setIsPlaying(false);
    const syncBuffered = () => {
      try {
        if (v.buffered.length > 0) setBuffered(v.buffered.end(v.buffered.length - 1));
      } catch {}
    };
    // Refresh the buffered bar on timeupdate too: hls.js appends fragments via
    // MSE/SourceBuffer, so the media element's `progress` event stops firing
    // after the initial network burst and the grey bar freezes in place even
    // though the buffer keeps growing. `timeupdate` fires continuously during
    // playback, so reading v.buffered there keeps the bar live for HLS + MP4.
    const onTime = () => { setCurrentTime(v.currentTime); syncBuffered(); };
    const onDur = () => setDuration(v.duration || 0);
    const onProg = syncBuffered;
    const onVol = () => { setVolume(v.volume); setMuted(v.muted); };
    const onRate = () => setPlaybackRate(v.playbackRate);
    const onWaiting = () => setIsBuffering(true);
    const onFlowing = () => setIsBuffering(false);
    const onMeta = () => setVideoHeight(v.videoHeight || 0);
    setIsBuffering(false);
    v.addEventListener("waiting", onWaiting);
    v.addEventListener("playing", onFlowing);
    v.addEventListener("canplay", onFlowing);
    v.addEventListener("seeked", onFlowing);
    v.addEventListener("emptied", onFlowing);
    v.addEventListener("loadedmetadata", onMeta);
    v.addEventListener("resize", onMeta);
    v.addEventListener("play", onPlay);
    v.addEventListener("pause", onPause);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("durationchange", onDur);
    v.addEventListener("progress", onProg);
    v.addEventListener("volumechange", onVol);
    v.addEventListener("ratechange", onRate);
    return () => {
      v.removeEventListener("play", onPlay);
      v.removeEventListener("pause", onPause);
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("durationchange", onDur);
      v.removeEventListener("progress", onProg);
      v.removeEventListener("volumechange", onVol);
      v.removeEventListener("ratechange", onRate);
      v.removeEventListener("waiting", onWaiting);
      v.removeEventListener("playing", onFlowing);
      v.removeEventListener("canplay", onFlowing);
      v.removeEventListener("seeked", onFlowing);
      v.removeEventListener("emptied", onFlowing);
      v.removeEventListener("loadedmetadata", onMeta);
      v.removeEventListener("resize", onMeta);
    };
  }, [resolved]);

  // Marks the completion badge once per episode when the LAST episode crosses
  // the 80% watched bar — so it flips without a detail-page revisit.
  const completionMarkedRef = useRef(false);
  useEffect(() => { completionMarkedRef.current = false; }, [episodeUrl]);

  // Save progress every 10s (and at unmount).
  useEffect(() => {
    if (!videoRef.current || !episodeUrl) return;
    const v = videoRef.current;
    let last = 0;
    const onTime = () => {
      const now = Date.now();
      // Mark the anime caught-up/finished the moment this episode crosses the
      // 80% watched threshold (same bar history uses). If it's the latest
      // available episode, the poster badge flips immediately instead of
      // waiting for the user to reopen the detail page. recordEpisodeWatched is
      // a no-op unless a completion record exists and this is the last episode.
      if (!completionMarkedRef.current && isFinite(v.duration) && v.duration > 0 && v.currentTime / v.duration >= 0.8) {
        completionMarkedRef.current = true;
        recordEpisodeWatched({
          animeHref: resolvedAnimeHref || animeParam || "",
          animeTitle: meta.animeTitle || animeTitleFromDetail,
          epNum: currentEpNumber ?? null,
        }).catch(() => {});
      }
      if (now - last < 10000) return;
      last = now;
      saveNow();
    };
    const saveNow = () => {
      if (!isFinite(v.duration) || v.duration <= 0 || v.currentTime <= 0) return;
      saveProgress({
        episodeHref: episodeUrl,
        episodeTitle: meta.episodeTitle || `${t.episode}`,
        animeTitle: meta.animeTitle || animeTitleFromDetail,
        animeHref: animeParam || "",
        image: imgParam || posterFromDetail || "",
        positionMs: Math.floor(v.currentTime * 1000),
        durationMs: Math.floor(v.duration * 1000),
        url4up: up4Param || undefined,
        epNum: currentEpNumber ?? undefined,
      }).catch(() => {});
    };
    // Pausing, closing the window, or navigating away must not lose the last
    // <10s of position the throttled saver hasn't written yet.
    const onPause = () => { last = Date.now(); saveNow(); };
    window.addEventListener("beforeunload", saveNow);
    v.addEventListener("timeupdate", onTime);
    v.addEventListener("pause", onPause);
    return () => {
      v.removeEventListener("timeupdate", onTime);
      v.removeEventListener("pause", onPause);
      window.removeEventListener("beforeunload", saveNow);
      saveNow();
    };
  }, [episodeUrl, meta, up4Param, resolved, animeParam, imgParam, posterFromDetail, animeTitleFromDetail, resolvedAnimeHref, currentEpNumber]);

  // Iframe embeds never report a position, so the timeupdate saver above never
  // fires for them and those servers never reached Continue Watching. Register
  // the episode once the embed has had time to start playing — an existing
  // saved position is never overwritten.
  const iframeSavedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!episodeUrl) return;
    if (resolved?.type !== "iframe" && resolved?.type !== "dailymotion") return;
    if (iframeSavedRef.current === episodeUrl) return;
    iframeSavedRef.current = episodeUrl;
    const timer = window.setTimeout(async () => {
      const existing = await getProgress(episodeUrl).catch(() => null);
      if (existing && existing.positionMs > 0) return;
      saveProgress({
        episodeHref: episodeUrl,
        episodeTitle: meta.episodeTitle || t.episode,
        animeTitle: meta.animeTitle || animeTitleFromDetail,
        animeHref: animeParam || "",
        image: imgParam || posterFromDetail || "",
        positionMs: 0,
        durationMs: 0,
        url4up: up4Param || undefined,
        epNum: currentEpNumber ?? undefined,
      }).catch(() => {});
    }, 10000);
    return () => window.clearTimeout(timer);
  }, [episodeUrl, resolved?.type, meta, animeParam, imgParam, posterFromDetail, animeTitleFromDetail, up4Param, currentEpNumber]);

  // Auto-hide controls
  const scheduleHide = useCallback(() => {
    if (hideTimer.current) clearTimeout(hideTimer.current);
    hideTimer.current = setTimeout(() => {
      if (holdControlsRef.current) return;
      setControlsVisible(false);
    }, 3500);
  }, []);
  // Surface the skip-intro pill and (re)start its independent auto-fade timer.
  // Called when the eligible window opens and on any mouse move / key activity.
  const bumpSkipIntro = useCallback(() => {
    setSkipIntroVisible(true);
    if (skipHideTimer.current) clearTimeout(skipHideTimer.current);
    skipHideTimer.current = setTimeout(() => setSkipIntroVisible(false), SKIP_PILL_VISIBLE_MS);
  }, []);
  const showControls = useCallback(() => {
    setControlsVisible(true);
    scheduleHide();
    bumpSkipIntro();
  }, [scheduleHide, bumpSkipIntro]);
  useEffect(() => { scheduleHide(); return () => { if (hideTimer.current) clearTimeout(hideTimer.current); if (skipHideTimer.current) clearTimeout(skipHideTimer.current); }; }, [scheduleHide]);

  // Fullscreen tracking — DOM event for our custom video player,
  // IPC for iframe-embed players (streamwish, mp4upload, etc.) where
  // the fullscreen request originates from a cross-origin iframe
  // that the parent document can't observe directly.
  useEffect(() => {
    const onFs = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", onFs);
    const unsub = window.pantoufa.onFullscreenChanged((fs) => setIsFullscreen(fs));
    return () => {
      document.removeEventListener("fullscreenchange", onFs);
      unsub();
    };
  }, []);

  // Prev/next episode derivation — match by normalized href OR episode
  // number (URL encoding differences shouldn't break navigation).
  const { prev, next } = useMemo(() => {
    if (siblings.length === 0) return { prev: null as Episode | null, next: null as Episode | null };
    const norm = (u: string) => {
      if (!u) return "";
      try { return decodeURIComponent(u).replace(/\/+$/, ""); }
      catch { return u.replace(/\/+$/, ""); }
    };
    const byNum = [...siblings].sort((a, b) => (a.number ?? 0) - (b.number ?? 0));
    const needle = norm(episodeUrl);
    let idx = byNum.findIndex((e) => norm(e.href || "") === needle);
    if (idx === -1) {
      // Number fallback: witanime /watch/<slug>/<n>, anime4up …الحلقة-N, or the
      // ?ep= the opener passed (the old الحلقة-only match missed witanime).
      const num = extractEpisodeNumber(episodeUrl) ?? (Number.isFinite(epParam) && epParam > 0 ? epParam : null);
      if (num != null) idx = byNum.findIndex((e) => e.number === num);
    }
    if (idx === -1) return { prev: null, next: null };
    return {
      prev: idx > 0 ? byNum[idx - 1] : null,
      next: idx + 1 < byNum.length ? byNum[idx + 1] : null,
    };
  }, [siblings, episodeUrl, epParam]);

  const navTo = useCallback((ep: Episode, auto = false) => {
    if (partyClientRef.current) return; // host drives episode changes in a party
    if (!ep.href) return;
    // Match the anime4up sibling by episode number. Do NOT try to derive
    // the URL by slug-swapping from the current up4Param: witanime and
    // anime4up use different episode slugs, so that yields a 404 that
    // then poisons enrichment. If there's no number match here the
    // destination page re-resolves it from up4Siblings on its own.
    const matching4 = up4Siblings.find((u) => u.number === ep.number)?.href ?? null;
    const p = new URLSearchParams();
    if (matching4) p.set("up4", matching4);
    if (ep.screenshot) p.set("img", ep.screenshot);
    if (animeParam) p.set("anime", animeParam);
    const title = titleParam || meta.animeTitle || animeTitleFromDetail;
    if (title) p.set("title", title);
    if (ep.number != null) p.set("ep", String(ep.number));
    // Autoplay hop: play the next episode straight away instead of landing on
    // the click-to-start gate (same convention as mobile's auto="1").
    if (auto) p.set("auto", "1");
    const qs = p.toString();
    navigate(`/watch/${encodeURIComponent(ep.href)}${qs ? `?${qs}` : ""}`);
  }, [up4Siblings, animeParam, titleParam, meta.animeTitle, animeTitleFromDetail, navigate]);

  /* ── AniSkip OP/ED (mobile parity) ──
     Fetch per-episode intervals once the title/slug is known, then watch the
     playhead. Manual mode shows the Skip Intro/Outro pill; auto mode seeks.
     Only direct playback exposes a clock — a cross-origin embed can't be
     observed or seeked, so embeds keep the plain heuristic affordance. */
  useEffect(() => {
    if (!episodeUrl) return;
    const resolvedTitle = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle;
    if (!resolvedTitle && !resolvedAnimeHref) return;
    let cancelled = false;
    getEpisodeSkipTimes({
      title: resolvedTitle,
      episodeNumber: currentEpNumber,
      slugOrUrl: animeParam || resolvedAnimeHref || episodeUrl,
      durationSeconds: duration,
    }).then((res) => {
      if (!cancelled && res?.found) setSkipTimes(res);
    }).catch(() => {});
    return () => { cancelled = true; };
    // `duration` intentionally not a dep: it flips 0 → real once playback
    // starts and must not re-trigger the lookup.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episodeUrl, currentEpNumber, titleParam, meta.animeTitle, animeTitleFromDetail, slugTitle, animeParam, resolvedAnimeHref]);

  const skipActiveInterval = useCallback((active: ActiveSkip) => {
    if (partyClientRef.current) return;
    const v = videoRef.current; if (!v) return;
    v.currentTime = v.duration ? Math.min(active.interval.endTime, v.duration) : active.interval.endTime;
    setHudToast(active.type === "op" ? t.introSkipped : t.outroSkipped);
    setActiveSkip(null);
  }, []);

  useEffect(() => {
    if (!skipTimes?.found) { setActiveSkip(null); return; }
    if (resolved?.type === "iframe" || resolved?.type === "dailymotion") { setActiveSkip(null); return; }
    const check = () => {
      const v = videoRef.current; if (!v) return;
      const cur = v.currentTime || 0;
      if (cur <= 0) return;
      const currentActive = activeSkipInterval(cur, skipTimes);
      if (currentActive) {
        if (autoSkipIntroRef.current) {
          if (!skippedIntervalsRef.current.has(currentActive.type)) {
            skippedIntervalsRef.current.add(currentActive.type);
            skipActiveInterval(currentActive);
          }
        } else {
          setActiveSkip((prev) => (prev?.type === currentActive.type ? prev : currentActive));
        }
      } else {
        setActiveSkip((prev) => (prev ? null : prev));
      }
    };
    check();
    const timer = window.setInterval(check, 500);
    return () => window.clearInterval(timer);
  }, [skipTimes, resolved?.type, skipActiveInterval]);

  /* ── Autoplay next episode (countdown card, gated by Settings) ── */
  useEffect(() => { nextEpisodeRef.current = next; }, [next]);
  // Near-end watcher — direct playback only (embeds can't report `ended`).
  useEffect(() => {
    if (!resolvedUrl || resolved?.type === "iframe" || resolved?.type === "dailymotion") return;
    const v = videoRef.current; if (!v) return;
    const check = () => {
      if (autoAdvancedRef.current || partyClientRef.current) return;
      if (!autoplayNextRef.current || !nextEpisodeRef.current?.href) return;
      const d = v.duration;
      const nearEnd = (isFinite(d) && d > 0 && d - v.currentTime <= 10) || v.ended;
      if (!nearEnd) return;
      autoAdvancedRef.current = true;
      setNextCountdown(NEXT_EPISODE_COUNTDOWN_SECONDS);
    };
    v.addEventListener("timeupdate", check);
    v.addEventListener("ended", check);
    return () => {
      v.removeEventListener("timeupdate", check);
      v.removeEventListener("ended", check);
    };
  }, [resolvedUrl, resolved?.type, episodeUrl]);

  // Tick the countdown; zero navigates via navTo(auto). Watch-now / cancel
  // clear the state while autoAdvancedRef stays burned for this episode.
  useEffect(() => {
    if (nextCountdown == null) return;
    if (nextCountdown <= 0) {
      setNextCountdown(null);
      // A sleep timer / manual pause that landed during the countdown wins.
      if (!userPausedRef.current && !partyClientRef.current) {
        const ep = nextEpisodeRef.current;
        if (ep?.href) goNextRef.current(true);
      }
      return;
    }
    const timer = window.setTimeout(() => setNextCountdown((n) => (n == null ? null : n - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [nextCountdown, navTo]);

  /* ── Sleep timer ── */
  const cycleSleepTimer = useCallback(() => {
    const nextPreset = nextSleepPreset(sleepPreset);
    if (nextPreset == null) {
      setSleepPreset(null);
      setSleepEndsAt(null);
      setHudToast(t.sleepTimerOff);
    } else {
      setSleepPreset(nextPreset);
      setSleepEndsAt(Date.now() + nextPreset * 60_000);
      setSleepMinutes(nextPreset);
      setHudToast(t.sleepTimerOn(nextPreset));
    }
  }, [sleepPreset]);

  useEffect(() => {
    if (sleepEndsAt == null) return;
    const fire = () => {
      const v = videoRef.current;
      if (v) {
        userPausedRef.current = true;
        try { v.pause(); } catch {}
      } else {
        // ponytail: cross-origin embeds can't be paused from the renderer —
        // mute the window as the best available "stop". Add an iframe pause
        // IPC if stopping embed audio ever matters.
        setMutedSafe(true);
      }
      setSleepPreset(null);
      setSleepEndsAt(null);
      setHudToast(t.sleepTimerEnded);
    };
    const delay = sleepEndsAt - Date.now();
    if (delay <= 0) { fire(); return; }
    const timeout = window.setTimeout(fire, delay);
    const labelTimer = window.setInterval(
      () => setSleepMinutes(sleepMinutesLeft(sleepEndsAt, Date.now())),
      30_000,
    );
    return () => { window.clearTimeout(timeout); window.clearInterval(labelTimer); };
  }, [sleepEndsAt]);

  /* ── Picture-in-Picture (custom <video> only; embeds have their own) ── */
  const togglePip = useCallback(() => {
    const v = videoRef.current; if (!v) return;
    if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {});
    else v.requestPictureInPicture?.().catch(() => {});
  }, []);
  useEffect(() => {
    const v = videoRef.current; if (!v) return;
    const onEnter = () => setIsPip(true);
    const onLeave = () => setIsPip(false);
    v.addEventListener("enterpictureinpicture", onEnter);
    v.addEventListener("leavepictureinpicture", onLeave);
    return () => {
      v.removeEventListener("enterpictureinpicture", onEnter);
      v.removeEventListener("leavepictureinpicture", onLeave);
    };
  }, [resolvedUrl]);

  /* ── رفيق الأنمي — season-aware identity for the companion ── */
  const companionCtx = useMemo(() => {
    const parentHref = animeParam || resolvedAnimeHref || "";
    const base = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle || "";
    const seasonFromTitle = seasonNum(base);
    const seasonFromHref = seasonNum(parentHref) || (episodeUrl ? seasonNum(episodeUrl) : 0);
    // Only append a season when the title doesn't carry one and the URL slug
    // proves it; never invent one.
    const title = seasonFromTitle === 0 && seasonFromHref > 0
      ? `${base} (الموسم ${seasonFromHref})`
      : base;
    const alt = slugToTitle(parentHref);
    const altTitle = alt && alt.toLowerCase() !== base.toLowerCase() ? alt : "";
    return { title, season: seasonFromTitle || seasonFromHref || 0, altTitle };
  }, [animeParam, resolvedAnimeHref, titleParam, meta.animeTitle, animeTitleFromDetail, slugTitle, episodeUrl]);


  /* ── Fan features (mobile 4.1 parity) ─────────────────────────────────── */
  const fanTitle = titleParam || meta.animeTitle || animeTitleFromDetail || slugTitle || "";
  const fanAnimeHref = animeParam || resolvedAnimeHref || "";

  // ── Crowd server-health attempts ──
  // One attempt = one report: ok (with time from pick to the clock really
  // advancing) or fail (the walk marked it broken). Embeds expose no clock,
  // so iframe playback is never reported either way.
  const attemptRef = useRef<{ id: string; source?: string; provider?: string; t0: number; done: boolean; n: number } | null>(null);
  const finishAttempt = useCallback((ok: boolean) => {
    const a = attemptRef.current;
    if (!a || a.done) return;
    a.done = true;
    reportServerResult({ attemptId: `${a.id}#${a.n}`, source: a.source, provider: a.provider, ok, startMs: ok ? Date.now() - a.t0 : null });
  }, []);
  finishAttemptRef.current = finishAttempt;
  const activeForHealth = activeIdx !== null ? sortedServers[activeIdx] : null;
  const activeHealthUrl = activeForHealth?.iframeUrl || "";
  useEffect(() => {
    if (!userActivated || !activeForHealth || isOffline || activeForHealth.provider === "local") return;
    const id = `${episodeUrl}|${activeHealthUrl}`;
    const cur = attemptRef.current;
    if (cur?.id === id) {
      if (cur.done) attemptRef.current = { ...cur, t0: Date.now(), done: false, n: cur.n + 1 };
      return;
    }
    attemptRef.current = { id, source: activeForHealth.source, provider: activeForHealth.provider, t0: Date.now(), done: false, n: 0 };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userActivated, activeHealthUrl, retryNonce, episodeUrl, isOffline]);
  useEffect(() => {
    // Iframe/Dailymotion fallback: no clock to judge it by — drop the attempt silently.
    if (resolved?.type === "iframe" || resolved?.type === "dailymotion") {
      if (attemptRef.current) attemptRef.current.done = true;
      return;
    }
    if (!resolved || status !== "playing") return;
    let baseline: number | null = null;
    const iv = window.setInterval(() => {
      const a = attemptRef.current;
      const v = videoRef.current;
      if (!a || a.done) { window.clearInterval(iv); return; }
      if (!v || v.paused || v.readyState < 3) return;
      if (baseline == null) { baseline = v.currentTime; return; }
      if (v.currentTime - baseline > 0.3) { finishAttempt(true); window.clearInterval(iv); }
    }, 400);
    return () => window.clearInterval(iv);
  }, [resolved, status, finishAttempt]);
  const fastestServerKey = useMemo(
    () => fastestKey(sortedServers.map((s) => healthKey(s.source, s.provider)), serverHealth),
    [sortedServers, serverHealth],
  );
  const speedHosts = useMemo(() => groupHosts(sortedServers), [sortedServers, speedTick]);
  const healthBadge = (s: ServerWithSource) => {
    const linkTier = serverTier(s, speedHosts.get(groupKey(s)));
    if (linkTier === "slow") {
      return <span className="ms-1.5 rounded-md bg-gold/15 px-1.5 py-px text-[10px] font-bold text-gold">🐢 {t.serverSlowLink}</span>;
    }
    if (linkTier === "great") {
      return <span className="ms-1.5 rounded-md bg-mint/15 px-1.5 py-px text-[10px] font-bold text-mint">⚡ {t.serverFastLink}</span>;
    }
    const key = healthKey(s.source, s.provider);
    const stat = serverHealth.get(key);
    const tier = healthTier(stat);
    if (tier === "unknown") return null;
    if (key === fastestServerKey) {
      return <span className="ms-1.5 rounded-md bg-mint/15 px-1.5 py-px text-[10px] font-bold text-mint">⚡ {t.healthFastest}</span>;
    }
    if (tier === "unstable") {
      return <span className="ms-1.5 rounded-md bg-gold/15 px-1.5 py-px text-[10px] font-bold text-gold">{t.healthUnstable}</span>;
    }
    return <span className="ms-1.5 rounded-md bg-white/[0.08] px-1.5 py-px text-[10px] font-semibold text-white/70">{t.healthWorks(Math.round(successRate(stat) * 100))}</span>;
  };

  // ── Filler awareness (animefillerlist / MAL) ──
  const [fillerKinds, setFillerKinds] = useState<Record<number, EpKind> | null>(null);
  const [skipFillerPref, setSkipFillerPref] = useState(false);
  useEffect(() => { void getSkipFiller().then(setSkipFillerPref); }, []);
  useEffect(() => {
    if (!fanTitle || isOffline) return;
    let alive = true;
    void getFillerData({ title: fanTitle, href: fanAnimeHref }).then((d) => { if (alive) setFillerKinds(d?.kinds ?? null); });
    return () => { alive = false; };
  }, [fanTitle, fanAnimeHref, isOffline]);
  const currentEpKind: EpKind | undefined = fillerKinds && currentEpNumber != null ? fillerKinds[currentEpNumber] : undefined;
  const nextCanonNum = useMemo(
    () => (fillerKinds && currentEpNumber != null ? nextCanonEpisode(fillerKinds, currentEpNumber) : null),
    [fillerKinds, currentEpNumber],
  );
  const siblingByNumber = useCallback(
    (num: number) => siblings.find((e) => e.number === num && e.href) ?? null,
    [siblings],
  );
  // Next episode — in canon-only mode a run of filler episodes is jumped over.
  const goNextEpisode = useCallback((auto: boolean) => {
    if (partyClientRef.current) return;
    if (skipFillerPref && nextCanonNum != null && currentEpNumber != null && nextCanonNum > currentEpNumber + 1) {
      const target = siblingByNumber(nextCanonNum);
      if (target) {
        setHudToast(t.fillerSkippedTo(nextCanonNum));
        navTo(target, auto);
        return;
      }
    }
    const ep = nextEpisodeRef.current;
    if (ep?.href) navTo(ep, auto);
  }, [skipFillerPref, nextCanonNum, currentEpNumber, siblingByNumber, navTo]);
  goNextRef.current = goNextEpisode;
  const skipFillerNow = useCallback(() => {
    if (nextCanonNum == null) return;
    const target = siblingByNumber(nextCanonNum);
    if (target) navTo(target);
    else setHudToast(t.noServers);
  }, [nextCanonNum, siblingByNumber, navTo]);

  // ── "Previously on…" — AI recap offered before playback ──
  const [recapOffer, setRecapOffer] = useState<RecapOffer | null>(null);
  const [recapState, setRecapState] = useState<"idle" | "loading" | "done" | "error">("idle");
  const [recapText, setRecapText] = useState("");
  const [recapError, setRecapError] = useState("");
  const recapGenRef = useRef(0);
  useEffect(() => {
    recapGenRef.current += 1;
    setRecapOffer(null);
    setRecapState("idle");
    setRecapText("");
    setRecapError("");
  }, [episodeUrl]);
  useEffect(() => {
    // Auto-play hops are mid-binge by definition; offline files skip it too.
    if (!episodeUrl || autoStart || isOffline || currentEpNumber == null) return;
    const gen = recapGenRef.current;
    void getRecapOffer({
      animeHref: fanAnimeHref,
      animeTitle: fanTitle || companionCtx.title,
      episodeHref: episodeUrl,
      epNum: currentEpNumber,
    }).then((offer) => {
      if (gen === recapGenRef.current) setRecapOffer((cur) => cur ?? offer);
    });
  }, [episodeUrl, autoStart, isOffline, currentEpNumber, fanAnimeHref, fanTitle, companionCtx.title]);
  const loadRecap = useCallback(async () => {
    if (currentEpNumber == null) return;
    const gen = recapGenRef.current;
    setRecapState("loading");
    setRecapError("");
    const res = await askCompanion({
      mode: "recap",
      animeTitle: companionCtx.title || t.companion,
      epNum: currentEpNumber,
      episodeTitle: meta.episodeTitle || undefined,
      seasonNumber: companionCtx.season || undefined,
      altTitle: companionCtx.altTitle || undefined,
    });
    if (gen !== recapGenRef.current) return; // episode changed mid-flight
    if (res.ok) {
      setRecapText(res.answer);
      setRecapState("done");
    } else {
      setRecapError(
        res.reason === "signin" ? t.companionSignIn
          : res.reason === "unavailable" || res.reason === "offline" ? t.companionUnavailable
          : t.companionError,
      );
      setRecapState("error");
    }
  }, [currentEpNumber, companionCtx, meta.episodeTitle]);
  const dismissRecap = useCallback(() => {
    setRecapOffer(null);
    void dismissRecapOffer(fanTitle || companionCtx.title, fanAnimeHref);
  }, [fanTitle, companionCtx.title, fanAnimeHref]);

  // ── End of the season → continue in the manga ──
  // Only the last available episode looks the bridge up (cached per season,
  // shared with the detail page); the card shows once playback passes 90%.
  const [nearEnd, setNearEnd] = useState(false);
  const [endBridge, setEndBridge] = useState<BridgeInfo | null>(null);
  const [endBridgeDismissed, setEndBridgeDismissed] = useState(false);
  useEffect(() => { setNearEnd(false); setEndBridge(null); setEndBridgeDismissed(false); }, [episodeUrl]);
  useEffect(() => {
    if (!nearEnd && duration > 0 && currentTime / duration >= 0.9) setNearEnd(true);
  }, [currentTime, duration, nearEnd]);
  const isLastEpisode = !isOffline && siblings.length > 0 && !next && currentEpNumber != null;
  useEffect(() => {
    if (!isLastEpisode || !nearEnd || endBridge) return;
    const title = fanTitle || companionCtx.title;
    if (!title) return;
    let alive = true;
    void getMangaBridge({
      animeTitle: title,
      altTitle: companionCtx.altTitle || undefined,
      season: companionCtx.season || 0,
    }).then((info) => {
      if (alive && info && bridgeIsShowable(info.payload) && info.view.continueChapter != null) setEndBridge(info);
    });
    return () => { alive = false; };
  }, [isLastEpisode, nearEnd, endBridge, fanTitle, companionCtx]);

  // ── Reactions (hype map) ──
  // Everyone's reactions for this episode, bucketed per 5 s: a heat strip on
  // the seek bar, a "hottest moment" jump, and floating emojis as playback
  // passes busy moments. Direct playback only (embeds expose no clock).
  const [showReactionsPref, setShowReactionsPref] = useState(true);
  useEffect(() => { void getShowReactions().then(setShowReactionsPref); }, []);
  const reactionKey = useMemo(() => reactionAnimeKey(fanTitle), [fanTitle]);
  const [reactionMap, setReactionMap] = useState<ReactionMap>(() => new Map());
  const lastFloatBucketRef = useRef(-1);
  const nativeClock = !!resolved && resolved.type !== "iframe" && resolved.type !== "dailymotion";
  useEffect(() => { setReactionMap(new Map()); lastFloatBucketRef.current = -1; }, [episodeUrl]);
  useEffect(() => {
    if (!userActivated || !reactionKey || currentEpNumber == null || isOffline) return;
    let alive = true;
    const load = () => { void fetchReactions(reactionKey, currentEpNumber).then((m) => { if (alive && m) setReactionMap(m); }); };
    load();
    const iv = window.setInterval(load, 120_000);
    return () => { alive = false; window.clearInterval(iv); };
  }, [userActivated, reactionKey, currentEpNumber, isOffline]);
  const reducedMotion = useMemo(() => !!window.matchMedia?.("(prefers-reduced-motion: reduce)").matches, []);
  const [floats, setFloats] = useState<{ id: number; glyph: string; x: number }[]>([]);
  const floatSeqRef = useRef(0);
  const spawnFloats = useCallback((ids: ReactionId[]) => {
    if (reducedMotion || !ids.length) return;
    const born = ids.map((id, i) => ({ id: ++floatSeqRef.current, glyph: glyphOf(id), x: 16 + Math.random() * 70 + i * 14 }));
    setFloats((f) => [...f.slice(-9), ...born]);
    window.setTimeout(() => setFloats((f) => f.filter((x) => !born.some((b) => b.id === x.id))), 2700);
  }, [reducedMotion]);
  // Float other viewers' reactions as playback enters each busy bucket.
  useEffect(() => {
    if (!showReactionsPref || reactionMap.size === 0 || !isPlaying || !nativeClock) return;
    const b = bucketOf(currentTime);
    if (b === lastFloatBucketRef.current) return;
    lastFloatBucketRef.current = b;
    spawnFloats(floatsForBucket(reactionMap.get(b)));
  }, [showReactionsPref, reactionMap, isPlaying, nativeClock, currentTime, spawnFloats]);
  const [trayOpen, setTrayOpen] = useState(false);
  const [trayTouch, setTrayTouch] = useState(0);
  useEffect(() => {
    if (!trayOpen) return;
    const timer = window.setTimeout(() => setTrayOpen(false), 6000);
    return () => window.clearTimeout(timer);
  }, [trayOpen, trayTouch]);
  useEffect(() => { setTrayOpen(false); }, [episodeUrl]);
  const react = useCallback(async (id: ReactionId) => {
    if (!reactionKey || currentEpNumber == null) return;
    setTrayTouch((n) => n + 1);
    const sec = videoRef.current?.currentTime || 0;
    const b = bucketOf(sec);
    setReactionMap((m) => addLocalReaction(m, b, id));
    lastFloatBucketRef.current = b; // don't re-float this bucket right away
    spawnFloats([id]);
    const res = await postReaction(reactionKey, currentEpNumber, sec, id);
    if (res === "rate_limited") setHudToast(t.reactionsSlowDown);
    else if (res === "error") setHudToast(t.reactionsFailed);
  }, [reactionKey, currentEpNumber, spawnFloats]);
  const reactionTotal = useMemo(() => totalReactions(reactionMap), [reactionMap]);
  const hottest = useMemo(() => hottestBucket(reactionMap, 3), [reactionMap]);
  const heat = useMemo(
    () => (showReactionsPref && reactionTotal >= 3 && duration > 0 ? heatSegments(reactionMap, duration, 90) : null),
    [showReactionsPref, reactionTotal, reactionMap, duration],
  );
  const jumpToHottest = useCallback(() => {
    const v = videoRef.current;
    if (!hottest || !v || partyClientRef.current) return;
    // Land a few seconds before the peak so the moment plays out.
    try { v.currentTime = Math.max(0, hottest.bucket * 5 - 4); } catch {}
    setHudToast(t.reactionsHottestJump);
  }, [hottest]);
  const mineNow = reactionMap.get(bucketOf(currentTime))?.mine ?? [];

  // ── Share this moment ──
  const [sharingMoment, setSharingMoment] = useState(false);
  const shareMoment = useCallback(async () => {
    if (sharingMoment || !episodeUrl) return;
    const sec = Math.round(videoRef.current?.currentTime || 0);
    const title = fanTitle || meta.episodeTitle;
    setSharingMoment(true);
    setHudToast(t.momentCreating);
    const meta2 = (user?.user_metadata ?? {}) as Record<string, string | undefined>;
    const res = await createMoment({
      episodeHref: episodeUrl,
      animeHref: fanAnimeHref || null,
      animeTitle: title,
      epNum: currentEpNumber,
      image: imgParam || posterFromDetail || null,
      tSec: sec,
      sharerName: meta2.custom_name || meta2.full_name || meta2.name || (user?.email ? user.email.split("@")[0] : ""),
      url4up: up4Param || null,
      url3rb: a3rbParam || null,
    });
    setSharingMoment(false);
    if (!res.ok) {
      setHudToast(res.reason === "rate_limited" ? t.momentRateLimited
        : res.reason === "signin" ? t.companionSignIn
        : res.reason === "invalid" ? t.momentUnavailable
        : t.momentFailed);
      return;
    }
    const label = currentEpNumber != null
      ? `${title} — ${t.episode} ${currentEpNumber} · ${formatClock(sec)}`
      : `${title} · ${formatClock(sec)}`;
    try {
      await navigator.clipboard.writeText(t.momentShareText(label, res.url));
      setHudToast(t.momentCopied);
    } catch {
      setHudToast(res.url);
    }
  }, [sharingMoment, episodeUrl, fanTitle, meta.episodeTitle, fanAnimeHref, currentEpNumber, imgParam, posterFromDetail, user, up4Param, a3rbParam]);

  /* ── Silent next-episode prefetch (gated by Settings) ── */
  const prefetchTitle = meta.animeTitle || animeTitleFromDetail || slugTitle || titleParam;
  useEffect(() => {
    if (!isPlaying || !next?.href || !prefetchNextRef.current || !prefetchTitle) return;
    const nextEpNum = next.number ?? (currentEpNumber != null ? currentEpNumber + 1 : null);
    if (nextEpNum == null) return;
    const guard = `${prefetchTitle}#${nextEpNum}`;
    if (a3rbPrefetchGuardRef.current === guard) return;
    const timer = window.setTimeout(() => {
      a3rbPrefetchGuardRef.current = guard;
      prefetchAnime3rbServers(prefetchTitle, nextEpNum);
    }, 20_000);
    return () => window.clearTimeout(timer);
  }, [isPlaying, next, currentEpNumber, prefetchTitle]);

  // Per-episode reset for the player extras (the component stays mounted on
  // watch→watch hops).
  useEffect(() => {
    skippedIntervalsRef.current.clear();
    setActiveSkip(null);
    setSkipTimes(null);
    setNextCountdown(null);
    autoAdvancedRef.current = false;
    a3rbPrefetchGuardRef.current = null;
    setCompanionOpen(false);
  }, [episodeUrl]);

  // ── Offline download of the current episode ──
  const [dlStatus, setDlStatus] = useState<DownloadStatus | null>(null);
  const [dlProgress, setDlProgress] = useState(0);
  const [downloadMeta, setDownloadMeta] = useState<DownloadMeta | null>(null);
  useEffect(() => {
    if (!episodeUrl) { setDlStatus(null); setDlProgress(0); return; }
    let cancelled = false;
    const sync = () => {
      getDownloadByEpisode(episodeUrl).then((d) => {
        if (cancelled) return;
        setDlStatus(d?.status ?? null);
        setDlProgress(d?.progress ?? 0);
      });
    };
    sync();
    const unsub = subscribeDownloads(sync);
    return () => { cancelled = true; unsub(); };
  }, [episodeUrl]);

  const startEpisodeDownload = useCallback(() => {
    if (!episodeUrl || isOffline) return;
    setDownloadMeta({
      animeTitle: meta.animeTitle || animeTitleFromDetail || "",
      episodeTitle: meta.episodeTitle || (currentEpNumber != null ? `${t.episode} ${currentEpNumber}` : ""),
      epNum: currentEpNumber,
      image: imgParam || posterFromDetail || "",
      animeHref: resolvedAnimeHref || "",
      episodeHref: episodeUrl,
      url4up: effectiveUp4 || undefined,
      url3rb: a3rbParam || undefined,
    });
  }, [episodeUrl, isOffline, meta, animeTitleFromDetail, currentEpNumber, imgParam, posterFromDetail, resolvedAnimeHref, effectiveUp4, a3rbParam]);

  const togglePlay = useCallback(() => {
    if (partyClientRef.current) { party.requestPlayback(!!videoRef.current?.paused); return; }
    const v = videoRef.current; if (!v) return;
    if (v.paused) { userPausedRef.current = false; v.play().catch(() => {}); }
    else { userPausedRef.current = true; v.pause(); }
  }, [party.requestPlayback]);
  const onSeek = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    if (partyClientRef.current) return; // host controls seeking in a party
    const v = videoRef.current; if (!v || !duration) return;
    v.currentTime = Number(e.target.value);
  }, [duration]);
  const onVolumeChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    const v = videoRef.current; if (!v) return;
    const val = Number(e.target.value);
    v.volume = val;
    v.muted = val === 0;
    userAudioIntentRef.current = { muted: val === 0, volume: val };
  }, []);
  const toggleMute = useCallback(() => {
    const v = videoRef.current; if (!v) return;
    v.muted = !v.muted;
    userAudioIntentRef.current = { muted: v.muted, volume: v.volume };
  }, []);
  const setRate = useCallback((r: number) => {
    const v = videoRef.current; if (!v) return;
    v.playbackRate = r;
    setShowRateMenu(false);
  }, []);
  const skip = useCallback((delta: number) => {
    if (partyClientRef.current) return; // host controls seeking in a party
    const v = videoRef.current; if (!v) return;
    v.currentTime = Math.max(0, Math.min((v.duration || 0), v.currentTime + delta));
  }, []);
  const skipIntro = useCallback(() => {
    if (partyClientRef.current) return;
    const v = videoRef.current; if (!v) return;
    const target = v.currentTime + INTRO_SKIP_SECONDS;
    v.currentTime = v.duration ? Math.min(v.duration - 1, target) : target;
    showControls();
  }, [showControls]);
  const toggleFs = useCallback(() => {
    const el = playerRef.current; if (!el) return;
    if (document.fullscreenElement) document.exitFullscreen();
    else el.requestFullscreen().catch(() => {});
  }, []);

  // Keep the chrome up while paused or while a menu / the tray is open; once
  // they close, restart the normal auto-hide countdown.
  holdControlsRef.current = !isPlaying || showRateMenu || showSubtitleMenu || trayOpen;
  useEffect(() => {
    if (!holdControlsRef.current) scheduleHide();
  }, [isPlaying, showRateMenu, showSubtitleMenu, trayOpen, scheduleHide]);

  // Double-click the left/right third → seek ±10s with a half-moon flash
  // that stacks (+10, +20, …) while the clicks keep coming. The centre third
  // keeps double-click = fullscreen. Single clicks on the sides wait a beat
  // so a double-click doesn't also toggle play.
  const flashSeek = useCallback((side: -1 | 1) => {
    skip(side * 10);
    setSeekFlash((f) => ({ side, secs: f && f.side === side ? f.secs + 10 : 10, key: Date.now() }));
    if (seekFlashTimer.current) clearTimeout(seekFlashTimer.current);
    seekFlashTimer.current = setTimeout(() => setSeekFlash(null), 750);
  }, [skip]);
  const onVideoClick = useCallback((e: React.MouseEvent<HTMLVideoElement>) => {
    if (holdFiredRef.current) { holdFiredRef.current = false; return; }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / Math.max(1, rect.width);
    const zone: -1 | 0 | 1 = x < 1 / 3 ? -1 : x > 2 / 3 ? 1 : 0;
    if (e.detail >= 2) {
      if (clickTimer.current) { clearTimeout(clickTimer.current); clickTimer.current = null; }
      if (zone === 0) { if (e.detail === 2) toggleFs(); return; }
      if (!partyClientRef.current) flashSeek(zone);
      return;
    }
    if (zone === 0) { togglePlay(); showControls(); return; }
    if (clickTimer.current) clearTimeout(clickTimer.current);
    clickTimer.current = setTimeout(() => { clickTimer.current = null; togglePlay(); showControls(); }, 240);
  }, [toggleFs, flashSeek, togglePlay, showControls]);
  const endHold = useCallback(() => {
    if (holdTimer.current) { clearTimeout(holdTimer.current); holdTimer.current = null; }
    if (!holdFiredRef.current) return;
    const v = videoRef.current;
    if (v) v.playbackRate = holdPrevRateRef.current;
    setHoldBoost(false);
  }, []);
  const onVideoPointerDown = useCallback((e: React.PointerEvent<HTMLVideoElement>) => {
    if (e.button !== 0) return;
    holdFiredRef.current = false;
    if (holdTimer.current) clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => {
      holdTimer.current = null;
      const v = videoRef.current;
      if (!v || v.paused || partyClientRef.current) return;
      holdPrevRateRef.current = v.playbackRate;
      v.playbackRate = 2;
      holdFiredRef.current = true;
      setHoldBoost(true);
    }, 450);
  }, []);
  useEffect(() => () => {
    if (clickTimer.current) clearTimeout(clickTimer.current);
    if (holdTimer.current) clearTimeout(holdTimer.current);
    if (seekFlashTimer.current) clearTimeout(seekFlashTimer.current);
  }, []);

  // Keyboard shortcuts
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      // Never steal keys from text entry (chat, searches).
      const target = e.target as HTMLElement | null;
      if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement
          || target instanceof HTMLSelectElement || target?.isContentEditable) return;
      switch (e.key) {
        case " ": case "k": e.preventDefault(); togglePlay(); showControls(); break;
        case "ArrowLeft": e.preventDefault(); skip(-10); showControls(); break;
        case "ArrowRight": e.preventDefault(); skip(10); showControls(); break;
        case "ArrowUp": {
          const v = videoRef.current; if (!v) return;
          e.preventDefault();
          v.volume = Math.min(1, v.volume + 0.1);
          if (v.muted && v.volume > 0) v.muted = false;
          userAudioIntentRef.current = { muted: v.muted, volume: v.volume };
          showControls(); break;
        }
        case "ArrowDown": {
          const v = videoRef.current; if (!v) return;
          e.preventDefault();
          v.volume = Math.max(0, v.volume - 0.1);
          userAudioIntentRef.current = { muted: v.muted, volume: v.volume };
          showControls(); break;
        }
        case "m": toggleMute(); showControls(); break;
        case "f": toggleFs(); break;
        case "Escape":
          if (isFullscreen && resolved?.type === "iframe") {
            e.preventDefault();
            toggleFs();
          }
          break;
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [togglePlay, skip, toggleMute, toggleFs, showControls]);

  const active = activeIdx !== null ? sortedServers[activeIdx] : null;
  const allBroken = sortedServers.length > 0 && sortedServers.every((s) => brokenIds.has(serverFailureKey(s)));
  const animeTitle = meta.animeTitle || animeTitleFromDetail;
  // We expect anime4up servers (cross-source) but haven't landed any yet and
  // the retry loop hasn't given up — show a subtle "still searching" hint so
  // the user knows more servers are on the way.
  const searchingMoreServers =
    !USE_COMPLETE_SERVER_DISCOVERY &&
    !!effectiveUp4 && !isUp4Url(episodeUrl) && up4ServerCount === 0 && !enrichExhausted;
  // The "Skip Intro" affordance is eligible only in the custom player, during
  // the opening window (wide enough to catch cold-open/late openings), and only
  // for episodes long enough that an 85s jump won't overshoot the whole thing.
  // Actual visibility is gated by the auto-fade timer (skipIntroVisible).
  // When AniSkip supplied real OP/ED markers, the smart pill below takes over;
  // the heuristic only covers episodes AniSkip doesn't know.
  const showSkipIntroEligible =
    !!resolved && resolved.type !== "iframe" && resolved.type !== "dailymotion" &&
    !skipTimes?.found &&
    duration > INTRO_WINDOW_END_SECONDS && currentTime > 1 && currentTime < INTRO_WINDOW_END_SECONDS;
  // Pop the pill up when the eligible window opens (and tuck it away when it
  // closes) without waiting for a mouse move.
  useEffect(() => {
    if (showSkipIntroEligible) bumpSkipIntro();
    else setSkipIntroVisible(false);
  }, [showSkipIntroEligible, bumpSkipIntro]);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-5 lg:flex-row lg:items-start">
      <div className="min-w-0 flex-1 space-y-4">
      {/* Top breadcrumb */}
      <div className="flex items-center gap-3">
        <Link to="/" className="text-text-muted hover:text-white">→ {t.home}</Link>
        {resolvedAnimeHref && (
          <Link
            to={`/anime/${encodeURIComponent(resolvedAnimeHref)}`}
            className="line-clamp-1 text-sm font-semibold text-accent hover:underline"
          >
            ← {animeTitle || t.openAnimePage}
          </Link>
        )}
        <div className="min-w-0 flex-1">
          <h1 className="truncate font-display text-base font-bold text-white">
            {meta.episodeTitle || t.loading}
          </h1>
        </div>
      </div>

      {/* Custom player — force LTR so seek bar fills left→right and
          prev/play/next buttons stay in their natural order regardless
          of the page-wide RTL direction. Also hide the mouse cursor
          while playing + controls hidden, restore on mousemove. */}
      <div
        ref={playerRef}
        dir="ltr"
        className={`group relative aspect-video w-full overflow-hidden rounded-xl bg-black shadow-card ${
          isFullscreen && resolved?.type === "iframe"
            ? "!fixed !inset-0 !z-[9999] !h-screen !w-screen !rounded-none !border-none !aspect-auto"
            : ""
        } ${
          isPlaying && !controlsVisible ? "cursor-none" : "cursor-default"
        }`}
        onMouseMove={showControls}
        onMouseLeave={() => { if (isPlaying && !holdControlsRef.current) setControlsVisible(false); }}
      >
        {isOfficialFallback(episodeUrl) && !isOffline && (!sortedServers.length || allBroken) ? (
          <div dir="rtl" className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
            <h2 className="text-lg font-bold">الحلقة 16 · Zi Jin: Yu Miao Fang</h2>
            <p className="text-sm text-text-muted">تُفتح الحلقة على موقع OSN+ وقد تحتاج إلى اشتراك حسب بلدك.</p>
            <button onClick={() => void window.pantoufa.openExternal(osnFinale)}
              className="rounded-full bg-accent px-6 py-3 font-bold text-black">مشاهدة على <bdi>OSN+ ↗</bdi></button>
            {loadingServers && <p className="text-xs text-text-muted">{t.loadingServers}</p>}
          </div>
        ) : status === "playing" && resolved ? (
          resolved.type === "iframe" || resolved.type === "dailymotion" ? (
            /* Iframe playback path.
             *
             * In "capturing" mode the iframe is rendered but visually
             * hidden — its only job is to bootstrap the provider's
             * player so we can intercept the real stream URL. While it
             * runs, the user sees a loading state on top.
             *
             * If we capture a URL, this branch disappears entirely
             * (resolved.type flips to "hls"/"mp4") and the <video>
             * branch below takes over.
             *
             * If 12s pass without a capture, captureMode flips to
             * "iframe-fallback" and the iframe becomes the user's
             * actual playback surface. Dailymotion is always rendered
             * as fallback — we never attempt the swap for it.
             */
             <>
               <iframe
                 key={`${resolved.url}-${fallbackReload}`}
                 src={resolved.url}
                 allowFullScreen
                 allow="autoplay; fullscreen; encrypted-media; picture-in-picture"
                 onLoad={() => {
                   console.info(`[player] iframe loaded: ${resolved.url}`);
                   iframeLoadedRef.current = true;
                   setIframeLoaded(true);
                   setPartyReadyUrl(resolved.url);
                   // Cancel any pending failure-advance — the embed is alive.
                   if (pendingAdvanceTimer.current) {
                     clearTimeout(pendingAdvanceTimer.current);
                     pendingAdvanceTimer.current = null;
                   }
                 }}
                 onError={() => {
                   console.warn(`[player] iframe failed to load: ${resolved.url}`);
                   iframeFailedRef.current = true;
                   advanceToNext();
                 }}
                 className="h-full w-full border-0 bg-black"
                 title={`${active ? displayName(active) : "Video"} player`}
              />
               {!iframeLoaded && resolved.type === "iframe" && (
                 <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-3 bg-black/95 text-text-muted">
                   <LogoLoader size={77} />
                   <p className="text-sm">Loading embed player…</p>
                 </div>
               )}
               {/* Overlay controls for iframe embeds — cross-origin fullscreen
                   requests from inside the iframe can't be detected by the
                   parent document, so we provide our own fullscreen toggle that
                   reliably fills the entire screen. Sleep timer + companion
                   live here too (embeds have no custom control bar). */}
               {iframeLoaded && !isFullscreen && (
                 <div className="absolute bottom-3 right-3 z-30 flex items-center gap-2">
                   <button
                     onClick={(e) => { e.stopPropagation(); cycleSleepTimer(); }}
                     className={`rounded-lg border border-white/10 bg-black/70 p-2 backdrop-blur-sm transition hover:bg-black/90 ${sleepEndsAt != null ? "text-accent" : "text-white/80 hover:text-white"}`}
                     title={t.sleepTimerShort(sleepEndsAt != null ? sleepMinutes : 15)}
                   >
                     <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3a9 9 0 109 9 7 7 0 01-9-9z" /></svg>
                   </button>
                   {currentEpNumber != null && (
                     <button
                       onClick={(e) => { e.stopPropagation(); setCompanionOpen((o) => !o); }}
                       className={`rounded-lg border border-white/10 bg-black/70 p-2 backdrop-blur-sm transition hover:bg-black/90 ${companionOpen ? "text-accent" : "text-white/80 hover:text-white"}`}
                       title={t.companion}
                     >
                       <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l1.9 5.7L19.6 9.6l-5.7 1.9L12 17.2l-1.9-5.7L4.4 9.6l5.7-1.9L12 2zm6.5 12l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6z" /></svg>
                     </button>
                   )}
                   <button
                     onClick={(e) => { e.stopPropagation(); toggleFs(); }}
                     className="rounded-lg border border-white/10 bg-black/70 p-2 text-white/80 backdrop-blur-sm transition hover:bg-black/90 hover:text-white"
                     title="Fullscreen"
                   >
                     <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" /></svg>
                   </button>
                 </div>
               )}
             </>
          ) : (
          <>
            <video
              ref={videoRef}
              playsInline
              preload="auto"
              // No crossOrigin attribute — for direct mp4 src via our custom
              // pantoufa-video:// scheme, the CORS check fails even though
              // we set ACAO:*. Without crossOrigin the browser uses no-CORS
              // mode and just decodes the response.
              className="h-full w-full bg-black"
              onClick={onVideoClick}
              onPointerDown={onVideoPointerDown}
              onPointerUp={endHold}
              onPointerLeave={endHold}
              onPointerCancel={endHold}
              onCanPlay={() => setPartyReadyUrl(resolved.url)}
              onError={(e) => {
                const err = (e.target as HTMLVideoElement).error;
                const code = err?.code;
                console.warn(`[player] <video> error code=${code} message=${err?.message || ""}`);
                if (isOffline) { setStatus("failed"); return; }
                // During HLS playback the SAME <video> element surfaces MSE
                // failures (bufferAppendError → PIPELINE_ERROR_DECODE code=3),
                // but hls.js already owns recovery via Hls.Events.ERROR
                // (recoverMediaError / swapAudioCodec). Re-extracting here just
                // double-drives it — worse, triggerReextract is single-shot per
                // mount and wins the race, tearing down the engine before
                // hls.js's 3x media recovery can run, and re-extract can't fix
                // an undecodable track anyway → the streamruby spin loop. Only
                // the direct-mp4 path (no hls engine) should re-extract here.
                // (Element code 4 also can't occur while MSE is attached.)
                if (hlsRef.current) return;
                if ((code === 2 || code === 3 || code === 4) && transportFallbackRef.current?.()) return;
                // Code 2 (MEDIA_ERR_NETWORK): proxy returned 410/403 → signed URL expired.
                // Code 3 (MEDIA_ERR_DECODE): a transient mid-stream proxy 502 / dropped chunk
                // often surfaces here, NOT as a true decode failure — so try one re-extract
                // before abandoning the server (triggerReextract is budgeted and falls back
                // to the iframe / advances once its retry budget is spent, so this can't loop).
                // Code 4 on a MEGA stream = the in-memory token was evicted (410
                // X-Pantoufa-Reextract) — mint a fresh one instead of abandoning.
                const megaStream = resolved.url.startsWith("pantoufa-video://mega/");
                if ((code === 2 || code === 3 || (megaStream && code === 4)) && resolved.url) {
                  triggerReextract(`mp4 ${code === 2 ? "network" : code === 3 ? "decode" : "src"} error code=${code}`);
                  return;
                }
                if (code === 4) advanceToNext();
              }}
            />
            {/* Sidecar subtitles — plain text, no caption box, sits just above
                the control bar. Size + vertical position are user-adjustable
                from the CC menu in the control bar; the CC menu also toggles
                them off entirely (mobile parity). */}
            {subtitlesOn && subtitleText && (
              <div
                className="pointer-events-none absolute inset-x-6 z-20 flex justify-center"
                style={{ bottom: `${subtitlePrefs.bottom}%` }}
              >
                <p
                  dir="auto"
                  className="max-w-[85%] text-center font-semibold text-white whitespace-pre-line"
                  style={{ fontSize: `${subtitlePrefs.size}px`, lineHeight: 1.35, WebkitTextStroke: "1px #000" }}
                >
                  {subtitleText}
                </p>
              </div>
            )}
            {/* Top title bar — fades with the controls */}
            <div
              className={`pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start gap-3 bg-gradient-to-b from-black/85 via-black/35 to-transparent px-6 pb-16 pt-5 transition-all duration-300 ${
                controlsVisible || !isPlaying ? "translate-y-0 opacity-100" : "-translate-y-2 opacity-0"
              }`}
            >
              <div dir="auto" className="min-w-0">
                <p className="truncate font-display text-[17px] font-extrabold leading-tight text-white drop-shadow-md">
                  {animeTitle || meta.episodeTitle || ""}
                </p>
                <div className="mt-1 flex min-w-0 items-center gap-2">
                  {currentEpNumber != null && (
                    <span className="shrink-0 text-xs font-bold text-accent">{t.playerEpisodeN(currentEpNumber)}</span>
                  )}
                  {meta.episodeTitle && animeTitle && !(currentEpNumber != null && /الحلقة|episode/i.test(meta.episodeTitle)) && (
                    <span className="truncate text-xs text-white/55">{meta.episodeTitle}</span>
                  )}
                </div>
              </div>
              <div className="ms-auto flex shrink-0 items-center gap-1.5">
                {videoHeight > 0 && (
                  <span className="rounded-md border border-accent/40 bg-accent/15 px-2 py-0.5 text-[10px] font-extrabold tracking-wide text-accent backdrop-blur-md">
                    {videoHeight >= 2000 ? "4K" : `${videoHeight}p`}
                  </span>
                )}
                {active && (
                  <span className="rounded-md border border-white/12 bg-white/10 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-white/75 backdrop-blur-md">
                    {displayName(active)}
                  </span>
                )}
              </div>
            </div>

            {/* WATCH PARTY panel — non-intrusive room overlay (members + status) */}
            {party.role && partyPanelOpen && (
              <div dir="rtl" className="absolute right-4 top-16 z-40 w-60 rounded-xl border border-accent/30 bg-bg/95 p-4 shadow-card backdrop-blur-md">
                <div className="flex items-center gap-2">
                  <span className="h-2 w-2 rounded-full bg-accent" />
                  <span className="flex-1 text-right text-sm font-bold text-white">
                    {party.role === "host" ? `${t.wpRoomCode}: ${party.code}` : t.wpFollowing}
                  </span>
                  {party.viewerCount > 0 && (
                    <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-bold text-white/75">
                      {t.wpReadyOf(party.readyCount, party.viewerCount)}
                    </span>
                  )}
                </div>
                <p className="mt-1 text-right text-xs text-text-muted">
                  {isPartyClient
                    ? (party.hostPaused ? t.wpWaitingToStart : t.wpHostPlaying)
                    : (party.holdPlayback
                        ? (party.allReady ? t.wpAllReady : t.wpWaitingReady(party.waitingCount))
                        : t.wpHostPlaying)}
                </p>
                <div className="mt-3 flex flex-row-reverse flex-wrap gap-1.5">
                  {party.members.slice(0, 6).map((m) => {
                    const ready = m.isHost || m.ready;
                    return (
                      <div key={m.userId} className="relative" title={`${m.name} · ${ready ? t.wpReady : t.wpBuffering}`}>
                        <div className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-bold text-white ${m.isHost ? "bg-accent" : "border border-white/10 bg-white/10"}`}>
                          {(m.name || "?").trim().charAt(0).toUpperCase()}
                        </div>
                        <span className={`absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-bg ${ready ? "bg-green-400" : "animate-pulse bg-amber-400"}`} />
                      </div>
                    );
                  })}
                </div>
                {party.role === "host" && party.holdPlayback && (() => {
                  const canStart = party.allReady || party.startAnywayAvailable;
                  return (
                    <button
                      disabled={!canStart}
                      onClick={party.start}
                      className="mt-3 w-full rounded-lg bg-accent py-2 text-xs font-bold text-black transition hover:bg-accent-bright disabled:cursor-not-allowed disabled:bg-white/10 disabled:text-text-muted"
                    >
                      {party.allReady
                        ? t.wpStartForEveryone
                        : party.startAnywayAvailable
                          ? t.wpStartAnyway
                          : t.wpWaitingReady(party.waitingCount)}
                    </button>
                  );
                })()}
                <button
                  onClick={() => { party.leaveParty(); setPartyPanelOpen(false); }}
                  className="mt-3 w-full rounded-lg border border-red-500/25 bg-red-500/10 py-2 text-xs font-bold text-red-400 transition hover:bg-red-500/20"
                >
                  {t.wpLeaveParty}
                </button>
              </div>
            )}

            {/* Big play overlay when paused */}
            {!isPlaying && (
              <div
                onClick={togglePlay}
                className="absolute inset-0 flex items-center justify-center gap-10 bg-black/45 backdrop-blur-[2px]"
              >
                {!isPartyClient && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); skip(-10); }}
                    title="-10s (←)"
                    className="player-glass flex h-14 w-14 items-center justify-center rounded-full text-white transition duration-200 hover:scale-110"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" /></svg>
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); togglePlay(); }}
                  title="Play (k)"
                  className="player-play-ring relative flex h-[88px] w-[88px] items-center justify-center rounded-full transition duration-200 hover:scale-105"
                >
                  <svg width="38" height="38" viewBox="0 0 24 24" fill="#0A0B12" className="translate-x-[2px]"><path d="M8 5v14l11-7z" /></svg>
                </button>
                {!isPartyClient && (
                  <button
                    type="button"
                    onClick={(e) => { e.stopPropagation(); skip(10); }}
                    title="+10s (→)"
                    className="player-glass flex h-14 w-14 items-center justify-center rounded-full text-white transition duration-200 hover:scale-110"
                  >
                    <svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z" /></svg>
                  </button>
                )}
              </div>
            )}

            {/* Mid-stream buffering — the animated logo over the picture */}
            {isBuffering && isPlaying && (
              <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
                <div className="rounded-full bg-black/45 p-3 backdrop-blur-md">
                  <LogoLoader size={96} />
                </div>
              </div>
            )}

            {/* Double-click seek flash — half-moon on the clicked side */}
            {seekFlash && (
              <div
                key={seekFlash.key}
                className={`player-seek-flash pointer-events-none absolute inset-y-0 z-10 flex w-[32%] items-center justify-center ${
                  seekFlash.side < 0 ? "left-0 rounded-r-[50%]" : "right-0 rounded-l-[50%]"
                }`}
              >
                <div className="flex flex-col items-center gap-1 text-white">
                  <span className="text-2xl font-black tracking-tighter">{seekFlash.side < 0 ? "«««" : "»»»"}</span>
                  <span className="text-sm font-bold tabular-nums">{t.playerSeekSecs(seekFlash.secs)}</span>
                </div>
              </div>
            )}

            {/* Hold-for-2× pill */}
            {holdBoost && (
              <div className="pointer-events-none absolute left-1/2 top-5 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full border border-accent/40 bg-black/75 px-4 py-1.5 text-xs font-bold text-white shadow-glow backdrop-blur-md">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" className="text-accent"><path d="M4 18l8.5-6L4 6v12zm9-12v12l8.5-6L13 6z" /></svg>
                {t.playerHoldBoost}
              </div>
            )}

            {/* Skip intro — modern pill, sits just above the control bar.
                Eligible across the opening window, but auto-fades after a few
                seconds (re-shows on mouse move) so it isn't glued on screen.
                Hidden while the subtitle menu is open — they occupy the same
                corner and the pill otherwise sits on top of the panel. */}
            {showSkipIntroEligible && !showSubtitleMenu && (
              <button
                onClick={(e) => { e.stopPropagation(); skipIntro(); }}
                className={`group/skip absolute bottom-20 right-5 z-30 flex items-center gap-2 rounded-lg border border-white/25 bg-black/65 px-4 py-2.5 text-sm font-bold text-white shadow-card backdrop-blur-md transition-all duration-300 hover:-translate-y-0.5 hover:border-accent hover:bg-accent hover:text-black ${
                  skipIntroVisible ? "opacity-100" : "opacity-0 pointer-events-none"
                }`}
              >
                {t.skipIntro}
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" className="transition group-hover/skip:translate-x-0.5"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" /></svg>
              </button>
            )}

            {/* AniSkip pill — shown while a real OP/ED interval is active
                (manual mode; auto-skip seeks without ever setting activeSkip).
                Hidden for party clients — the host drives the stream. */}
            {activeSkip && !isPartyClient && (
              <button
                onClick={(e) => { e.stopPropagation(); skipActiveInterval(activeSkip); }}
                className="group/skip absolute bottom-20 right-5 z-30 flex items-center gap-2 rounded-lg border border-accent/60 bg-black/70 px-4 py-2.5 text-sm font-bold text-white shadow-card backdrop-blur-md transition-all duration-300 hover:-translate-y-0.5 hover:bg-accent hover:text-black"
              >
                {activeSkip.type === "op" ? t.skipIntro : t.skipOutro}
                <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" className="transition group-hover/skip:translate-x-0.5"><path d="M6 18l8.5-6L6 6v12zM16 6v12h2V6h-2z" /></svg>
              </button>
            )}

            {/* Floating reactions (others as playback passes busy moments, mine on click) */}
            {floats.length > 0 && (
              <div className="pointer-events-none absolute bottom-24 right-0 z-30 h-64 w-36 overflow-visible">
                {floats.map((f) => (
                  <span key={f.id} className="absolute bottom-0 animate-reactionFloat text-3xl" style={{ right: f.x }}>
                    {f.glyph}
                  </span>
                ))}
              </div>
            )}
            {/* Reaction tray */}
            {trayOpen && (
              <div className="absolute bottom-24 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/15 bg-black/90 px-2 py-1.5 shadow-card backdrop-blur-md" onClick={(e) => e.stopPropagation()}>
                {REACTIONS.map((r) => (
                  <button
                    key={r.id}
                    onClick={() => void react(r.id)}
                    aria-label={r.id}
                    className={`flex h-11 w-11 items-center justify-center rounded-full text-2xl transition hover:scale-125 ${mineNow.includes(r.id) ? "bg-accent/25" : ""}`}
                  >
                    {r.glyph}
                  </button>
                ))}
              </div>
            )}
            {/* Last episode, ≥90%: the story continues in the manga */}
            {nearEnd && endBridge && !endBridgeDismissed && !isPartyClient && (
              <div dir="rtl" className="absolute bottom-24 right-6 z-30 w-[min(380px,80%)]" onClick={(e) => e.stopPropagation()}>
                <div className="relative">
                  <MangaBridgeCard
                    info={endBridge}
                    animeTitle={fanTitle || companionCtx.title}
                    compact
                    beforeOpen={() => {
                      try { videoRef.current?.pause(); } catch {}
                      if (document.fullscreenElement) void document.exitFullscreen().catch(() => {});
                    }}
                  />
                  <button
                    onClick={() => setEndBridgeDismissed(true)}
                    aria-label={t.cancel}
                    className="absolute -left-2.5 -top-2.5 flex h-7 w-7 items-center justify-center rounded-full border border-white/20 bg-black/85 text-white"
                  >
                    <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
                  </button>
                </div>
              </div>
            )}

            {/* Next-episode countdown card — appears at ~10s left instead of
                hopping instantly. "Watch now" / ✕ clear it; the auto-advance
                is already burned for this episode either way. */}
            {nextCountdown != null && next?.href && !isPartyClient && (
              <div
                dir="rtl"
                className="absolute bottom-20 left-1/2 z-40 flex -translate-x-1/2 items-center gap-3 rounded-xl border border-white/15 bg-black/85 px-4 py-3 shadow-card backdrop-blur-md"
              >
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border-2 border-accent text-sm font-extrabold tabular-nums text-white">
                  {nextCountdown}
                </div>
                <div className="text-right">
                  <p className="text-sm font-bold text-white">{t.nextEpisode}</p>
                  <p className="text-[11px] text-text-muted">{t.autoplayNextIn(nextCountdown)}</p>
                </div>
                <button
                  onClick={() => { setNextCountdown(null); if (next) goNextEpisode(true); }}
                  className="shrink-0 rounded-full bg-accent px-3 py-1.5 text-xs font-bold text-black transition hover:bg-accent-bright"
                >
                  {t.watchNow}
                </button>
                <button
                  onClick={() => setNextCountdown(null)}
                  title={t.cancel}
                  className="shrink-0 rounded-full p-1.5 text-white/70 transition hover:bg-white/10 hover:text-white"
                >
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor"><path d="M19 6.41L17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z" /></svg>
                </button>
              </div>
            )}

            {/* Controls overlay */}
            <div
              className={`absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1.5 bg-gradient-to-t from-black/95 via-black/55 to-transparent px-5 pb-3.5 pt-20 transition-all duration-300 ${
                controlsVisible || !isPlaying ? "translate-y-0 opacity-100" : "pointer-events-none translate-y-2 opacity-0"
              }`}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Hype map — everyone's reactions along the episode */}
              {heat && (
                <div className="pointer-events-none flex h-4 items-end gap-px" aria-label={t.reactionsHeat}>
                  {heat.map((v, i) => (
                    <div
                      key={i}
                      className="flex-1 rounded-sm bg-accent"
                      style={{ height: `${2 + v * 14}px`, opacity: v > 0 ? 0.35 + v * 0.65 : 0.12 }}
                    />
                  ))}
                </div>
              )}
              {/* Seek bar — track thickens and thumb appears on hover */}
              <div
                className="group/seek relative flex items-center py-2"
                onMouseMove={(e) => {
                  if (!duration) return;
                  const r = e.currentTarget.getBoundingClientRect();
                  const f = Math.max(0, Math.min(1, (e.clientX - r.left) / Math.max(1, r.width)));
                  setSeekHover({ x: f * 100, t: f * duration });
                }}
                onMouseLeave={() => setSeekHover(null)}
              >
                <div className="pointer-events-none absolute inset-x-0 top-1/2 h-1 -translate-y-1/2 overflow-hidden rounded-full bg-white/15 transition-all duration-150 group-hover/seek:h-2">
                  <div className="absolute inset-y-0 left-0 bg-white/30 transition-[width] duration-300" style={{ width: `${duration ? (buffered / duration) * 100 : 0}%` }} />
                  {/* OP / ED segments (AniSkip) */}
                  {duration > 0 && skipTimes?.found && ([skipTimes.op, skipTimes.ed].filter(Boolean) as { startTime: number; endTime: number }[]).map((iv, i) => (
                    <div
                      key={i}
                      className="absolute inset-y-0 bg-amber-300/45"
                      style={{ left: `${(iv.startTime / duration) * 100}%`, width: `${(Math.max(0, iv.endTime - iv.startTime) / duration) * 100}%` }}
                    />
                  ))}
                  <div
                    className="absolute inset-y-0 left-0 rounded-full bg-gradient-to-r from-accent to-[#5EEAD4]"
                    style={{ width: `${duration ? (currentTime / duration) * 100 : 0}%` }}
                  />
                </div>
                {/* Glowing thumb (the native range thumb is invisible) */}
                <div
                  className="pointer-events-none absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 scale-75 rounded-full bg-white opacity-0 shadow-[0_0_0_4px_rgba(139,147,255,0.35),0_0_14px_rgba(94,234,212,0.7)] transition duration-150 group-hover/seek:scale-110 group-hover/seek:opacity-100"
                  style={{ left: `${duration ? (Math.min(currentTime, duration) / duration) * 100 : 0}%` }}
                />
                {/* Hover time tooltip */}
                {seekHover && (
                  <div
                    className="pointer-events-none absolute bottom-full mb-1 -translate-x-1/2 rounded-md border border-white/10 bg-black/85 px-2 py-1 text-[11px] font-bold tabular-nums text-white shadow-card backdrop-blur-md"
                    style={{ left: `${Math.max(3, Math.min(97, seekHover.x))}%` }}
                  >
                    {formatTime(seekHover.t)}
                  </div>
                )}
                <input
                  type="range"
                  min={0}
                  max={duration || 0}
                  step="0.1"
                  value={Math.min(currentTime, duration || 0)}
                  onChange={onSeek}
                  aria-label="Seek"
                  className="relative h-3 w-full cursor-pointer appearance-none bg-transparent [&::-webkit-slider-thumb]:h-4 [&::-webkit-slider-thumb]:w-4 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:opacity-0"
                />
              </div>

              {/* Bottom row */}
              <div className="flex items-center gap-1.5 text-white">
                <button onClick={togglePlay} title={isPlaying ? "Pause (k)" : "Play (k)"} className="player-btn-main">
                  {isPlaying ? (
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
                  ) : (
                    <svg width="22" height="22" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                  )}
                </button>
                <button onClick={() => skip(-10)} title="-10s (←)" className="player-btn">
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z" /></svg>
                </button>
                <button onClick={() => skip(10)} title="+10s (→)" className="player-btn">
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M12 5V1l5 5-5 5V7c-3.31 0-6 2.69-6 6s2.69 6 6 6 6-2.69 6-6h2c0 4.42-3.58 8-8 8s-8-3.58-8-8 3.58-8 8-8z" /></svg>
                </button>
                <button
                  onClick={() => prev && navTo(prev)}
                  disabled={!prev}
                  title="Previous episode"
                  className="player-btn disabled:opacity-30 disabled:hover:bg-transparent"
                >
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M6 6h2v12H6zm3.5 6l8.5 6V6z" /></svg>
                </button>

                {/* Volume */}
                <div
                  className="relative flex items-center gap-1"
                  onMouseEnter={() => setShowVolumeBar(true)}
                  onMouseLeave={() => setShowVolumeBar(false)}
                >
                  <button onClick={toggleMute} title="Mute (m)" className="player-btn">
                    {muted || volume === 0 ? (
                      <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M16.5 12c0-1.77-1.02-3.29-2.5-4.03v2.21l2.45 2.45c.03-.2.05-.41.05-.63zm2.5 0c0 .94-.2 1.82-.54 2.64l1.51 1.51A8.796 8.796 0 0021 12c0-4.28-2.99-7.86-7-8.77v2.06c2.89.86 5 3.54 5 6.71zM4.27 3L3 4.27 7.73 9H3v6h4l5 5v-6.73l4.25 4.25c-.67.52-1.42.93-2.25 1.18v2.06a8.99 8.99 0 003.69-1.81L19.73 21 21 19.73l-9-9L4.27 3zM12 4L9.91 6.09 12 8.18V4z" /></svg>
                    ) : (
                      <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 7.97v8.05c1.48-.73 2.5-2.25 2.5-4.02zM14 3.23v2.06c2.89.86 5 3.54 5 6.71s-2.11 5.85-5 6.71v2.06c4.01-.91 7-4.49 7-8.77s-2.99-7.86-7-8.77z" /></svg>
                    )}
                  </button>
                  <input
                    type="range" min={0} max={1} step={0.05}
                    value={muted ? 0 : volume}
                    onChange={onVolumeChange}
                    aria-label="Volume"
                    style={{ background: `linear-gradient(to right, #8B93FF, #5EEAD4 ${(muted ? 0 : volume) * 100}%, rgba(255,255,255,0.2) ${(muted ? 0 : volume) * 100}%)` }}
                    className={`h-1 cursor-pointer appearance-none rounded-full transition-all duration-200 ${
                      showVolumeBar ? "w-20 opacity-100" : "w-0 opacity-0"
                    } [&::-webkit-slider-thumb]:h-3 [&::-webkit-slider-thumb]:w-3 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:bg-white`}
                  />
                </div>

                <button
                  onClick={() => setShowRemaining((v) => !v)}
                  title={t.playerRemaining}
                  className="ms-1 shrink-0 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums text-white/90 transition hover:bg-white/10"
                >
                  {showRemaining ? `-${formatTime(Math.max(0, duration - currentTime))}` : formatTime(currentTime)}
                  <span className="text-white/40"> / {formatTime(duration)}</span>
                </button>
                {!isPartyClient && duration > 120 && (
                  <button
                    onClick={() => { skip(85); showControls(); }}
                    title="+85s"
                    dir="ltr"
                    className="shrink-0 whitespace-nowrap rounded-full border border-white/15 bg-white/[0.07] px-2.5 py-1 text-[11px] font-bold tabular-nums text-white/90 transition hover:border-accent/60 hover:bg-accent/15 hover:text-white"
                  >
                    {t.playerSkip85}
                  </button>
                )}

                <span className="flex-1" />

                {/* Reactions: tray toggle + jump to the hottest moment */}
                {reactionKey && currentEpNumber != null && !isOffline && (
                  <button
                    onClick={() => { setTrayOpen((o) => !o); showControls(); }}
                    title={t.reactionsReact}
                    className={`flex items-center gap-1 player-btn ${trayOpen ? "text-accent" : ""}`}
                  >
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><circle cx="12" cy="12" r="9" /><path d="M8 14s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" /></svg>
                    {reactionTotal > 0 && showReactionsPref && <span className="text-xs font-semibold tabular-nums">{reactionTotal}</span>}
                  </button>
                )}
                {showReactionsPref && hottest && !isPartyClient && (
                  <button
                    onClick={jumpToHottest}
                    title={t.reactionsHottest}
                    className="flex items-center gap-1 player-btn !w-auto gap-1 px-2.5 text-xs font-semibold"
                  >
                    <span aria-hidden>{hottest.top ? glyphOf(hottest.top) : "🔥"}</span>
                    {t.reactionsHottest}
                  </button>
                )}
                {!isOffline && (
                  <button
                    onClick={shareMoment}
                    disabled={sharingMoment}
                    title={t.momentShare}
                    className="player-btn disabled:opacity-50"
                  >
                    {sharingMoment ? (
                      <LogoLoader size={29} tone="light" className="block" />
                    ) : (
                      <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden><circle cx="18" cy="5" r="3" /><circle cx="6" cy="12" r="3" /><circle cx="18" cy="19" r="3" /><path d="m8.6 10.5 6.8-4M8.6 13.5l6.8 4" /></svg>
                    )}
                  </button>
                )}

                {/* Subtitle settings — only when a sidecar track exists
                    (anime4up servers). Size + vertical position, persisted. */}
                {subtitleCues && subtitleCues.length > 0 && (
                  <div className="relative">
                    <button
                      onClick={() => setShowSubtitleMenu((v) => !v)}
                      title={t.subtitleSettings}
                      className={`player-btn ${showSubtitleMenu ? "text-accent" : ""}`}
                    >
                      <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M20 4H4a2 2 0 00-2 2v12a2 2 0 002 2h16a2 2 0 002-2V6a2 2 0 00-2-2zM4 12h4v2H4v-2zm10 6H4v-2h10v2zm6 0h-4v-2h4v2zm0-4H10v-2h10v2z" /></svg>
                    </button>
                    {showSubtitleMenu && (
                      /* right-0 (physical): the panel sets dir=rtl, and end-0
                         resolves against the element's OWN direction — it
                         anchored the panel to its left edge and pushed it past
                         the player's right edge. */
                      <div dir="rtl" className="absolute bottom-full right-0 z-40 mb-2 w-60 rounded-xl border border-white/10 bg-black/85 p-3 text-xs shadow-card backdrop-blur-xl">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-white">{t.subtitleSettings}</span>
                          <button
                            onClick={() => updateSubtitlePrefs({ size: SUBTITLE_SIZE_DEFAULT, bottom: SUBTITLE_BOTTOM_DEFAULT })}
                            className="shrink-0 text-[10px] font-semibold text-accent hover:underline"
                          >
                            {t.subtitleReset}
                          </button>
                        </div>
                        {/* On/off — mobile's cycle ends at "off"; size and
                            position below are untouched while off. */}
                        <button
                          onClick={() => setSubtitlesOn((v) => !v)}
                          className="mt-3 flex w-full items-center justify-between gap-2 rounded-md bg-white/5 px-2 py-1.5 transition hover:bg-white/10"
                        >
                          <span className="text-white/75">{t.subtitlesLabel}</span>
                          <span className={subtitlesOn ? "font-bold text-accent" : "text-text-muted"}>
                            {subtitlesOn ? t.subtitleOn(subtitleTrackLabel) : t.subtitleOff}
                          </span>
                        </button>
                        <div className="mt-3 flex items-center justify-between gap-2">
                          <span className="shrink-0 text-white/75">{t.subtitleSize}</span>
                          {/* dir=ltr: steppers read − value + in both locales */}
                          <div dir="ltr" className="flex items-center gap-1">
                            <button
                              onClick={() => updateSubtitlePrefs({ size: subtitlePrefs.size - 2 })}
                              className="h-6 w-6 rounded-md bg-white/10 font-bold text-white transition hover:bg-white/20"
                            >
                              −
                            </button>
                            <span className="w-8 text-center tabular-nums text-white/85">{subtitlePrefs.size}</span>
                            <button
                              onClick={() => updateSubtitlePrefs({ size: subtitlePrefs.size + 2 })}
                              className="h-6 w-6 rounded-md bg-white/10 font-bold text-white transition hover:bg-white/20"
                            >
                              +
                            </button>
                          </div>
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <span className="shrink-0 text-white/75">{t.subtitlePosition}</span>
                          <div dir="ltr" className="flex items-center gap-1">
                            <button
                              onClick={() => updateSubtitlePrefs({ bottom: subtitlePrefs.bottom + 2 })}
                              title={t.subtitleUp}
                              className="h-6 w-6 rounded-md bg-white/10 text-white transition hover:bg-white/20"
                            >
                              ▲
                            </button>
                            <button
                              onClick={() => updateSubtitlePrefs({ bottom: subtitlePrefs.bottom - 2 })}
                              title={t.subtitleDown}
                              className="h-6 w-6 rounded-md bg-white/10 text-white transition hover:bg-white/20"
                            >
                              ▼
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* Playback rate */}
                <div className="relative">
                  <button
                    onClick={() => setShowRateMenu((v) => !v)}
                    title={t.playerSpeed}
                    className={`flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-xs font-bold tabular-nums transition ${
                      showRateMenu || playbackRate !== 1 ? "border-accent/50 bg-accent/15 text-white" : "border-white/12 bg-white/[0.07] text-white/90 hover:bg-white/15"
                    }`}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M20.38 8.57l-1.23 1.85a8 8 0 01-.22 7.58H5.07A8 8 0 0115.58 6.85l1.85-1.23A10 10 0 003.35 19a2 2 0 001.72 1h13.85a2 2 0 001.74-1 10 10 0 00-.27-10.44zm-9.79 6.84a2 2 0 002.83 0l5.66-8.49-8.49 5.66a2 2 0 000 2.83z" /></svg>
                    {playbackRate}×
                  </button>
                  {showRateMenu && (
                    <div className="absolute bottom-full end-0 mb-2 w-24 overflow-hidden rounded-xl border border-white/10 bg-black/85 p-1 shadow-card backdrop-blur-xl">
                      <p className="px-2 pb-1 pt-1.5 text-center text-[10px] font-bold text-white/50">{t.playerSpeed}</p>
                      {[0.5, 0.75, 1, 1.25, 1.5, 1.75, 2].map((r) => (
                        <button
                          key={r}
                          onClick={() => setRate(r)}
                          className={`block w-full rounded-lg px-2 py-1.5 text-xs tabular-nums transition hover:bg-white/10 ${
                            playbackRate === r ? "bg-accent/20 font-bold text-accent" : "text-white/80"
                          }`}
                        >
                          {r}×
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                {/* Sleep timer — cycles off → 15 → 30 → 45 → 60 → off */}
                <button
                  onClick={cycleSleepTimer}
                  title={t.sleepTimerShort(sleepEndsAt != null ? sleepMinutes : 15)}
                  className={`flex items-center gap-1 player-btn ${sleepEndsAt != null ? "text-accent" : ""}`}
                >
                  <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3a9 9 0 109 9 7 7 0 01-9-9z" /></svg>
                  {sleepEndsAt != null && (
                    <span className="text-[10px] font-bold tabular-nums">{sleepMinutes}</span>
                  )}
                </button>

                {/* Picture-in-Picture — custom player only (direct streams) */}
                {typeof document !== "undefined" && document.pictureInPictureEnabled && (
                  <button
                    onClick={togglePip}
                    title={t.pip}
                    className={`player-btn ${isPip ? "text-accent" : ""}`}
                  >
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M19 7h-8v6h8V7zm4-4H1v18h22V3zm-2 16H3V5h18v14z" /></svg>
                  </button>
                )}

                {/* رفيق الأنمي — spoiler-safe AI companion */}
                {currentEpNumber != null && (
                  <button
                    onClick={() => setCompanionOpen((o) => !o)}
                    title={t.companion}
                    className={`player-btn ${companionOpen ? "text-accent" : ""}`}
                  >
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l1.9 5.7L19.6 9.6l-5.7 1.9L12 17.2l-1.9-5.7L4.4 9.6l5.7-1.9L12 2zm6.5 12l.9 2.6 2.6.9-2.6.9-.9 2.6-.9-2.6-2.6-.9 2.6-.9.9-2.6z" /></svg>
                  </button>
                )}

                {/* Watch Party — create a room (host) or open the room panel */}
                <button
                  onClick={() => (party.role ? setPartyPanelOpen((o) => !o) : startParty())}
                  title={t.wpPartyBtn}
                  className={`relative player-btn ${party.role ? "text-accent" : ""}`}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M16 11c1.66 0 2.99-1.34 2.99-3S17.66 5 16 5c-1.66 0-3 1.34-3 3s1.34 3 3 3zm-8 0c1.66 0 2.99-1.34 2.99-3S9.66 5 8 5C6.34 5 5 6.34 5 8s1.34 3 3 3zm0 2c-2.33 0-7 1.17-7 3.5V19h14v-2.5c0-2.33-4.67-3.5-7-3.5zm8 0c-.29 0-.62.02-.97.05 1.16.84 1.97 1.97 1.97 3.45V19h6v-2.5c0-2.33-4.67-3.5-7-3.5z" /></svg>
                  {party.members.length > 1 && (
                    <span className="absolute -right-0.5 -top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[9px] font-bold text-black">
                      {party.members.length}
                    </span>
                  )}
                </button>
                {next && !isPartyClient && (
                  <button
                    onClick={() => goNextEpisode(false)}
                    title={t.nextEpisode}
                    className="ms-1 flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full bg-gradient-to-r from-accent to-[#5EEAD4] px-3.5 text-xs font-extrabold text-[#0A0B12] shadow-glow transition hover:brightness-110"
                  >
                    {next.number != null ? t.playerEpisodeN(next.number) : t.nextEpisode}
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M6 18l8.5-6L6 6v12zM16 6h2v12h-2z" /></svg>
                  </button>
                )}
                <button onClick={toggleFs} title="Fullscreen (f)" className="player-btn">
                  {isFullscreen ? (
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z" /></svg>
                  ) : (
                    <svg width="19" height="19" viewBox="0 0 24 24" fill="currentColor"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z" /></svg>
                  )}
                </button>
              </div>
            </div>
          </>
          )
        ) : (
          <div className="flex h-full w-full flex-col items-center justify-center gap-3 text-text-muted">
            {serverError ? (
              <>
                <p className="text-sm text-red-400">Failed to load video servers.</p>
                <button
                  onClick={() => setRetryServersNonce((n) => n + 1)}
                  className="rounded-full bg-accent hover:bg-accent-bright text-black font-bold text-xs px-4 py-2 transition"
                >
                  Retry Loading Servers
                </button>
              </>
            ) : !loadingServers && activeIdx !== null && !userActivated ? (
              <button
                onClick={() => activateServer(activeIdx)}
                className="flex items-center gap-2 rounded-full bg-accent px-6 py-3 text-base font-bold text-black shadow-glow hover:bg-accent-bright transition"
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z" /></svg>
                {t.playDownload}
              </button>
            ) : (
              <>
                {!allBroken && <LogoLoader size={77} />}
                <p className="text-sm">
                  {loadingServers ? t.loadingServers
                    : allBroken ? t.noVideo
                    : status === "resolving" && active ? t.resolving(displayName(active))
                    : t.noVideo}
                </p>
                {allBroken && !loadingServers && (
                  <p className="text-xs text-red-400">CDN servers may be blocked by your ISP. Try a VPN.</p>
                )}
                {status === "resolving" && active && !allBroken && (
                  <button
                    onClick={advanceToNext}
                    className="mt-1 rounded-full border border-white/20 bg-white/5 px-4 py-1.5 text-xs font-semibold text-white hover:border-white/40 hover:bg-white/10"
                  >
                    {t.skipServer}
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {/* HUD pill — skip / sleep-timer feedback (mobile's toast), shown over
            both the custom player and iframe embeds. */}
        {hudToast && (
          <div className="pointer-events-none absolute bottom-24 left-1/2 z-40 -translate-x-1/2 rounded-full border border-white/10 bg-black/80 px-4 py-2 text-xs font-semibold text-white shadow-card backdrop-blur-md">
            {hudToast}
          </div>
        )}
      </div>

      {/* Quick actions row */}
      <div dir="ltr" className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <button
            onClick={() => prev && navTo(prev)}
            disabled={!prev}
            className="flex h-10 items-center gap-2 rounded-control border border-white/10 bg-white/[0.06] px-4 text-sm font-bold text-white transition hover:bg-white/[0.12] disabled:opacity-30"
          >
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M15.41 16.59L10.83 12l4.58-4.59L14 6l-6 6 6 6 1.41-1.41z" /></svg>
            {t.episode} {prev?.number ?? ""}
          </button>
          <button
            onClick={() => next && goNextEpisode(false)}
            disabled={!next}
            className="flex h-10 items-center gap-2 rounded-control bg-accent px-4 text-sm font-extrabold text-on-accent transition hover:bg-accent-bright disabled:bg-white/[0.06] disabled:text-white disabled:opacity-30"
          >
            {t.episode} {next?.number ?? ""}
            <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><path d="M8.59 16.59L13.17 12 8.59 7.41 10 6l6 6-6 6-1.41-1.41z" /></svg>
          </button>
        </div>
        <div className="flex items-center gap-2">
          {/* Offline download */}
          {!isOffline && <button
            onClick={startEpisodeDownload}
            disabled={dlStatus === "downloading" || dlStatus === "resolving" || dlStatus === "completed"}
            title={t.downloadEpisode}
            className="flex items-center gap-1.5 rounded-full border border-white/10 bg-surface px-3 py-1.5 text-xs font-semibold text-white transition hover:border-white/30 disabled:opacity-60"
          >
            <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M12 3v10.55l3.3-3.3 1.4 1.4L12 17.4l-4.7-4.75 1.4-1.4 3.3 3.3V3h2zM5 19h14v2H5z" /></svg>
            {dlStatus === "completed" ? t.downloaded
              : dlStatus === "downloading" ? `${t.downloading} ${Math.round(dlProgress * 100)}%`
              : dlStatus === "resolving" ? t.downloadResolving
              : dlStatus === "failed" ? t.downloadRetry
              : t.download}
          </button>}
          {resolvedAnimeHref && (
            <Link
              to={`/anime/${encodeURIComponent(resolvedAnimeHref)}`}
              className="flex items-center gap-1.5 rounded-full border border-accent/30 bg-accent/10 px-3 py-1.5 text-xs font-semibold text-accent hover:bg-accent/20"
            >
              {t.openAnimePage}
            </Link>
          )}
        </div>
      </div>

      {/* Shared moment / "previously on…" recap / filler notice */}
      {momentSec != null && (
        <div className="flex items-center gap-2 rounded-xl border border-mint/30 bg-mint/10 px-3 py-2.5 text-xs font-semibold text-mint">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></svg>
          {t.momentOpenedFrom(momentFrom, formatClock(momentSec))}
        </div>
      )}
      {recapOffer && !isPartyClient && (
        <div className="rounded-2xl border border-accent/30 bg-accent/[0.08] p-4">
          <div className="flex items-center gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-accent/15 text-accent">
              <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M12 2l1.9 5.7L19.6 9.6l-5.7 1.9L12 17.2l-1.9-5.7L4.4 9.6l5.7-1.9L12 2z" /></svg>
            </span>
            <div className="min-w-0 flex-1">
              <p className="text-[15px] font-bold leading-6 text-white">
                {recapOffer.kind === "gap" ? t.recapGapTitle(recapOffer.days) : t.recapJumpTitle(currentEpNumber ?? 0)}
              </p>
              <p className="text-xs text-text-muted">{t.recapSub}</p>
            </div>
            <button
              type="button"
              onClick={dismissRecap}
              aria-label={t.cancel}
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-text-muted transition hover:bg-white/10 hover:text-white"
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" aria-hidden><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
          {recapState === "idle" && (
            <button
              type="button"
              onClick={loadRecap}
              className="mt-3 flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-accent text-sm font-bold text-on-accent transition hover:bg-accent-bright"
            >
              {t.recapCta}
            </button>
          )}
          {recapState === "loading" && (
            <div className="mt-3 flex h-11 items-center justify-center gap-2 text-sm text-text-secondary">
              <LogoLoader size={24} />
              {t.recapLoading}
            </div>
          )}
          {recapState === "done" && (
            <div className="mt-3 space-y-2 text-sm leading-7 text-text-secondary">
              <AnswerText text={recapText} />
              <p className="text-xs font-semibold text-accent">{t.recapReady}</p>
            </div>
          )}
          {recapState === "error" && (
            <div className="mt-3 flex items-center gap-3">
              <p className="flex-1 text-xs text-text-secondary">{recapError}</p>
              <button type="button" onClick={loadRecap} className="rounded-lg bg-white/10 px-3.5 py-2 text-xs font-bold text-white hover:bg-white/15">
                {t.retry}
              </button>
            </div>
          )}
        </div>
      )}
      {isSkippable(currentEpKind) && (
        <div className="flex items-center justify-between gap-3 rounded-2xl border border-gold/30 bg-gold/10 px-4 py-3">
          <p className="text-[13px] font-semibold text-gold">{t.fillerThisEp}</p>
          {nextCanonNum != null && !isPartyClient && (
            <button
              type="button"
              onClick={skipFillerNow}
              className="flex shrink-0 items-center gap-1.5 rounded-lg bg-gold px-3 py-2 text-xs font-bold text-bg transition hover:brightness-110"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" aria-hidden><path d="M6 18l8.5-6L6 6v12zM16 6h2v12h-2z" /></svg>
              {t.fillerSkipTo(nextCanonNum)}
            </button>
          )}
        </div>
      )}

      {/* Server picker */}
      <section className="space-y-2">
        <div className="flex items-center justify-between gap-3">
          <h2 className="flex items-center gap-2 font-display text-sm font-bold uppercase tracking-wider text-text-secondary">
            {t.servers} ({sortedServers.length})
            {(loadingServers || searchingMoreServers) && (
              <LogoLoader size={22} />
            )}
          </h2>
          <button
            onClick={refreshServers}
            disabled={loadingServers}
            title={t.refreshServers}
            className="flex items-center gap-1.5 rounded-full border border-white/10 bg-surface px-3 py-1.5 text-xs font-semibold text-text-secondary transition hover:border-white/30 hover:text-white disabled:opacity-40 disabled:hover:border-white/10"
          >
            {loadingServers ? <LogoLoader size={22} /> : (
            <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor">
              <path d="M17.65 6.35A7.958 7.958 0 0012 4c-4.42 0-7.99 3.58-7.99 8s3.57 8 7.99 8c3.73 0 6.84-2.55 7.73-6h-2.08A5.99 5.99 0 0112 18c-3.31 0-6-2.69-6-6s2.69-6 6-6c1.66 0 3.14.69 4.22 1.78L13 11h7V4l-2.35 2.35z" />
            </svg>
            )}
            {t.refreshServers}
          </button>
        </div>
        {searchingMoreServers && sortedServers.length > 0 && (
          <p className="text-xs text-text-muted">{t.loadingMoreServers}</p>
        )}
        {sortedServers.length === 0 && !loadingServers ? (
          searchingMoreServers ? (
            <p className="text-text-muted">{t.loadingMoreServers}</p>
          ) : (
            <p className="text-text-muted">{t.noServers}</p>
          )
        ) : (
          <div className="flex flex-wrap gap-2">
            {sortedServers.map((s, i) => {
              const broken = brokenIds.has(serverFailureKey(s));
              return (
                <button
                  key={s.id}
                  onClick={() => {
                    if (broken) setBrokenIds((prev) => { const c = new Set(prev); c.delete(serverFailureKey(s)); return c; });
                    // Manual pick: give the walk a fresh backoff budget.
                    autoSwitchCountRef.current = 0;
                    manualPickUrlRef.current = s.iframeUrl;
                    activateServer(i);
                  }}
                  className={`rounded-full border px-3 py-1.5 text-xs font-semibold transition ${
                    activeIdx === i
                      ? "border-accent bg-accent text-black"
                      : broken
                      ? "border-white/5 bg-bg text-text-muted line-through hover:text-white"
                      : "border-white/10 bg-surface text-text-secondary hover:border-white/30 hover:text-white"
                  }`}
                >
                  {displayName(s)}
                  {s.source && (
                    <span className="ms-1.5 opacity-60">· {s.source === "anime4up" ? "4up" : s.source === "anime3rb" ? "3rb" : s.source === "offline" ? "offline" : "wit"}</span>
                  )}
                  {activeIdx !== i && !broken && healthBadge(s)}
                </button>
              );
            })}
          </div>
        )}
      </section>
      </div>

      {/* Episode list sidebar — all episodes, selectable. Highlights the one
          currently playing and scrolls/jumps the player on click. */}
      {siblings.length > 0 && (
        <aside className="w-full shrink-0 lg:sticky lg:top-[calc(var(--tb)+5rem)] lg:max-h-[calc(100vh-6rem-var(--tb))] lg:w-72">
          <h2 className="mb-2 font-display text-sm font-bold uppercase tracking-wider text-text-secondary">
            {t.allEpisodes} ({siblings.length})
          </h2>
          <div className="grid grid-cols-5 gap-1.5 overflow-y-auto pe-1 lg:grid-cols-4 lg:max-h-[calc(100vh-9rem-var(--tb))]">
            {[...siblings]
              .sort((a, b) => (a.number ?? 0) - (b.number ?? 0))
              .map((ep) => {
                const isCurrent = currentEpNumber != null && ep.number === currentEpNumber;
                return (
                  <button
                    key={ep.href || ep.number}
                    onClick={() => !isCurrent && navTo(ep)}
                    title={ep.title}
                    className={`rounded-md border px-2 py-2 text-center text-xs font-semibold tabular-nums transition ${
                      isCurrent
                        ? "border-accent bg-accent text-black"
                        : "border-white/10 bg-surface text-text-secondary hover:border-white/30 hover:text-white"
                    }`}
                  >
                    {ep.number ?? "•"}
                  </button>
                );
              })}
          </div>
        </aside>
      )}
      <DownloadPicker
        visible={downloadMeta !== null}
        meta={downloadMeta}
        onClose={() => setDownloadMeta(null)}
      />
      {/* رفيق الأنمي — spoiler-safe AI companion drawer. keyed by episode so
          its chat state resets per episode. In fullscreen only the player's
          subtree is painted, so the drawer is portaled into it — otherwise the
          control-bar button "did nothing" while fullscreen. */}
      {companionOpen && currentEpNumber != null && createPortal(
        <CompanionPanel
          key={episodeUrl}
          title={companionCtx.title || meta.episodeTitle || t.companion}
          spoilerBound={currentEpNumber}
          episodeTitle={meta.episodeTitle || undefined}
          seasonNumber={companionCtx.season || undefined}
          altTitle={companionCtx.altTitle || undefined}
          onClose={() => setCompanionOpen(false)}
        />,
        (isFullscreen && playerRef.current) || document.body,
      )}
    </div>
  );
}
