import { supplementEpisodes, isOfficialFallback, witRows } from "./supplementalEpisodes";
import { measureServerSpeed, recordUnresponsive, recordReachable } from "./linkSpeed";
import { storage } from "./storage";
import { matchWitanimeTitle, resolveWitanimeEpisode } from "./witanimeMatch";
import { fuzzyScore, sourceSearchQueries } from "./fuzzy";
import {
  scrapeWitanimeHome,
  fetchWitHomeDirect,
  fetchWitNewEpisodesDirect,
  scrapeEpisodesPage,
  scrapeSearch,
  fetchAnime4upRecentPageDirect,
  scrapeAnime4upDetailDirect,
  scrapeGenre,
  scrapeAllAnime,
  scrapeVideoServers,
  scrapeAnime4upServersDirect,
  scrapeAnime4upEpisodePageDirect,
  scrapeWitanimeEpisodePageDirect,
  subscribeWitanimePartial,
  searchAnime4upDirect,
  searchAnime4upDirectList,
  searchWitanimeDirectList,
  scrapeAnime4upEpisodesDirect,
  findUp4EpisodeAcrossPages,
  findCrossSourceUrl,
  searchAnime3rbDirect,
  searchAnime3rbCatalog,
  searchAnime3rbCatalogFuzzy,
  searchAnime3rbFamily,
  scrapeAnime3rbEpisodeServers,
  scrapeAnime3rbTitlePage,
  anime3rbExactSlugs,
  isAnime3rbBlocked,
  tm_seasonNum,
  type RawServer,
} from "./scraper";
import { getAltTitles, clearAltTitlesCache } from "./altTitles";
import { getAnimeYearType, clearAnimeYearTypeCache, getAniListAltTitles } from "./airing";
import { animeTitleKey } from "./history";
import { createRequestCache, withTimeout } from "./requestCache";
import { writeCloudHome, readCloudHome } from "./homeCloudCache";
import { readCloudMetadata, writeCloudMetadata } from "./metadataCache";
import {
  anime4upEpisodeUrl,
  canonicalUp4Url,
  isUp4Url,
  episodeNumberFromUrl,
  mergePlayableServers,
  mergeVideoServers,
  normalizeServerUrl,
  isResolvedDownloadServer,
  selectDownloadCandidates,
  selectServerCandidates,
  selectWarmupServers,
  serverCandidateSignature,
  validateMediaUrl,
  videoContentType,
} from "./videoProviders";

const HOME_CACHE_KEY = "@home_cache_v3";
// Served (stale-while-revalidate) for up to a week; revalidated in the
// background once older than HOME_FRESH_MS.
const HOME_CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
const HOME_FRESH_MS = 5 * 60 * 1000;
const DETAIL_CACHE_PREFIX = "@detail_v5:";
const DETAIL_CACHE_TTL = 30 * 60 * 1000;
const UP4_CACHE_PREFIX = "@up4_eps_v3:";
const UP4_CACHE_TTL = 24 * 60 * 60 * 1000;
// Resolved Witanime ANIME pages per source title (see fetchCompleteVideoServers).
// Remembers what a free-text search resolved to so later episodes of the same
// anime skip the site's rate-limited /search and only fetch the anime page.
const WIT_ANIME_CACHE_PREFIX = "@wit_anime_v1:";

async function readCache<T>(key: string, ttlMs: number): Promise<T | null> {
  try {
    const raw = await storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (Date.now() - parsed.ts > ttlMs) return null;
    return parsed.data as T;
  } catch { return null; }
}
async function readCacheEntry<T>(key: string, ttlMs: number): Promise<{ ts: number; data: T } | null> {
  try {
    const raw = await storage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || Date.now() - parsed.ts > ttlMs) return null;
    return { ts: parsed.ts, data: parsed.data as T };
  } catch { return null; }
}
async function writeCache(key: string, data: unknown) {
  try { await storage.setItem(key, JSON.stringify({ ts: Date.now(), data })); } catch {}
}

export interface FeaturedItem { title: string; href: string; image: string | null; description: string | null; genres: string[]; }
export interface AnimeItem { title: string; href: string; image: string; type: string | null; status: string | null; description: string | null; rating: string | null; isNew: boolean; sources?: string[]; sourceHrefs?: Record<string, string>; }
export interface MergedAnimeItem extends AnimeItem { sources: string[]; sourceHrefs: Record<string, string>; }
export interface EpisodeItem { title: string; href: string; image: string; animeTitle: string; animeHref: string; isNew: boolean; }
export interface HomeSection { id: string; title: string; type: "anime" | "episode"; items: (AnimeItem | EpisodeItem)[]; }
export interface Episode { title: string; number: number; type: string; screenshot: string; href: string | null; }
export interface AnimeDetail { title: string; poster: string; banner: string; synopsis: string; genres: string[]; rating: string | null; metadata: Record<string, string>; externalLinks: { label: string; href: string }[]; totalEpisodes: number; episodes: Episode[]; }
export interface VideoServer { id: string; name: string; iframeUrl: string; provider: string; videoUrl?: string; source?: string; }
export interface SearchResult { title: string; href: string; image: string; type?: string; status?: string; synopsis?: string; }

function imgOrEmpty(s: string | null | undefined): string { return s ?? ""; }
export function getProxyUrl(videoUrl: string): string { return videoUrl; }

// Strip the SEO boilerplate the source sites bake into an anime page's "story"
// field so the detail screen never shows junk like "تحميل ومشاهدة جميع حلقات …".
// A real Arabic synopsis is kept intact; pure boilerplate collapses to "".
const SYNOPSIS_JUNK =
  /تحميل\s*و?\s*مشاهدة|مشاهدة\s*و?\s*تحميل|اون\s*لاين|أون\s*لاين|أونلاين|بجودة\s*عالية|جميع\s*حلقات|anime3rb|anime4up|witanime|أنمي\s*عرب|انمي\s*عرب|حصرياً\s*على/i;
function cleanSynopsis(raw: string | null | undefined): string {
  let s = (raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(/^\s*(?:قصة\s*(?:الأنمي|الانمي)?|القصة|story|synopsis)\s*[:：\-–]?\s*/i, "").trim();
  if (SYNOPSIS_JUNK.test(s)) {
    const kept = s
      .split(/[.!؟\n]+/)
      .map((p) => p.trim())
      .filter((p) => p && !SYNOPSIS_JUNK.test(p));
    s = kept.join(". ").trim();
  }
  return s.length < 25 ? "" : s;
}

// Strip the SEO/source decoration the sites bake into an anime's TITLE — a
// leading "أنمي" word, a trailing "مترجم"/"مدبلج", a site-name suffix — so the
// detail page shows just the anime's name (and the downstream Jikan/AniList
// lookups resolve to the right entry). Clean titles pass through unchanged.
function cleanAnimeTitle(raw: string | null | undefined): string {
  let s = (raw || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  s = s.replace(/\s*[|–—\-]\s*(?:anime3rb|anime4up|witanime)\b.*$/i, "").trim();
  s = s.replace(/^(?:مشاهدة|تحميل|جميع\s*(?:حلقات|الحلقات)|أنمي|انمي|انيمي)\s+/g, "").trim();
  s = s.replace(/^(?:أنمي|انمي|انيمي)\s+/g, "").trim();
  for (let i = 0; i < 3; i++) {
    s = s.replace(/\s*(?:مترجمة?|مدبلجة?|اون\s*لاين|أون\s*لاين|أونلاين|بجودة\s*عالية|كامل[ةه]?)\s*$/g, "").trim();
  }
  return s.replace(/\s+/g, " ").trim();
}

type HomePayload = { success: boolean; data: { featured: FeaturedItem[]; sections: HomeSection[] } };
let homeFreshInFlight: Promise<HomePayload> | null = null;

// The ids the home feed renders, in display order — the same set the mobile
// app shows. A cached payload carrying the retired "trending"/"tv_series"/
// "movies" rails is treated as stale and re-scraped.
export const HOME_SECTION_IDS = ["recently_updated", "latest_movies", "top_animes", "top_movies"];

// A home payload is only worth caching/showing if it actually carries content.
// An empty scrape (cold window / un-cleared Cloudflare) frozen for the cache TTL
// is what makes the app open to "zero content", so gate reads and writes on it.
function homeHasContent(p: HomePayload | null | undefined): p is HomePayload {
  return !!p?.data && Array.isArray(p.data.featured) && Array.isArray(p.data.sections) &&
    (p.data.featured.length > 0 || p.data.sections.length > 0);
}

function homeIsCurrentShape(p: HomePayload): boolean {
  return p.data.sections.every((s) => HOME_SECTION_IDS.includes(s.id));
}

type HomeSource = {
  featured?: any[];
  animes?: any[];
  episodes?: any[];
  latestMovies?: any[];
  topAnimes?: any[];
  topMovies?: any[];
};

// Build the home feed from witanime's own home rails, in display order: the
// newest episodes first, then latest movies, most-watched animes and
// most-watched movies (mirrors mobile lib/api.ts buildHomePayload). A rail the
// source did not render is simply omitted.
function buildHomePayload(src: HomeSource): HomePayload {
  const featured: FeaturedItem[] = (src.featured ?? []).filter((f: any) => f?.href && f?.title);
  const recentEpisodes: EpisodeItem[] = (src.episodes ?? []).map((e: any) => ({
    title: e.title, href: e.href, image: imgOrEmpty(e.image),
    animeTitle: e.animeTitle, animeHref: e.animeHref, isNew: !!e.isNew,
  }));
  const toAnimeItems = (cards: any[] | undefined): AnimeItem[] => (cards ?? []).map((c: any) => ({
    title: c.title, href: c.href, image: imgOrEmpty(c.image),
    type: c.type ?? null, status: c.status ?? null, description: c.description ?? null,
    rating: c.rating ?? null, isNew: !!c.isNew,
  }));
  const sections: HomeSection[] = [];
  if (recentEpisodes.length > 0) sections.push({ id: "recently_updated", title: "Recently Updated", type: "episode", items: recentEpisodes });
  const rails: [string, string, any[] | undefined][] = [
    ["latest_movies", "Latest Movies", src.latestMovies],
    ["top_animes", "Most Watched Animes", src.topAnimes],
    ["top_movies", "Most Watched Movies", src.topMovies],
  ];
  for (const [id, title, cards] of rails) {
    const items = toAnimeItems(cards);
    if (items.length > 0) sections.push({ id, title, type: "anime", items });
  }
  return { success: true, data: { featured: featured.slice(0, 6), sections } };
}

// One episode card per anime (the primary source's newest), in source order.
// The same anime carries a different animeHref per source, so de-dupe on the
// normalized title too.
function mergeRecentEpisodes<T extends { href?: string | null; animeHref?: string | null; animeTitle?: string | null }>(
  primary: readonly T[],
  fallback: readonly T[],
): T[] {
  const seenHref = new Set<string>();
  const seenTitle = new Set<string>();
  const out: T[] = [];
  for (const ep of [...primary, ...fallback]) {
    const hrefKey = (ep.animeHref || ep.href || "").toLowerCase().replace(/\/+$/, "").trim();
    const titleKey = animeTitleKey(ep.animeTitle || "");
    if ((hrefKey && seenHref.has(hrefKey)) || (titleKey && seenTitle.has(titleKey))) continue;
    if (hrefKey) seenHref.add(hrefKey);
    if (titleKey) seenTitle.add(titleKey);
    out.push(ep);
  }
  return out;
}

function sourceHomeHasContent(home: HomeSource | null | undefined): home is HomeSource {
  return !!home && ((home.featured?.length ?? 0) > 0 || (home.animes?.length ?? 0) > 0 || (home.episodes?.length ?? 0) > 0);
}

async function fetchHomeFresh(): Promise<HomePayload> {
  // Fast path: read witanime's home HTML directly (sub-second, no headless
  // window cold-start / Cloudflare-clear). Fall back to the headless scrape
  // only when the direct fetch comes back empty.
  let home: HomeSource | null = await fetchWitHomeDirect().catch(() => null);
  if (!sourceHomeHasContent(home)) {
    const viaWindow = await withTimeout(scrapeWitanimeHome().catch(() => null), 20_000, null);
    home = sourceHomeHasContent(viaWindow) ? viaWindow : null;
  }
  // Witanime's own "أحدث الحلقات" rail leads the feed — it is the canonical
  // newest-first order. anime4up's archive often leads with a batch upload of
  // an older show, so it is only used when witanime is unreachable.
  const up4 = home ? null : await fetchAnime4upRecentPageDirect(1).catch(() => null);
  if (!home && !up4?.episodes.length) throw new Error("Home content unavailable");
  const base: HomeSource = home ?? { featured: [], animes: [], episodes: [] };
  const episodes = mergeRecentEpisodes(base.episodes ?? [], up4?.episodes ?? []);
  const result = buildHomePayload({ ...base, episodes });
  if (homeHasContent(result)) {
    void writeCache(HOME_CACHE_KEY, result);
    // Scout upload: successful live scrapes seed the crowdsourced cloud cache
    // (shared with mobile) so devices whose ISP blocks every source still get
    // a home feed.
    void writeCloudHome(result);
  }
  return result;
}

function fetchHomeFreshShared(): Promise<HomePayload> {
  if (homeFreshInFlight) return homeFreshInFlight;
  homeFreshInFlight = fetchHomeFresh().finally(() => { homeFreshInFlight = null; });
  return homeFreshInFlight;
}

// Cheap change detector for the SWR push: a new episode / new rail lead item
// always alters a section's item count or its first item.
function homeSignature(p: HomePayload): string {
  return (
    p.data.sections.map((s) => `${s.id}:${s.items.length}:${s.items[0]?.href || ""}`).join("|") +
    "#" + (p.data.featured[0]?.href || "")
  );
}

export async function fetchHome(
  onUpdated?: (p: HomePayload) => void,
  options: { forceRefresh?: boolean } = {},
): Promise<HomePayload> {
  // Stale-while-revalidate: return the cached payload immediately, then
  // revalidate in the background when it is older than the freshness window
  // (or on an explicit refresh). A visibly different fresh scrape is pushed to
  // the open screen via onUpdated — new episodes appear without a reload.
  const entry = await readCacheEntry<HomePayload>(HOME_CACHE_KEY, HOME_CACHE_TTL);
  const cached = entry?.data ?? null;
  if (homeHasContent(cached) && homeIsCurrentShape(cached)) {
    const stale = !entry || Date.now() - entry.ts > HOME_FRESH_MS;
    if (options.forceRefresh || stale || homeFreshInFlight) {
      void fetchHomeFreshShared()
        .then((fresh) => {
          if (onUpdated && homeHasContent(fresh) && homeSignature(fresh) !== homeSignature(cached)) onUpdated(fresh);
        })
        .catch(() => {});
    }
    return cached;
  }
  try {
    const fresh = await fetchHomeFreshShared();
    if (homeHasContent(fresh)) return fresh;
    throw new Error("Home content unavailable");
  } catch (e) {
    // Last-resort failover: a crowdsourced home feed uploaded by another device.
    const cloud = await readCloudHome<HomePayload>().catch(() => null);
    if (homeHasContent(cloud)) {
      return { ...cloud, data: { ...cloud.data, sections: cloud.data.sections.filter((s) => HOME_SECTION_IDS.includes(s.id)) } };
    }
    throw e;
  }
}

// Drop the home cache so the next fetchHome() re-scrapes from scratch instead
// of replaying an empty/stale list. Used by the header refresh button when the
// page came up without its animes (failed first scrape on startup).
export async function clearHomeCache(): Promise<void> {
  try { await storage.removeItem(HOME_CACHE_KEY); } catch {}
}

const xsourceCache: Map<string, { url: string | null; ts: number }> = new Map();
const XSOURCE_TTL = 24 * 60 * 60 * 1000;

function searchVariants(title: string): string[] {
  // Drop bracketed/parenthetical notes and collapse whitespace.
  const cleaned = title.replace(/[\(\[][^\)\]]*[\)\]]/g, "").replace(/\s+/g, " ").trim();
  const variants = new Set<string>();
  const add = (s: string) => { const t = (s || "").replace(/\s+/g, " ").trim(); if (t) variants.add(t); };

  // Full cleaned title first — when it matches it's the most precise.
  add(cleaned);
  // anime4up's search returns ZERO results when the query carries a long
  // subtitle after a colon ("… 4th Season: 2-nensei-hen 1 Gakki") or trailing
  // punctuation ("Tadaima Ojamasaremasu!"). Emit cleaner — but still specific —
  // variants BEFORE the crude word-count truncations so the FIRST hit is a
  // precise, correctly-scored match instead of a lucky first-word result that
  // can resolve to the wrong anime. Candidates are always scored against the
  // FULL title by the caller, so a too-broad variant can't mis-match.
  add(cleaned.split(/\s*[:：]\s*/)[0]);              // strip ": subtitle"
  add(cleaned.split(/\s+[-–—]\s+/)[0]);             // strip " - subtitle"
  add(cleaned.replace(/[^\p{L}\p{N} ]+/gu, " "));   // strip stray punctuation (!, ., …)

  // Parenthesized alternative names: witanime often appends the romaji
  // original in parens ("The Beginning After the End Season 2 (Saikyou no
  // Ousama Nidome no Jinsei wa Nani wo Suru Season 2)") and anime4up indexes
  // the anime ONLY under the romaji name — every English-title query returns
  // zero results. Candidates are still scored against the FULL title, whose
  // tokens include the parenthesized words, so this can't mis-match.
  const reParen = /[\(\[]([^\)\]]+)[\)\]]/g;
  let pm: RegExpExecArray | null;
  while ((pm = reParen.exec(title))) {
    const inner = pm[1].trim();
    if (!inner) continue;
    add(inner);
    add(inner.split(/\s*[:：]\s*/)[0]);
    // The long-query-returns-zero quirk applies to the alt name too
    // (the full "Saikyou no Ousama Nidome no Jinsei wa Nani wo Suru Season 2"
    // finds nothing; "Saikyou no Ousama" finds it), so truncate it as well.
    const iw = inner.split(/\s+/);
    if (iw.length > 3) add(iw.slice(0, 3).join(" "));
    if (iw.length > 2) add(iw.slice(0, 2).join(" "));
  }

  // Last-resort progressive head truncations.
  const words = cleaned.split(/\s+/);
  if (words.length > 3) add(words.slice(0, 3).join(" "));
  if (words.length > 2) add(words.slice(0, 2).join(" "));
  if (words.length > 1) add(words[0]);
  return Array.from(variants);
}

async function getCrossSourceUrl(title: string, primary: "witanime" | "anime4up"): Promise<string | null> {
  const key = `${primary}:${title.toLowerCase().trim()}`;
  const hit = xsourceCache.get(key);
  if (hit && Date.now() - hit.ts < XSOURCE_TTL) return hit.url;
  let url: string | null = null;
  // Fast lane: when the target is anime4up, search its static HTML directly.
  // The headless render trips anime4up's ad redirects / JS gates and often
  // returns an empty result (so even "One Piece" gets no cross-source match).
  if (primary === "witanime") {
    for (const v of searchVariants(title)) {
      try {
        // Search with the (possibly truncated) variant but score candidates
        // against the full title so season disambiguation survives.
        const direct = await searchAnime4upDirect(v, title);
        if (direct) { url = direct; break; }
      } catch { /* fall through to headless */ }
    }
    if (url) {
      console.info(`[cross-source] direct anime4up match for "${title}": ${url}`);
      xsourceCache.set(key, { url, ts: Date.now() });
      return url;
    }
    console.info(`[cross-source] direct search found nothing for "${title}", trying headless`);
  }
  for (const v of searchVariants(title)) {
    // Retry up to 3 times on network failure — anime4up is intermittently
    // unreachable so a single timeout shouldn't kill the lookup.
    // Wait 8s between retries to give the network time to recover.
    url = await findCrossSourceUrl(v, primary).catch(async () => {
      await new Promise((r) => setTimeout(r, 8000));
      return findCrossSourceUrl(v, primary).catch(async () => {
        await new Promise((r) => setTimeout(r, 8000));
        return findCrossSourceUrl(v, primary).catch(async () => {
          await new Promise((r) => setTimeout(r, 8000));
          return findCrossSourceUrl(v, primary).catch(() => null);
        });
      });
    });
    if (url) break;
  }
  if (!url) console.warn(`[cross-source] no match for "${title}" on ${primary === "witanime" ? "anime4up" : "witanime"}`);
  // Only cache successful hits — null entries poison the cache and
  // prevent retries when anime4up comes back online.
  if (url) xsourceCache.set(key, { url, ts: Date.now() });
  return url;
}

function titleFromSlug(url: string): string {
  try { const slug = decodeURIComponent(new URL(url).pathname.replace(/\/$/, "").split("/").pop() || ""); return slug.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim(); } catch { return ""; }
}

type EpisodesPayload = { success: boolean; data: AnimeDetail & { episodes4up?: Episode[]; merged?: { anime4up: string } | null; up4Hint?: string | null; }; };

async function fetchEpisodesFresh(animeUrl: string): Promise<EpisodesPayload> {
  // anime3rb anime pages aren't witanime/anime4up shaped, so they're scraped via
  // the static title-page parser. This lets anime that live ONLY on anime3rb
  // (surfaced by search) open as a first-class detail page with a playable list.
  if (/anime3rb\.com/i.test(animeUrl)) {
    const a = await scrapeAnime3rbTitlePage(animeUrl);
    // An anime3rb-only search hit whose title page won't parse (Cloudflare, or a
    // catalog entry with no episodes uploaded yet) would otherwise render a blank
    // detail — the "shows in search but the page is empty" symptom. Resolve the
    // same title to its witanime page instead: that page merges all three
    // sources' episodes (matches the mobile app, which never dead-ends on an
    // anime3rb-only card). Only pay this lookup when anime3rb yields nothing.
    if (!a || a.episodes.length === 0) {
      const lookupTitle = cleanAnimeTitle(a?.title) || titleFromSlug(animeUrl);
      const witUrl = lookupTitle
        ? await findCrossSourceUrl(lookupTitle, "anime4up").catch(() => null)
        : null;
      if (witUrl) {
        const p = await fetchEpisodesFresh(witUrl);
        // Cache under the anime3rb key too so revisits skip the headless lookup.
        void writeCache(DETAIL_CACHE_PREFIX + animeUrl, p);
        return p;
      }
    }
    const payload: EpisodesPayload = {
      success: !!a,
      data: {
        title: cleanAnimeTitle(a?.title), poster: a?.poster || "", banner: a?.poster || "",
        synopsis: cleanSynopsis(a?.synopsis), genres: a?.genres || [], rating: null,
        metadata: {}, externalLinks: [], totalEpisodes: a?.episodes.length || 0,
        episodes: a?.episodes || [], episodes4up: [], merged: null, up4Hint: null,
      },
    };
    if (a) {
      void writeCache(DETAIL_CACHE_PREFIX + animeUrl, payload);
      if (payload.data.episodes.length > 0)
        void writeCloudMetadata(animeUrl, payload, payload.data.episodes.length, payload.data.title);
    }
    return payload;
  }
  const d = isUp4Url(animeUrl)
    ? (await scrapeAnime4upDetailDirect(animeUrl).catch(() => null)) || await scrapeEpisodesPage(animeUrl)
    : /witanime/i.test(animeUrl)
      ? await Promise.any([
          scrapeEpisodesPage(animeUrl),
          (async () => {
            const title = titleFromSlug(animeUrl);
            const url = await searchAnime4upDirect(title);
            const alternate = url ? await scrapeAnime4upDetailDirect(url, true) : null;
            if (!alternate || fuzzyScore(title, alternate.title) < 0.75 || tm_seasonNum(title) !== tm_seasonNum(alternate.title))
              throw new Error("Matching anime details unavailable");
            return { ...alternate, up4Url: url };
          })(),
        ]).catch(() => { throw new Error("Anime details unavailable. Please retry."); })
      : await scrapeEpisodesPage(animeUrl);
  const payload: EpisodesPayload = {
    success: true,
    data: { title: cleanAnimeTitle(d.title) || titleFromSlug(animeUrl), poster: d.poster, banner: d.poster, synopsis: cleanSynopsis(d.synopsis), genres: d.genres, rating: null, metadata: {}, externalLinks: [], totalEpisodes: d.episodes.length, episodes: d.episodes, episodes4up: [], merged: null, up4Hint: d.up4Url ?? null },
  };
  void writeCache(DETAIL_CACHE_PREFIX + animeUrl, payload);
  if (payload.data.episodes.length > 0)
    void writeCloudMetadata(animeUrl, payload, payload.data.episodes.length, payload.data.title);
  return payload;
}

// Cheap change detector for the detail-page SWR push: a newly-aired episode
// changes the episode count (and a lead href), so this catches every visible
// update without deep-comparing the whole payload.
function detailSignature(p: EpisodesPayload): string {
  const eps = p.data.episodes;
  return `${p.data.totalEpisodes}:${eps.length}:${eps[0]?.href || ""}:${eps[eps.length - 1]?.href || ""}`;
}

async function missingWitEpisodes(title: string): Promise<Episode[]> {
  const cards = await searchWitanimeDirectList(title);
  if (!cards?.length) return [];
  const page = matchWitanimeTitle([title], cards, tm_seasonNum);
  if (!page || !/^https:\/\/(?:www\.)?witanime\.[a-z]+\/anime\//i.test(page)) return [];
  const html = await window.pantoufa.fetchHtml(page, "https://witanime.site/", { attempts: 1, timeoutMs: 8000 });
  return html ? witRows(html, page) : [];
}

export async function fetchEpisodes(animeUrl: string, onUpdated?: (p: EpisodesPayload) => void): Promise<EpisodesPayload> {
  // Re-clean the title on every return so entries cached by an older build (with
  // the "أنمي … مترجم" decoration) display cleanly too.
  let revision = 0;
  const clean = (p: EpisodesPayload): EpisodesPayload => {
    const generation = ++revision;
    const enrich = (detail: typeof p.data) => {
      if (!p.success || /\/movie\/|stardima\.com/i.test(animeUrl)) return detail;
      return supplementEpisodes(detail, animeUrl, () => missingWitEpisodes(detail.title), onUpdated ? data => {
        if (generation === revision) onUpdated({ ...p, data });
      } : undefined);
    };
    if (p?.data) return { ...p, data: enrich({ ...p.data, title: cleanAnimeTitle(p.data.title) }) };
    return p;
  };
  // Return the cached payload instantly, then revalidate in the background and
  // PUSH the fresh payload to the open screen when it visibly changed, so a
  // newly-aired episode shows without a manual refresh.
  const cached = await readCache<EpisodesPayload>(DETAIL_CACHE_PREFIX + animeUrl, DETAIL_CACHE_TTL);
  if (cached) {
    void fetchEpisodesFresh(animeUrl)
      .then((fresh) => {
        if (onUpdated && fresh?.data && detailSignature(fresh) !== detailSignature(cached))
          onUpdated(clean(fresh));
      })
      .catch(() => {});
    return clean(cached);
  }
  // Second tier: crowdsourced cloud metadata (community-verified entries served
  // instantly, then silently revalidated) before paying for a live scrape.
  const cloud = await readCloudMetadata<EpisodesPayload>(animeUrl).catch(() => null);
  if (cloud?.payload) {
    void fetchEpisodesFresh(animeUrl)
      .then((fresh) => {
        if (onUpdated && fresh?.data && detailSignature(fresh) !== detailSignature(cloud.payload))
          onUpdated(clean(fresh));
      })
      .catch(() => {});
    return clean(cloud.payload);
  }
  return clean(await fetchEpisodesFresh(animeUrl));
}

export async function fetchEpisodesUp4(animeUrl: string, title: string | null, up4Hint?: string | null): Promise<{ merged: { anime4up: string } | null; episodes4up: Episode[] }> {
  animeUrl = canonicalUp4Url(animeUrl);
  const isAnime4up = isUp4Url(animeUrl);
  if (isAnime4up) { const d = await scrapeEpisodesPage(animeUrl).catch(() => null); return { merged: { anime4up: animeUrl }, episodes4up: d?.episodes ?? [] }; }
  const cacheKey = UP4_CACHE_PREFIX + animeUrl;
  const cached = await readCache<{ merged: { anime4up: string } | null; episodes4up: Episode[] }>(cacheKey, UP4_CACHE_TTL);
  if (cached) return cached;
  let crossUrl: string | null = up4Hint ?? null;
  if (!crossUrl) { const lookupTitle = title || titleFromSlug(animeUrl); if (lookupTitle) crossUrl = await getCrossSourceUrl(lookupTitle, "witanime").catch(() => null); }
  if (!crossUrl) return { merged: null, episodes4up: [] };
  let episodes4up: Episode[] = [];
  // Fast lane: parse the episode list from anime4up's static HTML. Falls back
  // to the headless scrape (with one retry) only when the direct parse is empty.
  try {
    episodes4up = await scrapeAnime4upEpisodesDirect(crossUrl);
  } catch { /* fall through */ }
  if (episodes4up.length === 0) {
    // Retry episode scraping once on failure — anime4up is intermittently slow
    try {
      episodes4up = (await scrapeEpisodesPage(crossUrl)).episodes;
    } catch {
      await new Promise((r) => setTimeout(r, 5000));
      try { episodes4up = (await scrapeEpisodesPage(crossUrl)).episodes; } catch {}
    }
  }
  const result = { merged: { anime4up: crossUrl }, episodes4up };
  // Only cache a populated episode list. anime4up is flaky and frequently
  // returns an empty list on the first try; caching that empty result for 24h
  // would block every later attempt (and the manual refresh) from ever landing
  // the anime4up siblings — exactly why some anime "never" show anime4up servers.
  if (episodes4up.length > 0) void writeCache(cacheKey, result);
  return result;
}

// Public resolver for an anime's Witanime page (or null). The detail page only
// knows the Witanime URL when the anime was opened FROM Witanime — a completion
// record written on an anime4up / anime3rb page then carries no Witanime href,
// and Witanime-sourced poster cards look that record up BY href, so their badge
// never lit up. Memoized per title for the session (a null is remembered too, so
// the recording effect's re-fires don't re-run the rate-limited search).
const witAnimeUrlCache = new Map<string, Promise<string | null>>();
export function findWitanimeAnimeUrl(title: string): Promise<string | null> {
  const key = (title || "").toLowerCase().trim();
  if (!key) return Promise.resolve(null);
  if (!witAnimeUrlCache.has(key)) {
    witAnimeUrlCache.set(key, getCrossSourceUrl(title, "anime4up").catch(() => null));
  }
  return witAnimeUrlCache.get(key)!;
}

// Same idea, the other direction: the anime's anime4up page (or null). The
// detail page only knows it when episodes merged from anime4up, so a record
// written on a witanime/anime3rb page would miss it — and anime4up-sourced
// rails look records up BY that href.
const up4AnimeUrlCache = new Map<string, Promise<string | null>>();
export function findAnime4upAnimeUrl(title: string): Promise<string | null> {
  const key = (title || "").toLowerCase().trim();
  if (!key) return Promise.resolve(null);
  if (!up4AnimeUrlCache.has(key)) {
    up4AnimeUrlCache.set(key, getCrossSourceUrl(title, "witanime").catch(() => null));
  }
  return up4AnimeUrlCache.get(key)!;
}

export async function fetchRecent(page = 1) {
  // Canonical path: witanime's own paginated new-episodes feed — contiguous and
  // strictly newest-first, so the see-all grid continues the home rail's order
  // page after page (mirrors mobile). The pager clamps requests past its end
  // (response page < requested), which routes those to the archive fallback.
  const wit = await fetchWitNewEpisodesDirect(page).catch(() => null);
  if (wit?.page === page && wit.episodes.length) {
    return { success: true, data: { page, episodes: wit.episodes.map((e) => ({ title: e.title, href: e.href, image: imgOrEmpty(e.image), animeTitle: e.animeTitle, animeHref: e.animeHref, isNew: e.isNew })), hasNext: true } };
  }
  // witanime blocked / past its end: anime4up's archive.
  const r = await fetchAnime4upRecentPageDirect(page).catch(() => null);
  if (r) return { success: true, data: { page, episodes: r.episodes.map((e) => ({ title: e.title, href: e.href, image: imgOrEmpty(e.image), animeTitle: e.animeTitle, animeHref: e.animeHref, isNew: e.isNew })), hasNext: r.hasNext } };
  if (page === 1) {
    const home = await fetchHome();
    const recent = home.data.sections.find((section) => section.id === "recently_updated");
    if (recent?.items.length) return { success: true, data: { page, episodes: recent.items as EpisodeItem[], hasNext: false } };
  }
  throw new Error("Recent episodes unavailable. Please retry.");
}

// Dedup-by-title-key + stable fuzzy rerank for the multi-source search union.
// Each source pushes its raw cards in; snapshot() returns the reranked list.
//
// CROSS-SOURCE DEDUP: the three sources (witanime / anime4up / anime3rb) index
// the SAME anime under different hrefs (witanime.you/anime/X vs
// w1.anime4up.rest/anime/X vs anime3rb.com/titles/X), so deduping by href left
// the same anime on screen up to 3× — and the late-arriving witanime copy
// re-rendered with a fresh (slow) image load. animeTitleKey (the codebase's
// cross-source identity helper, already used by history) collapses them to one
// card. On collision the first-seen card wins (the fast phase paints first),
// but its image/title are upgraded when a later source offers a better one
// (anime3rb cards carry a lowercase slug-derived title + sitemap poster; a
// later witanime/anime4up card supplies the real mixed-case / Arabic title).
type SearchSeed = {
  title: string; href: string; image: string | null;
  type?: string | null; status?: string | null; synopsis?: string | null;
};
function makeSearchSink(query: string) {
  const merged: SearchResult[] = [];
  const seenHrefs = new Set<string>();
  const seenKeys = new Map<string, number>(); // titleKey → index in merged
  const push = (it: SearchSeed) => {
    if (!it.href || seenHrefs.has(it.href)) return;
    seenHrefs.add(it.href);
    const key = animeTitleKey(it.title) || it.href;
    const idx = seenKeys.get(key);
    if (idx !== undefined) {
      const cur = merged[idx];
      // Upgrade image only when the existing card has none — never swap a
      // loaded image for another (that re-triggers a slow fresh fetch).
      if (!cur.image && it.image) cur.image = imgOrEmpty(it.image);
      // Upgrade title when the existing one is a bare lowercase slug form
      // (anime3rb) and the new one is a richer real title (mixed-case/Arabic).
      if (isSlugTitle(cur.title) && !isSlugTitle(it.title) && it.title) {
        cur.title = it.title;
      }
      // Prefer a witanime/anime4up href over anime3rb: an anime3rb-primary
      // detail page returns ONLY anime3rb episodes, while a witanime/anime4up
      // primary page merges all three sources' episodes. So when a richer
      // source's card collides, point the surviving card at its href.
      if (hrefRank(it.href) < hrefRank(cur.href)) {
        cur.href = it.href;
        if (it.type && !cur.type) cur.type = it.type ?? undefined;
        if (it.status && !cur.status) cur.status = it.status ?? undefined;
      } else {
        if (it.type && !cur.type) cur.type = it.type ?? undefined;
        if (it.status && !cur.status) cur.status = it.status ?? undefined;
      }
      return;
    }
    seenKeys.set(key, merged.length);
    merged.push({
      title: it.title,
      href: it.href,
      image: imgOrEmpty(it.image),
      type: it.type ?? undefined,
      status: it.status ?? undefined,
      synopsis: it.synopsis ?? undefined,
    });
  };
  const snapshot = (): SearchResult[] => {
    const scored = merged.map((it, i) => ({ it, i, s: fuzzyScore(query, it.title) }));
    scored.sort((a, b) => (b.s - a.s) || (a.i - b.i));
    return scored.map((x) => x.it);
  };
  return { push, snapshot };
}

// A "slug title" is a lowercase ASCII-only string derived from a URL slug
// (anime3rb search cards build their title from the slug). Prefer a real
// title — one carrying uppercase or non-Latin characters — when a later
// source provides one, so the card reads "One Piece" not "one piece".
function isSlugTitle(s: string | null | undefined): boolean {
  if (!s) return false;
  return s === s.toLowerCase() && /^[a-z0-9 ]+$/.test(s);
}

// Detail-page richness ranking for a card's href. A witanime or anime4up
// primary href merges ALL three sources' episodes on the detail page; an
// anime3rb primary href returns only anime3rb episodes. Lower = richer.
function hrefRank(href: string): number {
  if (/anime3rb\.com/i.test(href)) return 3;
  if (isUp4Url(href)) return 2;
  return 1; // witanime (or anything else) — richest merge
}

// Three-source progressive search, matching the mobile app. Witanime,
// Anime4up, and Anime3rb all start at t=0 and stream into the same deduplicated
// list as they land. A slow or blocked Witanime request can no longer hold the
// other two sources behind it, and broader smart queries run concurrently so a
// slightly misspelled multi-word title still resolves quickly.
export async function searchAnimeStream(
  query: string,
  onPartial?: (results: SearchResult[], phase: "fast" | "full") => void,
): Promise<SearchResult[]> {
  const sink = makeSearchSink(query);

  let lastSignature = "";
  const emit = (phase: "fast" | "full") => {
    const results = sink.snapshot();
    const signature = results.map((item) => `${item.href}|${item.title}`).join("\n");
    if (phase === "fast" && signature === lastSignature) return;
    lastSignature = signature;
    onPartial?.(results, phase);
  };

  const FAST_SOURCE_MS = 3_000;
  const plannedQueries = sourceSearchQueries(query);
  let exactWitFailed = false;

  const directTasks = plannedQueries.map(async (sourceQuery) => {
    const [wit, up4] = await Promise.all([
      withTimeout(searchWitanimeDirectList(sourceQuery).catch(() => null), FAST_SOURCE_MS, null),
      withTimeout(searchAnime4upDirectList(sourceQuery).catch(() => null), FAST_SOURCE_MS, null),
    ]);
    if (sourceQuery.toLowerCase() === query.toLowerCase()) exactWitFailed = wit === null;
    for (const item of wit || []) sink.push(item);
    for (const item of up4 || []) sink.push(item);
    if ((wit?.length || 0) + (up4?.length || 0) > 0) emit("fast");
  });

  // Anime3rb starts alongside both WordPress sources. Exact/catalog resolution
  // supplies the real title and poster, while the fuzzy catalog is kept ready
  // for a true typo/no-result case.
  const fuzzyCatalogP = withTimeout(
    searchAnime3rbCatalogFuzzy(query, 5).catch(() => [] as { slug: string; score: number; poster: string }[]),
    5_000,
    [] as { slug: string; score: number; poster: string }[],
  );
  const a3rbTask = withTimeout((async () => {
    const url =
      (await searchAnime3rbCatalog(query).catch(() => null)) ||
      (await searchAnime3rbDirect(query).catch(() => null));
    if (!url) return null;
    const detail = await scrapeAnime3rbTitlePage(url).catch(() => null);
    return detail?.title ? { url, detail } : null;
  })(), 5_000, null).then((hit) => {
    if (!hit) return;
    sink.push({
      title: hit.detail.title,
      href: hit.url,
      image: hit.detail.poster,
      type: null,
      status: null,
      synopsis: hit.detail.synopsis,
    });
    emit("fast");
  });

  await Promise.all([...directTasks, a3rbTask]);

  // A true miss gets the closest Anime3rb catalog candidates. Fetch their
  // detail pages in parallel so the cards use real titles/posters rather than
  // exposing raw slugs.
  // (Skipped while anime3rb firewall-blocks us: the cards would open dead pages.)
  if (sink.snapshot().length === 0 && !(await isAnime3rbBlocked())) {
    const fuzzy = await fuzzyCatalogP;
    const details = await Promise.all(fuzzy.slice(0, 3).map(async ({ slug, poster }) => {
      const url = `https://anime3rb.com/titles/${slug}`;
      const detail = await withTimeout(scrapeAnime3rbTitlePage(url).catch(() => null), 3_500, null);
      return { url, slug, poster, detail };
    }));
    for (const { url, slug, poster, detail } of details) {
      sink.push({
        title: detail?.title || slug.replace(/[-_]+/g, " ").trim(),
        href: url,
        image: detail?.poster || poster || "",
        type: null,
        status: null,
        synopsis: detail?.synopsis || null,
      });
    }
    if (details.length > 0) emit("fast");
  }

  // The headless Witanime path is now a network-failure fallback only. An
  // empty direct result is a valid miss and should not impose a slow render.
  if (sink.snapshot().length === 0 && exactWitFailed) {
    const headless = await withTimeout(
      scrapeSearch(query).catch(() => ({ results: [] as SearchResult[] })),
      6_000,
      { results: [] as SearchResult[] },
    );
    for (const item of headless.results || []) sink.push(item);
  }

  // Cross-language bridge for titles indexed under only one Latin name.
  if (sink.snapshot().length === 0) {
    const alts = await withTimeout(getAltTitles(query).catch(() => [] as string[]), 5_000, [] as string[]);
    const candidates = alts
      .filter((alt) => /[a-z]/i.test(alt))
      .filter((alt) => alt.toLowerCase().trim() !== query.toLowerCase().trim())
      .slice(0, 2);
    await Promise.all(candidates.map(async (alt) => {
      const [wit, up4] = await Promise.all([
        withTimeout(searchWitanimeDirectList(alt).catch(() => null), FAST_SOURCE_MS, null),
        withTimeout(searchAnime4upDirectList(alt).catch(() => null), FAST_SOURCE_MS, null),
      ]);
      for (const item of wit || []) sink.push(item);
      for (const item of up4 || []) sink.push(item);
      if ((wit?.length || 0) + (up4?.length || 0) > 0) emit("fast");
    }));
  }

  const results = sink.snapshot();
  emit("full");
  return results;
}

// Backwards-compatible single-payload wrapper. New callers should prefer
// searchAnimeStream for progressive results.
export async function searchAnime(query: string) {
  const results = await searchAnimeStream(query);
  return { success: true, data: { query, totalResults: results.length, results } };
}

export async function fetchGenre(name: string, page = 1) {
  const r = await scrapeGenre(name, page);
  return { success: true, data: { genre: name, page, items: r.items.map((it) => ({ title: it.title, href: it.href, image: imgOrEmpty(it.image), type: it.type ?? undefined, status: it.status ?? undefined })), hasNext: r.items.length > 0 } };
}

export async function fetchAllAnime(page = 1) {
  const r = await scrapeAllAnime(page);
  return { success: true, data: { page, items: r.items.map((it) => ({ title: it.title, href: it.href, image: imgOrEmpty(it.image), type: it.type ?? undefined, status: it.status ?? undefined })), hasNext: r.items.length > 0 } };
}

// ── Video server fetching ──

type ServersPayload = Awaited<ReturnType<typeof doFetchVideoServers>>;
const serversCache = new Map<string, { ts: number; promise: Promise<ServersPayload> }>();
const SERVERS_TTL = 5 * 60 * 1000;

export function fetchVideoServers(episodeUrl: string, url4up?: string, force = false): Promise<ServersPayload> {
  const key = `${episodeUrl}|${url4up || ""}`;
  if (force) serversCache.delete(key);
  const hit = serversCache.get(key);
  if (hit && Date.now() - hit.ts < SERVERS_TTL) return hit.promise;
  const promise = doFetchVideoServers(episodeUrl, url4up, force)
    // An empty list (rate limit, transient block) must not stick for the TTL.
    .then((payload) => { if (!payload.data.servers.length) serversCache.delete(key); return payload; })
    .catch((e) => { serversCache.delete(key); throw e; });
  serversCache.set(key, { ts: Date.now(), promise });
  return promise;
}

// Drop every cached server list for an episode (regardless of which
// anime4up url was paired with it) so leaving and re-opening the episode
// triggers a fresh scrape instead of replaying stale servers/tokens.
export function invalidateServersCache(episodeUrl: string) {
  const prefix = `${episodeUrl}|`;
  for (const key of serversCache.keys()) {
    if (key.startsWith(prefix)) serversCache.delete(key);
  }
}

// Resolved witanime embeds per episode. The gate targets are plain provider
// embed URLs (hgcloud.to/e/<code>, mp4upload embed-<code>) that stay valid for
// days, while resolving them costs ~15 /watch/ requests — and witanime's rate
// limiter locks /watch/ out IP-wide for 20+ minutes once tripped, which is when
// witanime servers "don't show". A revisit (or the next app start) is served
// from here with zero witanime traffic. A partial list (some gates unresolved)
// is kept briefly; a manual refresh (force) always re-resolves.
const WIT_SERVERS_PREFIX = "@wit_servers_v1:";
const WIT_SERVERS_COMPLETE_TTL = 6 * 60 * 60 * 1000;
const WIT_SERVERS_PARTIAL_TTL = 15 * 60 * 1000;
type WitServersCache = { servers: RawServer[]; episodeTitle: string; animeTitle: string; complete: boolean };
const isWitGateUrl = (url: string) => /witanime\.[a-z]+\/watch\/stream-gate\//i.test(url);

async function doFetchVideoServers(rawEpisodeUrl: string, url4up?: string, force = false) {
  if (isOfficialFallback(rawEpisodeUrl)) return { success: false, data: {
    episodeTitle: "الحلقة 16", animeTitle: "Zi Jin: Yu Miao Fang", animeHref: "",
    serverCount: 0, servers: [], navigation: { prev: null, next: null }, up4EpisodeUrl: null
  } };
  const episodeUrl = canonicalUp4Url(rawEpisodeUrl);
  const primaryIsUp4 = isUp4Url(episodeUrl);
  // Fast lane for anime4up-primary episodes: the entire server list lives in
  // the static HTML, so a single privileged GET returns it in well under a
  // second — the headless render takes many seconds and often trips
  // anime4up's ad gates. Fall back to the headless scrape only when the
  // direct parse yields nothing.
  let primary: { source: "anime4up" | "witanime"; servers: any[]; episodeTitle: string; animeTitle: string; up4EpisodeUrl: string | null; direct?: boolean } | null = null;
  if (primaryIsUp4) {
    try {
      const direct = await scrapeAnime4upEpisodePageDirect(episodeUrl);
      if (direct) {
        console.info(`[servers] direct anime4up parse: ${direct.servers.length} servers`);
        primary = { source: "anime4up", servers: direct.servers, episodeTitle: direct.episodeTitle, animeTitle: direct.animeTitle, up4EpisodeUrl: null, direct: true };
      }
    } catch { /* fall through to headless */ }
  } else if (/witanime/i.test(episodeUrl)) {
    // Fast lane for witanime-primary episodes: witanime hides its server embeds
    // in an obfuscated _zX/_zK registry that only its gh100.js decodes on click.
    // The headless render depends on those clicks firing past witanime's
    // Cloudflare gate and frequently comes back empty — so decode the registry
    // straight from the static HTML. Falls back to headless when the direct
    // decode yields nothing (older pages that still ship plain iframes).
    const cacheKey = WIT_SERVERS_PREFIX + episodeUrl.replace(/\/+$/, "");
    const cached = force ? null : await readCacheEntry<WitServersCache>(cacheKey, WIT_SERVERS_COMPLETE_TTL);
    if (cached && cached.data.servers.length && (cached.data.complete || Date.now() - cached.ts < WIT_SERVERS_PARTIAL_TTL)) {
      console.info(`[servers] witanime servers from cache: ${cached.data.servers.length}`);
      primary = { source: "witanime", servers: cached.data.servers, episodeTitle: cached.data.episodeTitle, animeTitle: cached.data.animeTitle, up4EpisodeUrl: null, direct: true };
    }
    if (!primary) try {
      const direct = await scrapeWitanimeEpisodePageDirect(episodeUrl);
      if (direct) {
        console.info(`[servers] direct witanime parse: ${direct.servers.length} servers`);
        primary = { source: "witanime", servers: direct.servers, episodeTitle: direct.episodeTitle, animeTitle: direct.animeTitle, up4EpisodeUrl: null, direct: true };
        const resolvedEmbeds = direct.servers.filter((server) => !isWitGateUrl(server.iframeUrl));
        if (resolvedEmbeds.length) {
          void writeCache(cacheKey, {
            servers: resolvedEmbeds,
            episodeTitle: direct.episodeTitle,
            animeTitle: direct.animeTitle,
            complete: resolvedEmbeds.length === direct.servers.length,
          } satisfies WitServersCache);
        }
      }
    } catch { /* fall through to headless */ }
  }
  // Headless fallback, labeled by the site actually scraped. A URL that is
  // neither source is never scraped (and never labeled) as witanime.
  if (!primary && (primaryIsUp4 || /witanime/i.test(episodeUrl))) {
    primary = await scrapeVideoServers(episodeUrl).then((r) => ({ source: primaryIsUp4 ? "anime4up" as const : "witanime" as const, servers: r.servers, episodeTitle: r.episodeTitle, animeTitle: r.animeTitle, up4EpisodeUrl: r.up4EpisodeUrl ?? null })).catch(() => null);
  }
  const seen = new Set<string>();
  const merged: (VideoServer & { source?: string })[] = [];
  function add(arr: any[] | undefined, source: string, keepGeneric = false) {
    if (!arr) return;
    for (const s of arr) {
      if (!s.iframeUrl || seen.has(s.iframeUrl)) continue;
      // Drop unclassifiable "generic" servers from the HEADLESS witanime scrape —
      // they're the site's own placeholder player (junk). Keep anime4up's
      // generic-classified ones (their embed hosts often aren't in the provider
      // list but are real), and keep the DIRECT-decoded ones (keepGeneric): those
      // are validated real embeds, so a brand-new witanime host still plays via
      // the iframe fallback instead of silently vanishing.
      const isWitGate = /witanime\.site\/watch\/stream-gate\//i.test(s.iframeUrl);
      if (s.provider === "generic" && source !== "anime4up" && !keepGeneric && !isWitGate) continue;
      seen.add(s.iframeUrl);
      merged.push({ id: String(merged.length), name: s.name, iframeUrl: s.iframeUrl, provider: s.provider, source });
    }
  }
  if (primary) add(primary.servers, primary.source, !!primary.direct);
  // A direct anime4up episode link harvested off the witanime page lets the
  // watch screen enrich anime4up servers immediately, skipping the slow
  // cross-source search. Prefer an explicit ?up4= but fall back to it.
  const harvestedUp4 = (!primaryIsUp4 && primary?.up4EpisodeUrl && /\/episode\/|الحلقة/i.test(primary.up4EpisodeUrl)) ? canonicalUp4Url(primary.up4EpisodeUrl) : null;
  return { success: true, data: { episodeTitle: primary?.episodeTitle || "", animeTitle: primary?.animeTitle || "", animeHref: "", serverCount: merged.length, servers: merged, up4EpisodeUrl: harvestedUp4, navigation: { prev: null, next: null } } };
}

// ── definitive-negative memory ──
// A source can report a title/episode as *definitively* absent: the site was
// reachable, its content parsed, and the thing genuinely isn't there. That
// verdict won't change on a retry, so the watch screen's enrichment loops
// consult this to STOP retrying (the "resolving … (attempt 9)" storm). Beyond
// the console/request spam, the anime3rb retries re-probe slugs that tarpit the
// edge — a title with no anime3rb entry could blackhole the site for OTHER
// titles. Session-scoped only (not persisted): a newly-uploaded episode should
// re-check on the next app run, and a manual refresh clears it (see below).
const definitiveMiss = new Set<string>();
const missKey = (source: string, title: string, ep?: number) =>
  `${source}:${title.toLowerCase().trim()}${ep != null ? "#" + ep : ""}`;
export function isDefinitiveMiss(source: "anime4up" | "anime3rb", title: string, ep?: number): boolean {
  if (!title) return false;
  return definitiveMiss.has(missKey(source, title, ep));
}
// Drop a title's definitive-miss verdicts (both sources, any episode) so a
// manual "refresh servers" genuinely re-queries instead of short-circuiting.
export function clearDefinitiveMiss(title: string): void {
  if (!title) return;
  const suffix = `:${title.toLowerCase().trim()}`;
  for (const k of definitiveMiss) {
    const rest = k.slice(k.indexOf(":"));
    if (rest === suffix || rest.startsWith(suffix + "#")) definitiveMiss.delete(k);
  }
}

// Resolve the anime4up episode URL for a given anime title + episode number
// using only direct (no-headless) HTTP fetches. This is the robust fallback
// for the watch screen when there's no explicit ?up4= and nothing was
// harvested off the witanime page (e.g. One Piece, where witanime carries no
// anime4up link). Returns the matching episode URL, or null.
const up4EpUrlCache = new Map<string, { url: string | null; ts: number }>();
const UP4_EP_URL_PREFIX = "@up4_ep_url_v1:";
export async function resolveUp4EpisodeUrl(animeTitle: string, epNumber: number): Promise<string | null> {
  if (!animeTitle || epNumber == null) return null;
  const key = `${animeTitle.toLowerCase().trim()}#${epNumber}`;
  const hit = up4EpUrlCache.get(key);
  if (hit && Date.now() - hit.ts < UP4_CACHE_TTL) return hit.url && canonicalUp4Url(hit.url);
  // Successful resolutions are persisted, so revisiting an episode after an
  // app restart serves the anime4up URL instantly instead of re-running the
  // search + episode-list fetches (the main "servers take a while" cost).
  const stored = await readCache<string>(UP4_EP_URL_PREFIX + key, UP4_CACHE_TTL);
  if (stored) { up4EpUrlCache.set(key, { url: stored, ts: Date.now() }); return canonicalUp4Url(stored); }
  console.info(`[up4-resolve] searching anime4up for "${animeTitle}" ep ${epNumber}`);
  let animeUrl: string | null = null;
  for (const v of searchVariants(animeTitle)) {
    try {
      // Search with the (possibly truncated) variant but score candidates
      // against the full title so a shorter variant like "Boku no Hero"
      // doesn't match the wrong season's page (which lacks this episode).
      animeUrl = await searchAnime4upDirect(v, animeTitle);
      if (animeUrl) break;
    } catch (e) { console.warn(`[up4-resolve] search variant "${v}" threw:`, e); }
  }
  if (!animeUrl) {
    console.warn(`[up4-resolve] no anime4up anime page found for "${animeTitle}"`);
    return null;
  }
  console.info(`[up4-resolve] matched anime page: ${animeUrl}`);
  // Pagination-aware lookup: anime4up anime pages only list the newest ~40
  // episodes on page 1 (One Piece spans 25 pages), so a page-1 parse can NEVER
  // find an older episode — which made anime4up servers permanently absent for
  // catch-up watching. findUp4EpisodeAcrossPages walks the pagination toward
  // the requested number instead.
  let url: string | null = null;
  let definitive = false;
  try {
    const r = await findUp4EpisodeAcrossPages(animeUrl, epNumber);
    url = r.url;
    definitive = r.definitive;
  } catch (e) { console.warn(`[up4-resolve] episode lookup threw:`, e); }
  if (url) url = canonicalUp4Url(url);
  if (url) console.info(`[up4-resolve] found ep ${epNumber}: ${url}`);
  else if (definitive) {
    definitiveMiss.add(missKey("anime4up", animeTitle, epNumber));
    console.warn(`[up4-resolve] ep ${epNumber} is definitively absent from anime4up — not retrying`);
  } else console.warn(`[up4-resolve] ep ${epNumber} not found on anime4up pages (transient)`);
  // Only cache a successful resolution. anime4up's search / episode list is
  // intermittently empty (ad gates, rate-limited request bursts on page load);
  // caching a null for 24h would permanently block retries — including the
  // natural re-runs as better titles arrive and the manual refresh — so some
  // anime would "never" get anime4up servers. Mirror getCrossSourceUrl, which
  // also only caches hits.
  if (url) {
    up4EpUrlCache.set(key, { url, ts: Date.now() });
    void writeCache(UP4_EP_URL_PREFIX + key, url);
  }
  return url;
}

// ── anime3rb (third server source) ──
// anime3rb's episode URLs are constructible (/episode/<slug>/<number>), so
// resolving an episode is just "find the title page once, then append the
// number". The title resolution result is cached in memory AND persisted so
// every later episode of the same anime resolves instantly. Mirrors the
// anime4up lesson: only successful resolutions are cached — caching a miss
// for 24h would permanently block retries while the site is briefly flaky.
const a3rbTitleCache = new Map<string, { url: string; ts: number }>();
// v2: bumped to discard slug mappings written by the pre-Roman-season build,
// which resolved later seasons ("Mushoku Tensei III") to season 1's page and
// re-wrote that wrong slug on every hit so it never aged out. A fresh key forces
// re-resolution with the season-aware logic (which correctly returns nothing
// when a later season isn't on anime3rb).
// v3: bumped to discard slug mappings that predate the year/format
// disambiguation — franchises with an old film + a new TV remake ("Koukaku
// Kidoutai" 1995 vs "Koukaku Kidoutai (TV)" 2026) could be locked onto the OLD
// entry, and the wrong slug was re-written on every hit so it never aged out.
const A3RB_TITLE_PREFIX = "@a3rb_title_v3:";
// Titles whose alt-name bridge has run, and when. A bridge that GOT names but
// still found nothing won't change between the watch screen's retries, so it
// runs once per session (value 0); a bridge whose name lookups came back empty
// (Jikan and AniList both down/slow) may run again after A3RB_BRIDGE_RETRY_MS
// instead of being written off for the whole session. Mobile parity.
const a3rbBridgeTried = new Map<string, number>();
const A3RB_BRIDGE_RETRY_MS = 10 * 60 * 1000;

// Cache-only lookup of an anime's resolved anime3rb title URL — no network.
async function peekAnime3rbTitleUrl(animeTitle: string): Promise<string | null> {
  const key = animeTitle.toLowerCase().trim();
  const hit = a3rbTitleCache.get(key);
  if (hit && Date.now() - hit.ts < UP4_CACHE_TTL) return hit.url;
  const stored = await readCache<string>(A3RB_TITLE_PREFIX + key, UP4_CACHE_TTL);
  if (stored) { a3rbTitleCache.set(key, { url: stored, ts: Date.now() }); return stored; }
  return null;
}

// Persist a confirmed title URL so later episodes of the same anime are instant.
function rememberAnime3rbTitleUrl(animeTitle: string, url: string) {
  const key = animeTitle.toLowerCase().trim();
  a3rbTitleCache.set(key, { url, ts: Date.now() });
  void writeCache(A3RB_TITLE_PREFIX + key, url);
}

async function resolveAnime3rbTitleUrl(animeTitle: string): Promise<string | null> {
  if (!animeTitle) return null;
  if (await isAnime3rbBlocked()) return null;
  const key = animeTitle.toLowerCase().trim();
  const cached = await peekAnime3rbTitleUrl(animeTitle);
  if (cached) return cached;
  // What AniList knows about this anime (release year, film vs series). Franchises
  // with an old film AND a new TV remake share the base name, so title matching
  // alone can lock onto the wrong entry ("Koukaku Kidoutai" 1995 instead of the
  // 2026 TV remake). Null-safe: when AniList can't resolve the title, matching
  // falls back to title-only behaviour.
  const want = await getAnimeYearType(animeTitle).catch(() => null);
  // Catalog (sitemap) matching FIRST: one plain GET (cached 6h in memory)
  // plus one verification probe of a slug that's KNOWN to exist — both fast
  // 200s. On desktop the slug guess goes second (anime3rb's edge TARPITS
  // unknown /titles/<slug> paths rather than 404ing them, so a missed guess
  // burst can blackhole the site — the catalog avoids that).
  let url = await searchAnime3rbCatalog(animeTitle, want).catch(() => null);
  if (!url) {
    console.info(`[a3rb-resolve] catalog miss for "${animeTitle}", probing top slug guesses`);
    url = await searchAnime3rbDirect(animeTitle, want).catch(() => null);
  }
  if (!url && want) {
    // Same-base family scan: the new TV remake of an old franchise lives at a
    // "-tv"/suffixed slug no guess produces, so only a year/format-filtered
    // scan of the whole family finds it. No extra fetches for ordinary anime.
    url = await searchAnime3rbFamily(animeTitle, want).catch(() => null);
  }
  const bridgeAt = a3rbBridgeTried.get(key);
  if (!url && (bridgeAt == null || (bridgeAt > 0 && Date.now() - bridgeAt > A3RB_BRIDGE_RETRY_MS))) {
    // Cross-language bridge — the main reason anime3rb "sometimes doesn't show".
    // witanime/anime4up may hand us an Arabic title, or a romanization anime3rb
    // doesn't index under (King's Game ↔ Ousama Game, Re:Zero ↔ rezero). Ask
    // Jikan for the anime's other names and retry the catalog + slug match with
    // each Latin one (anime3rb's slugs are Latin). getAltTitles caches its
    // result so retries are free.
    a3rbBridgeTried.set(key, Date.now());
    // getAltTitles cleans the season off the query, so its names are the BASE
    // franchise names. Bridging them as-is for a later season would match the
    // WRONG season's page (numbering restarts), so detect the wanted season and
    // RE-ATTACH it for season >= 2 — the matchers' own season check keeps the
    // result locked to that season.
    // Pass the ORIGINAL-case title so Roman-numeral seasons ("Mushoku Tensei
    // III") are detected — the lowercased `key` would hide the uppercase-roman
    // discriminator that keeps a stray "v"/"x" from being read as a season.
    const seasonNum = tm_seasonNum(animeTitle);
    // Two independent name sources — Jikan and AniList — so one being slow or
    // unreachable doesn't leave the anime without anime3rb servers.
    const [jikanAlts, aniListAlts] = await Promise.all([
      withTimeout(getAltTitles(animeTitle), 15_000, [] as string[]).catch(() => [] as string[]),
      withTimeout(getAniListAltTitles(animeTitle, tm_seasonNum), 12_000, [] as string[]).catch(() => [] as string[]),
    ]);
    const seenAlt = new Set<string>();
    const alts = [...jikanAlts, ...aniListAlts].filter((alt) => {
      const k = alt.toLowerCase().trim();
      return !seenAlt.has(k) && !!seenAlt.add(k);
    });
    // Names in hand → this outcome is final for the session (0 = never retry).
    if (alts.length) a3rbBridgeTried.set(key, 0);
    for (const alt of alts) {
      if (!/[a-z]/i.test(alt)) continue;            // need Latin script for the slug
      // An alt that already names its season ("Ao Ashi 2nd Season") is used
      // as-is — doubling the season marker would garble the slug guesses.
      const altQ = seasonNum >= 2 && tm_seasonNum(alt) !== seasonNum ? `${alt} season ${seasonNum}` : alt;
      if (altQ.toLowerCase().trim() === key) continue; // already tried as the primary
      url =
        (await searchAnime3rbCatalog(altQ, want).catch(() => null)) ||
        (await searchAnime3rbDirect(altQ, want).catch(() => null));
      if (url) break;
    }
  }
  if (url) {
    console.info(`[a3rb-resolve] matched title page: ${url}`);
    rememberAnime3rbTitleUrl(animeTitle, url);
  } else {
    // Catalog + slug + Jikan alt-name bridge all exhausted with no match → the
    // title genuinely isn't on anime3rb this session. Mark it definitive so the
    // watch loop stops retrying AND later fetchAnime3rbServers calls skip the
    // slug probes that tarpit the edge. Only after the bridge ran, so a purely
    // transient catalog fetch failure (bridge not yet attempted) still retries.
    // Definitive only when the bridge actually had names to try (value 0) —
    // an empty Jikan/AniList answer is likely transient, so keep retrying.
    if (a3rbBridgeTried.get(key) === 0) definitiveMiss.add(missKey("anime3rb", animeTitle));
    console.warn(`[a3rb-resolve] no anime3rb match for "${animeTitle}"`);
  }
  return url;
}

// Servers for an episode by anime title + episode number. Returns [] on any
// miss (unknown anime, episode not yet uploaded, transient fetch failure) —
// the watch screen's retry loop decides whether to try again.
// Built anime3rb server lists, keyed by `${titleKey}#${epNum}`. The playerUrl in
// each server carries a token (~expires), so the TTL is short. Re-opening an
// episode — or a PREFETCHED next episode while binge-watching — plays instantly.
const a3rbServersMem = new Map<string, { servers: RawServer[]; ts: number }>();
const A3RB_SERVERS_TTL = 12 * 60 * 1000;
function a3rbServersKey(animeTitle: string, epNumber: number) {
  return `${animeTitle.toLowerCase().trim()}#${epNumber}`;
}

// Warm the caches for an episode the user is LIKELY to watch next (called from
// the watch screen for epNum±1 while the current one plays). Fire-and-forget.
export function prefetchAnime3rbServers(animeTitle: string, epNumber: number): void {
  if (!animeTitle || epNumber == null || epNumber < 1) return;
  if (a3rbServersMem.has(a3rbServersKey(animeTitle, epNumber))) return;
  void fetchAnime3rbServers(animeTitle, epNumber).catch(() => {});
}

export async function fetchAnime3rbServers(animeTitle: string, epNumber: number, force = false): Promise<RawServer[]> {
  if (!animeTitle || epNumber == null) return [];
  const epUrlFor = (slug: string) => `https://anime3rb.com/episode/${slug}/${epNumber}`;
  const memKey = a3rbServersKey(animeTitle, epNumber);
  if (force) a3rbServersMem.delete(memKey);

  // 0) Already built (re-open or prefetch hit) — instant, no network.
  const mem = a3rbServersMem.get(memKey);
  if (mem && Date.now() - mem.ts < A3RB_SERVERS_TTL) return mem.servers;
  // anime3rb firewall-blocks us (re-probed every 30 min): no doomed slug probes.
  if (await isAnime3rbBlocked()) return [];
  // Title already proven absent from anime3rb this session — skip the slug
  // probes (they tarpit the edge) entirely.
  if (isDefinitiveMiss("anime3rb", animeTitle)) return [];
  const remember = (servers: RawServer[]) => {
    if (servers.length) a3rbServersMem.set(memKey, { servers, ts: Date.now() });
    return servers;
  };

  // 1) Known slug (cache hit) — one episode-page fetch, straight to servers.
  const cachedTitle = await peekAnime3rbTitleUrl(animeTitle);
  if (cachedTitle) {
    const slug = cachedTitle.replace(/\/+$/, "").split("/").pop();
    if (slug) {
      const servers = await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]);
      if (servers.length) return remember(servers);
      // Cached slug yielded nothing — fall through to the guess/resolve paths.
    }
  }

  // 2) Fast direct-slug path: try the EXACT slug guesses' episode URLs directly.
  // The episode page itself proves the slug, so this skips a separate title-page
  // fetch. ponytail: capped to the top 2 exact slugs — a miss on anime3rb
  // tarpits (~12s) rather than 404ing, so an uncapped guess chain could stall;
  // raise the cap if exact slugs routinely miss the correct anime.
  for (const slug of anime3rbExactSlugs(animeTitle).slice(0, 2)) {
    const servers = await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]);
    if (servers.length) {
      rememberAnime3rbTitleUrl(animeTitle, `https://anime3rb.com/titles/${slug}`);
      return remember(servers);
    }
  }

  // 3) Full resolver (catalog sitemap + Jikan cross-language bridge) for anime
  // whose slug can't be guessed. Verifies the title page, then builds the URL.
  const titleUrl = await resolveAnime3rbTitleUrl(animeTitle);
  if (!titleUrl) return [];
  const slug = titleUrl.replace(/\/+$/, "").split("/").pop();
  if (!slug) return [];
  const servers = await scrapeAnime3rbEpisodeServers(epUrlFor(slug)).catch(() => [] as RawServer[]);
  if (servers.length > 0) console.info(`[a3rb-resolve] ep ${epNumber}: ${servers.length} server(s) from ${epUrlFor(slug)}`);
  return remember(servers);
}

// Servers for a KNOWN anime3rb episode URL (no title/number resolution needed).
// Used when an anime3rb episode is the primary source on the watch screen.
export async function fetchAnime3rbServersByUrl(episodeUrl: string): Promise<RawServer[]> {
  if (!episodeUrl) return [];
  return scrapeAnime3rbEpisodeServers(episodeUrl).catch(() => [] as RawServer[]);
}

// Public resolver for an anime's anime3rb /titles/<slug> page (or null).
export async function findAnime3rbAnimeUrl(animeTitle: string): Promise<string | null> {
  return resolveAnime3rbTitleUrl(animeTitle).catch(() => null);
}

// anime3rb's full episode list for an anime, for the detail page's cross-source
// union — so episodes missing from witanime/anime4up still appear (and stay
// playable, since each href is a real anime3rb episode URL). Cached 6h.
const A3RB_EPS_PREFIX = "@a3rb_eps_v3:"; // v3: discard episode lists keyed by pre-disambiguation (wrong-version) title URLs
const A3RB_EPS_TTL = 6 * 60 * 60 * 1000;
export async function fetchAnime3rbEpisodes(animeTitle: string): Promise<Episode[]> {
  if (!animeTitle || !animeTitle.trim()) return [];
  const titleUrl = await resolveAnime3rbTitleUrl(animeTitle);
  if (!titleUrl) return [];
  const cacheKey = A3RB_EPS_PREFIX + titleUrl;
  const cached = await readCache<Episode[]>(cacheKey, A3RB_EPS_TTL);
  if (cached) return cached;
  const detail = await scrapeAnime3rbTitlePage(titleUrl).catch(() => null);
  const eps: Episode[] = detail?.episodes || [];
  if (eps.length > 0) void writeCache(cacheKey, eps);
  return eps;
}

// ── Complete three-source server discovery ──

// "black-clover-2nd-season" from https://witanime.site/watch/black-clover-2nd-season/3
function witanimeSlugTitle(url: string): string {
  try {
    const u = new URL(url);
    if (!/witanime/i.test(u.hostname)) return "";
    const m = decodeURIComponent(u.pathname).match(/\/(?:watch|episode)\/(?:movie\/)?([^/]+)/i);
    if (!m) return "";
    return m[1].split(/-?الحلقة/)[0].replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
  } catch { return ""; }
}

export type CompleteVideoServersPayload = {
  success: boolean;
  data: {
    episodeTitle: string;
    animeTitle: string;
    animeHref: string;
    serverCount: number;
    servers: VideoServer[];
    navigation: { prev: string | null; next: string | null };
    up4EpisodeUrl?: string;
  };
};

export type CompleteVideoServersOptions = {
  episodeUrl: string;
  url4up?: string | null;
  url3rb?: string | null;
  animeHref?: string | null;
  animeTitle?: string | null;
  episodeNumber?: number | null;
  force?: boolean;
  // Candidates arrive as soon as each source is discovered. Playable updates
  // arrive as direct streams finish resolving, matching the mobile pipeline.
  onCandidates?: (payload: CompleteVideoServersPayload) => void;
  onPartial?: (payload: CompleteVideoServersPayload) => void;
};

const completeVideoServerRequests = createRequestCache<CompleteVideoServersPayload>(30_000);

// Progress fan-out for in-flight complete-server lookups. Reopening an episode
// joins the request already running for it; without this, the progressive
// candidates/partials only reached the screen that STARTED it (now closed), so
// the reopened picker sat empty until the whole ~2-minute discovery finished.
// Every subscriber gets each update, and a late joiner gets a replay.
type ServerProgressHub = {
  listeners: Set<{ onCandidates?: (p: CompleteVideoServersPayload) => void; onPartial?: (p: CompleteVideoServersPayload) => void }>;
  history: { kind: "candidates" | "partial"; payload: CompleteVideoServersPayload }[];
};
const completeVideoServerHubs = new Map<string, ServerProgressHub>();

function completePayload(
  servers: VideoServer[],
  metadata: Partial<CompleteVideoServersPayload["data"]> = {},
): CompleteVideoServersPayload {
  return {
    success: servers.length > 0,
    data: {
      episodeTitle: metadata.episodeTitle || "",
      animeTitle: metadata.animeTitle || "",
      animeHref: metadata.animeHref || "",
      serverCount: servers.length,
      servers,
      navigation: metadata.navigation || { prev: null, next: null },
      up4EpisodeUrl: metadata.up4EpisodeUrl,
    },
  };
}

/** Discover WitAnime, Anime4up, and Anime3rb concurrently, deduplicate them with
 * the mobile provider policy, then pre-resolve direct streams. A failed source
 * is isolated; candidates from the other sources remain available. */
export function fetchCompleteVideoServers(
  options: CompleteVideoServersOptions,
): Promise<CompleteVideoServersPayload> {
  const lookupOnly = isOfficialFallback(options.episodeUrl);
  if (lookupOnly) options = { ...options, animeTitle: "Zi Jin: Yu Miao Fang", episodeNumber: 16,
    url4up: undefined, url3rb: undefined, animeHref: undefined };
  options = { ...options, url4up: options.url4up ? canonicalUp4Url(options.url4up) : options.url4up };
  const episodeUrl = canonicalUp4Url(normalizeServerUrl(options.episodeUrl) || options.episodeUrl);
  const key = JSON.stringify([
    episodeUrl,
    options.url4up || "",
    options.url3rb || "",
    options.animeHref || "",
    options.animeTitle || "",
    options.episodeNumber ?? "",
  ]);

  let hub = completeVideoServerHubs.get(key);
  if (!hub) {
    hub = { listeners: new Set(), history: [] };
    completeVideoServerHubs.set(key, hub);
  }
  const progress = hub;
  const listener = { onCandidates: options.onCandidates, onPartial: options.onPartial };
  // Late joiner: replay what the running lookup already surfaced.
  for (const { kind, payload } of progress.history) {
    try {
      if (kind === "candidates") listener.onCandidates?.(payload);
      else listener.onPartial?.(payload);
    } catch {}
  }
  progress.listeners.add(listener);
  const broadcast = (kind: "candidates" | "partial", payload: CompleteVideoServersPayload) => {
    if (lookupOnly && kind === "candidates") return;
    progress.history.push({ kind, payload });
    for (const l of progress.listeners) {
      try {
        if (kind === "candidates") l.onCandidates?.(payload);
        else l.onPartial?.(payload);
      } catch {}
    }
  };
  const request = completeVideoServerRequests.run(key, async () => {

    const deadline = Date.now() + 90_000;
    // Mobile parity: mobile validates every warmed direct URL with a Range
    // probe before marking it playable (probeMediaUrl). Desktop did not, so a
    // dead token surfaced as "server broken" only after the user clicked. A
    // missing probe API (older preload / test harness) or a MEGA custom-scheme
    // URL (non-HTTP) keeps the URL. Kept nested so the mobile
    // check-server-discovery harness — which only extracts this function —
    // still resolves it.
    const isReachableMedia = async (videoUrl: string, iframeUrl?: string, hls = false): Promise<boolean> => {
      if (videoUrl.startsWith("pantoufa-video:")) return true;
      const probe = await window.pantoufa.probeMedia?.(videoUrl, iframeUrl, hls).catch(() => null);
      return !probe || probe.ok;
    };
    const primaryIsUp4 = isUp4Url(episodeUrl);
    const primaryIsA3rb = /anime3rb\.com\/episode\//i.test(episodeUrl);
    const episodeNumber = options.episodeNumber ?? episodeNumberFromUrl(episodeUrl);
    const initialTitle = (options.animeTitle || "").trim();

    // Cross-source discovery: an episode opened from anime4up / anime3rb carries
    // a title the site may spell differently (mixed script, romaji vs English),
    // so resolveWitanimeEpisode searches for it. Remember what that search
    // landed on — the next episode of the same anime then skips /search (which
    // the site rate-limits with HTTP 429) and only fetches the anime page.
    const witAnimeKey = (title: string) =>
      WIT_ANIME_CACHE_PREFIX + title.toLowerCase().replace(/\s+/g, " ").trim();
    const loadWit = async (title: string): Promise<CompleteVideoServersPayload | null> => {
      if ((!primaryIsUp4 && !primaryIsA3rb && !isOfficialFallback(episodeUrl)) || episodeNumber == null) return null;
      const knownHref = options.animeHref?.replace(/https?:\/\/[^/]*witanime\.[^/]+/i, "https://witanime.site");
      const remembered = !knownHref && title ? await readCache<string>(witAnimeKey(title), UP4_CACHE_TTL) : null;
      const href = await resolveWitanimeEpisode(
        title, episodeNumber, knownHref || remembered,
        (query) => withTimeout(searchWitanimeDirectList(query), 12_000, null),
        (name) => withTimeout(getAltTitles(name), 5_000, []), tm_seasonNum,
        (url) => withTimeout(window.pantoufa.fetchHtml(url, "https://witanime.site/"), 8_000, null),
        (animeUrl) => { if (title) void writeCache(witAnimeKey(title), animeUrl); },
      ).catch(() => null);
      if (!href) return null;
      return fetchVideoServers(href, undefined, !!options.force)
        .then((payload) => completePayload(payload.data.servers, { ...payload.data, up4EpisodeUrl: payload.data.up4EpisodeUrl || undefined }))
        .catch(() => null);
    };

    const primaryPromise: Promise<CompleteVideoServersPayload | null> = lookupOnly ? Promise.resolve(null) : primaryIsA3rb
      ? fetchAnime3rbServersByUrl(episodeUrl)
          .then((raw) => completePayload(raw.map((server) => ({ ...server, source: "anime3rb" })), {
            episodeTitle: episodeNumber != null ? `الحلقة ${episodeNumber}` : "",
            animeTitle: initialTitle,
            animeHref: options.animeHref || "",
          }))
          .catch(() => null)
      : fetchVideoServers(episodeUrl, undefined, !!options.force)
          .then((payload) => completePayload(payload.data.servers, {
            episodeTitle: payload.data.episodeTitle,
            animeTitle: initialTitle || payload.data.animeTitle,
            animeHref: options.animeHref || payload.data.animeHref,
            navigation: payload.data.navigation,
            up4EpisodeUrl: payload.data.up4EpisodeUrl || undefined,
          }))
          .catch(() => null);

    const loadUp4 = async (title: string): Promise<CompleteVideoServersPayload | null> => {
      if (primaryIsUp4) return null;
      let href = options.url4up || null;
      if (!href && title && episodeNumber != null) {
        const guessed = anime4upEpisodeUrl(title, episodeNumber);
        const direct = guessed
          ? await scrapeAnime4upEpisodePageDirect(guessed).catch(() => null)
          : null;
        if (direct?.servers.length) {
          const servers = mergeVideoServers([
            direct.servers.map((server) => ({ ...server, source: "anime4up" })),
          ]);
          return completePayload(servers, {
            episodeTitle: direct.episodeTitle,
            animeTitle: direct.animeTitle || title,
            animeHref: options.animeHref || "",
            up4EpisodeUrl: guessed || undefined,
          });
        }
      }
      if (!href && title && episodeNumber != null) {
        href = await resolveUp4EpisodeUrl(title, episodeNumber).catch(() => null);
      }
      if (!href || normalizeServerUrl(href) === normalizeServerUrl(episodeUrl)) return null;
      return fetchVideoServers(href, undefined, !!options.force)
        .then((payload) => completePayload(
          payload.data.servers.map((server) => ({ ...server, source: "anime4up" })),
          { ...payload.data, animeTitle: title || payload.data.animeTitle, animeHref: options.animeHref || "", up4EpisodeUrl: href || undefined },
        ))
        .catch(() => null);
    };

    const loadA3rb = async (title: string): Promise<VideoServer[]> => {
      let raw: RawServer[] = [];
      if (primaryIsA3rb) raw = await fetchAnime3rbServersByUrl(episodeUrl);
      else if (options.url3rb) raw = await fetchAnime3rbServersByUrl(options.url3rb);
      else if (title && episodeNumber != null) raw = await fetchAnime3rbServers(title, episodeNumber);
      return raw.map((server) => ({ ...server, source: "anime3rb" }));
    };

    const discovered = new Map<string, VideoServer[]>();
    let lastCandidateSignature = "";
    let primaryResult: CompleteVideoServersPayload | null = null;
    let resolvedTitle = initialTitle;
    // Share in-flight work only within this discovery. A refresh starts fresh.
    const checks = new Map<string, Promise<Extract<ResolvePayload, { success: true }> | null>>();
    const checkOnce = (server: VideoServer) => {
      const key = server.provider + "|" + server.iframeUrl;
      const existing = checks.get(key);
      if (existing) return existing;
      const check = (async () => {
        const extraction = resolveVideo(server.iframeUrl, server.provider, { fresh: !!options.force, background: true });
        const result = await withTimeout(
          extraction,
          25_000, { success: false, error: "Timed out" } as ResolvePayload,
        ).catch(() => null);
        if (!result?.success || result.data.type === "iframe" || (lookupOnly && !["mp4", "hls"].includes(result.data.type)) || !validateMediaUrl(result.data.videoUrl, server.provider)) {
          // Keep manual selection available, but rank failed native choices last.
          if (!resolveCache.has(server.iframeUrl)) recordUnresponsive(server.iframeUrl);
          return null;
        }
        if (!await isReachableMedia(result.data.videoUrl, server.iframeUrl, result.data.type === "hls")) {
          // A foreground click may have replaced this background token.
          if (resolveCache.get(server.iframeUrl)?.promise === extraction) {
            invalidateResolveCache(server.iframeUrl);
            recordUnresponsive(server.iframeUrl);
          }
          return null;
        }
        if (resolveCache.get(server.iframeUrl)?.promise === extraction) recordReachable(server.iframeUrl);
        return result;
      })();
      checks.set(key, check);
      return check;
    };
    const warming = new Set<string>();
    const metadata = () => primaryResult;
    const emitCandidates = (fallback?: CompleteVideoServersPayload | null) => {
      const servers = mergeVideoServers([...discovered.values()]);
      if (!servers.length) return;
      const signature = serverCandidateSignature(servers);
      if (signature === lastCandidateSignature) return;
      lastCandidateSignature = signature;
      const base = metadata() || fallback;
      for (const server of selectWarmupServers(servers)) {
        if (warming.has(server.iframeUrl)) continue;
        warming.add(server.iframeUrl);
        void checkOnce(server).then((result) => {
          if (!result) return;
          broadcast("partial", completePayload([{ ...server, videoUrl: result.data.videoUrl }], {
            animeTitle: resolvedTitle, animeHref: options.animeHref || "", episodeTitle: base?.data.episodeTitle || "",
          }));
          // Reachable isn't playable: measure what the link really delivers so
          // the player ranks a crawling host last before the user hits Play.
          void measureServerSpeed(server, result.data.videoUrl, result.data.type);
        }).catch(() => {});
      }
      broadcast("candidates", completePayload(servers, {
        episodeTitle: base?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
        animeTitle: resolvedTitle || base?.data.animeTitle || "",
        animeHref: options.animeHref || base?.data.animeHref || "",
        navigation: base?.data.navigation,
        up4EpisodeUrl: base?.data.up4EpisodeUrl,
      }));
    };

    const observedPrimary = primaryPromise.then((payload) => {
      primaryResult = payload;
      if (payload?.data.servers.length) discovered.delete("primary-partial");
      resolvedTitle = initialTitle || payload?.data.animeTitle || "";
      if (payload?.data.servers.length) {
        discovered.set("primary", payload.data.servers);
        emitCandidates(payload);
      }
      return payload;
    });
    const observeUp4 = (promise: Promise<CompleteVideoServersPayload | null>) => promise.then((payload) => {
      if (payload?.data.servers.length) {
        discovered.set("anime4up", payload.data.servers);
        emitCandidates(payload);
      }
      return payload;
    });
    const observeWit = (promise: Promise<CompleteVideoServersPayload | null>) => promise.then((payload) => {
      if (payload?.data.servers.length) {
        discovered.set("witanime", payload.data.servers);
        emitCandidates(payload);
      }
      return payload;
    });
    // witanime-primary: list each witanime server the moment its gate lands
    // instead of after the whole ~15s handshake.
    const primaryIsWit = !primaryIsUp4 && !primaryIsA3rb && /witanime/i.test(episodeUrl);
    const stopWitPartial = primaryIsWit
      ? subscribeWitanimePartial(episodeUrl, (servers) => {
          if (discovered.has("primary") || !servers.length) return;
          discovered.set("primary-partial", servers.map((server) => ({ ...server, source: "witanime" })));
          emitCandidates(primaryResult);
        })
      : null;
    const observeA3rb = (promise: Promise<VideoServer[]>) => promise.then((servers) => {
      if (servers.length) {
        discovered.set("anime3rb", servers);
        emitCandidates(primaryResult);
      }
      return servers;
    });

    // With a title from the detail route, all three requests are observed from
    // the start: a fast fallback is surfaced even while the primary is slow.
    // Legacy links without a title start fallbacks as soon as primary metadata
    // supplies one.
    // Links without a title (history, deep links) used to hold anime4up and
    // anime3rb back until the slow witanime handshake reported one. The
    // /watch/<slug>/<n> slug is a good search title already — start with it,
    // and retry below with the page's real title only if the slug missed.
    const slugTitle = initialTitle ? "" : witanimeSlugTitle(episodeUrl);
    const earlyTitle = initialTitle || slugTitle;
    let up4Promise = earlyTitle || options.url4up ? loadUp4(earlyTitle) : null;
    let witPromise = initialTitle || options.animeHref ? observeWit(loadWit(initialTitle)) : null;
    let a3rbPromise = earlyTitle || options.url3rb || primaryIsA3rb ? loadA3rb(earlyTitle) : null;
    let observedUp4 = up4Promise ? observeUp4(up4Promise) : null;
    let observedA3rb = a3rbPromise ? observeA3rb(a3rbPromise) : null;

    const primary = await withTimeout(observedPrimary, Math.max(1, deadline - Date.now()), null);
    if (primary && !primaryResult) primaryResult = primary;
    resolvedTitle = initialTitle || primary?.data.animeTitle || resolvedTitle;
    if (!witPromise) witPromise = observeWit(loadWit(resolvedTitle));
    if (!up4Promise) {
      up4Promise = loadUp4(resolvedTitle);
      observedUp4 = observeUp4(up4Promise);
    }
    if (!a3rbPromise) {
      a3rbPromise = loadA3rb(resolvedTitle);
      observedA3rb = observeA3rb(a3rbPromise);
    }
    const sameTitle = (a: string, b: string) => a.toLowerCase().replace(/[^a-z0-9]+/g, "") === b.toLowerCase().replace(/[^a-z0-9]+/g, "");
    if (slugTitle && resolvedTitle && !sameTitle(slugTitle, resolvedTitle)) {
      const realTitle = resolvedTitle;
      if (observedUp4) observedUp4 = observedUp4.then((payload) => payload?.data.servers.length ? payload : observeUp4(loadUp4(realTitle)));
      if (observedA3rb) observedA3rb = observedA3rb.then((servers) => servers.length ? servers : observeA3rb(loadA3rb(realTitle)));
    }

    const remaining = Math.max(1, deadline - Date.now());
    const [up4, a3rb, wit] = await Promise.all([
      withTimeout(observedUp4 || Promise.resolve(null), remaining, null),
      withTimeout(observedA3rb || Promise.resolve([] as VideoServer[]), remaining, [] as VideoServer[]),
      withTimeout(witPromise, remaining, null),
    ]);
    const candidates = mergeVideoServers([
      ...discovered.values(),
      primary?.data.servers || [],
      wit?.data.servers || [],
      up4?.data.servers || [],
      a3rb,
    ]);

    const playable = new Map<string, VideoServer>();
    let lastPlayableSignature = "";
    const resolveOne = async (server: VideoServer) => {
      const result = await checkOnce(server);
      if (!result) return;
      playable.set(server.iframeUrl, { ...server, videoUrl: result.data.videoUrl });
      const ready = selectServerCandidates(candidates).flatMap((candidate) => {
        const hit = playable.get(candidate.iframeUrl);
        return hit ? [hit] : [];
      });
      const signature = serverCandidateSignature(ready);
      if (!ready.length || signature === lastPlayableSignature) return;
      lastPlayableSignature = signature;
      broadcast("partial", completePayload(ready, {
        episodeTitle: primary?.data.episodeTitle || up4?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
        animeTitle: resolvedTitle,
        animeHref: options.animeHref || "",
        navigation: primary?.data.navigation,
        up4EpisodeUrl: options.url4up || up4?.data.up4EpisodeUrl,
      }));
    };

    // Warm the best three first so the recommended server becomes playable
    // quickly, then validate the remaining direct candidates with a small
    // worker pool. Firing every candidate at once saturated the 3-slot scraper
    // pool and the providers' rate limiters (429s) — the churn that made
    // servers slow to become playable and intermittently fail.
    const directCandidates = selectServerCandidates(candidates);
    const RESOLVE_CONCURRENCY = 3;
    let resolveCursor = 0;
    await Promise.all(Array.from({ length: Math.min(RESOLVE_CONCURRENCY, directCandidates.length) }, async () => {
      while (true) {
        const i = resolveCursor++;
        if (i >= directCandidates.length) break;
        await resolveOne(directCandidates[i]);
      }
    }));

    stopWitPartial?.();
    const directServers = directCandidates.flatMap((candidate) => {
      const hit = playable.get(candidate.iframeUrl);
      return hit ? [hit] : [];
    });
    const servers = lookupOnly ? directServers : mergePlayableServers(mergeVideoServers([candidates, ...discovered.values()]), directServers);
    return completePayload(servers, {
      episodeTitle: primary?.data.episodeTitle || up4?.data.episodeTitle || (episodeNumber != null ? `الحلقة ${episodeNumber}` : ""),
      animeTitle: resolvedTitle,
      animeHref: options.animeHref || primary?.data.animeHref || "",
      navigation: primary?.data.navigation,
      up4EpisodeUrl: options.url4up || up4?.data.up4EpisodeUrl,
    });
  }, {
    force: !!options.force,
    valid: (payload) => payload.data.servers.length > 0,
  });
  const release = () => {
    progress.listeners.delete(listener);
    if (progress.listeners.size === 0 && completeVideoServerHubs.get(key) === progress) {
      completeVideoServerHubs.delete(key);
    }
  };
  request.then(release, release);
  return request;
}

/* ── downloads ──────────────────────────────────
 * Use the same three-source discovery as the player/mobile app, then expose
 * every resolved progressive file to the quality/source picker. */
export type DownloadServer = {
  name: string;
  iframeUrl: string;
  provider: string;
  quality: string;
  videoUrl?: string;
};

export async function listDownloadServers(opts: {
  episodeHref: string;
  url4up?: string;
  url3rb?: string;
  epNum?: number | null;
  animeTitle?: string | null;
  force?: boolean;
  onUpdate?: (servers: DownloadServer[]) => void;
}): Promise<DownloadServer[]> {
  const complete = await fetchCompleteVideoServers({
    episodeUrl: opts.episodeHref,
    url4up: opts.url4up,
    url3rb: opts.url3rb,
    animeTitle: opts.animeTitle,
    episodeNumber: opts.epNum,
    force: opts.force,
    onPartial: (payload) => {
      const servers = selectDownloadCandidates([payload.data.servers]);
      if (servers.length) opts.onUpdate?.(servers);
    },
  }).catch(() => null);
  return selectDownloadCandidates([complete?.data.servers || []]);
}

export async function resolveDownloadUrl(opts: {
  episodeHref: string;
  url4up?: string;
  url3rb?: string;
  epNum?: number | null;
  animeTitle?: string | null;
  server?: { iframeUrl: string; provider: string; videoUrl?: string } | null;
}): Promise<{ url: string; provider: string } | null> {
  const resolveCandidate = async (server: { iframeUrl: string; provider: string; videoUrl?: string }) => {
    const usable = (url: string) =>
      url && validateMediaUrl(url, server.provider) &&
      videoContentType(url, server.provider) === "progressive"
        ? { url, provider: server.provider }
        : null;
    const cached = usable(server.videoUrl || "");
    if (cached) return cached;
    const result = await resolveVideo(server.iframeUrl, server.provider, { priority: true, fresh: true }).catch(() => null);
    return usable(result?.success ? result.data.videoUrl : "");
  };

  if (opts.server?.iframeUrl) {
    const selected = await resolveCandidate(opts.server);
    if (selected) return selected;
  }

  const complete = await fetchCompleteVideoServers({
    episodeUrl: opts.episodeHref,
    url4up: opts.url4up,
    url3rb: opts.url3rb,
    animeTitle: opts.animeTitle,
    episodeNumber: opts.epNum,
    force: true,
  }).catch(() => null);
  const downloadable = selectDownloadCandidates([complete?.data.servers || []]);
  for (const candidate of downloadable) {
    if (!isResolvedDownloadServer(candidate)) continue;
    const resolved = await resolveCandidate(candidate);
    if (resolved) return resolved;
  }
  return null;
}

export async function enrichServersFromUp4(servers: (VideoServer & { source?: string })[], url4up: string): Promise<(VideoServer & { source?: string })[]> {
  try {
    console.info(`[enrich] fetching anime4up servers from: ${url4up}`);
    // Fast lane: read the server list straight from anime4up's static HTML.
    // The headless render trips anime4up's ad redirects / JS gates and often
    // returns nothing, so try a direct GET first and only fall back to the
    // headless scrape if it yields no servers.
    let up4Servers: RawServer[] = [];
    try {
      up4Servers = await scrapeAnime4upServersDirect(url4up);
      console.info(`[enrich] direct fetch found ${up4Servers.length} anime4up servers`);
    } catch (e) {
      console.warn(`[enrich] direct fetch failed:`, e);
    }
    if (up4Servers.length === 0) {
      console.info(`[enrich] falling back to headless scrape`);
      const r = await scrapeVideoServers(url4up);
      console.info(`[enrich] headless found ${r.servers.length} anime4up servers`);
      up4Servers = r.servers;
    }
    const seen = new Set<string>(servers.map((s) => s.iframeUrl));
    const extra: (VideoServer & { source?: string })[] = [];
    for (const s of up4Servers) { if (!s.iframeUrl || seen.has(s.iframeUrl)) continue; seen.add(s.iframeUrl); extra.push({ ...s, id: `up4_${servers.length + extra.length}`, source: "anime4up" }); }
    console.info(`[enrich] added ${extra.length} new anime4up servers`);
    return [...servers, ...extra];
  } catch (e) {
    console.warn(`[enrich] failed to scrape anime4up:`, e);
    return servers;
  }
}

// ── Video resolve — iframe-hybrid path ──

// Providers we attempt to extract a direct stream from (→ custom <video>
// player), falling back to their iframe only when extraction yields nothing.
// dailymotion/videa/mp4upload are handled by their own branches above; this
// set covers the ones routed through directExtract generically.
const CUSTOM_PLAYER_PROVIDERS = new Set([
  "voe", "share4max", "streamruby", "uqload", "mixdrop", "okru",
  "streamwish", "doodstream", "vk", "mega",
  // videas.fr embeds inline their source in packed JS like streamwish, so
  // the generic static pass extracts them (mobile's extractVideas equivalent).
  "videas",
  // luluvdo/lulustream players request a plain .m3u8/.mp4 the generic static
  // pass + capture engine can resolve; without this the policy said
  // directThenIframe but the resolver never even tried and always painted the
  // embed.
  "luluvdo", "vikingfile",
  // witanime's "google" server: the main process resolves the Drive embed to
  // the original upload (progressive MP4) — see extractGoogleDrive.
  "gdrive",
  // anime3rb's first-party host: one static GET on the player page yields
  // direct tokenized .mp4 qualities, so extraction is near-instant and the
  // custom player is the normal path (iframe only as a last resort).
  "vid3rb",
]);

// Providers we expect to yield a direct stream (.m3u8/.mp4). When extraction
// for one of these comes back as an iframe fallback the extraction FAILED
// (transient Cloudflare check / slow embed) — caching that fallback would
// poison the user's Play click (or a retry) with a stale iframe for the full
// TTL, which is exactly why a server "sometimes" refused to run in the custom
// player. mp4upload and videa are included (their own branches return a
// direct stream or iframe).
const EXPECT_DIRECT_PROVIDERS = new Set([...CUSTOM_PLAYER_PROVIDERS, "mp4upload", "videa", "anime4upcdn"]);

type ResolvePayload = { success: true; data: { videoUrl: string; type: "hls" | "mp4" | "iframe"; subtitles?: { url: string; label?: string; lang?: string }[] } } | { success: false; error: string };
export type ResolveVideoOptions = { fresh?: boolean; priority?: boolean; background?: boolean };
const resolveCache = new Map<string, { ts: number; background: boolean; settled: boolean; promise: Promise<ResolvePayload> }>();
// 90s (was 15s): long enough that the prefetch fired when the server list
// loads still serves the user's Play click, and that a click during a slow
// in-flight extraction reuses that promise instead of starting a second
// one. Provider stream tokens live far longer than this, and the 410
// re-extract path covers the rare expiry anyway.
const RESOLVE_TTL = 90 * 1000;

export function resolveVideo(
  iframeUrl: string,
  provider: string,
  options: ResolveVideoOptions = {},
): Promise<ResolvePayload> {
  if (options.fresh) resolveCache.delete(iframeUrl);
  const hit = resolveCache.get(iframeUrl);
  // Completed warm-ups are safe to reuse; in-flight background jobs can be
  // cancelled by a Play click and must not hold its foreground extraction.
  const reusable = hit && Date.now() - hit.ts < RESOLVE_TTL && !(hit.background && !hit.settled && !options.background);
  if (reusable && hit) return hit.promise;
  // Only evict the cache when this promise is still the one stored: a stale
  // background resolve can settle AFTER a foreground click replaced the entry
  // (the click path deliberately supersedes background warm-ups), and an
  // unconditional delete would throw away the fresh foreground entry.
  const stillOwner = () => resolveCache.get(iframeUrl)?.promise === promise;
  const promise = doResolveVideo(iframeUrl, provider, options.background).then((r) => {
    // Don't cache hard failures, nor iframe fallbacks for providers we expect
    // to extract a direct stream from: those fallbacks mean extraction missed
    // this round, and caching them makes the next resolve (prefetch → click,
    // or a manual retry) replay the stale iframe instead of re-extracting.
    const isFallback = r.success && r.data?.type === "iframe";
    if (!r.success || (isFallback && EXPECT_DIRECT_PROVIDERS.has(provider))) {
      if (stillOwner()) resolveCache.delete(iframeUrl);
    } else if (stillOwner()) {
      const entry = resolveCache.get(iframeUrl)!;
      entry.settled = true;
      entry.ts = Date.now();
    }
    return r;
  }).catch((e) => { if (stillOwner()) resolveCache.delete(iframeUrl); throw e; });
  resolveCache.set(iframeUrl, { ts: Date.now(), background: !!options.background, settled: false, promise });
  return promise;
}

export function invalidateResolveCache(iframeUrl: string) { resolveCache.delete(iframeUrl); }

/** Called when the main process reports a network change: drop every
 *  session-scoped cache that can hold an empty/negative result produced while
 *  the connection was down. Without this, a source first queried during the
 *  outage stays remembered as "has nothing" for the rest of the session (the
 *  null promise memos below are never invalidated), so its servers never come
 *  back until the app restarts. Successful-only caches are left alone — their
 *  URLs stay valid across networks.
 */
export function invalidateNetworkCaches(): void {
  serversCache.clear();
  completeVideoServerRequests.clear();
  completeVideoServerHubs.clear();
  resolveCache.clear();
  a3rbServersMem.clear();
  a3rbBridgeTried.clear();
  definitiveMiss.clear();
  witAnimeUrlCache.clear();
  up4AnimeUrlCache.clear();
  clearAltTitlesCache();
  clearAnimeYearTypeCache();
}

async function doResolveVideo(iframeUrl: string, provider: string, background = false) {
  if (provider === "mega") {
    const direct = await window.pantoufa.directExtract?.(provider, iframeUrl, { background }).catch(() => null);
    return direct?.url && validateMediaUrl(direct.url, provider)
      ? { success: true as const, data: { videoUrl: direct.url, type: direct.type } }
      : { success: false as const, error: "Could not start MEGA native stream" };
  }
  if (provider === "dailymotion" || provider === "videa") {
    try {
      const direct = await window.pantoufa.directExtract?.(provider, iframeUrl, { background });
      if (direct?.url) return { success: true as const, data: { videoUrl: direct.url, type: direct.type } };
    } catch {}
    return { success: true as const, data: { videoUrl: iframeUrl, type: "iframe" as const } };
  }
  // mp4upload renders a BLACK player inside the embed iframe: loaded from
  // file://, document.referrer is empty and mp4upload anti-hotlinks it. Pull
  // the real .mp4 URL server-side and play it in the native player via the
  // proxy (which forces the canonical Referer the CDN wants). Fall back to
  // the iframe only if extraction comes up empty.
  if (provider === "mp4upload") {
    try {
      const direct = await window.pantoufa.directExtract?.(provider, iframeUrl, { background });
      if (direct?.url) return { success: true as const, data: { videoUrl: direct.url, type: direct.type } };
      if (direct?.denied) return { success: false as const, error: "MP4Upload file was removed" };
    } catch {}
    return { success: true as const, data: { videoUrl: iframeUrl, type: "iframe" as const } };
  }
  // Anime4up's featured servers (anime4up1/anime4up2) ship their token-signed
  // HLS master in the embed page's static HTML; the extractor returns the
  // highest-resolution variant so playback runs at max quality.
  if (provider === "anime4upcdn") {
    try {
      const direct = await window.pantoufa.directExtract?.(provider, iframeUrl, { background });
      if (direct?.url) {
        return {
          success: true as const,
          data: { videoUrl: direct.url, type: direct.type, subtitles: direct.subtitles },
        };
      }
      // VnxPlayer refused this episode's featured server. The refusal is
      // permanent for this URL and anime4up's own page shows the same thing,
      // so the iframe fallback below would only paint that refusal text inside
      // the player. Fail hard instead: the player marks the server broken and
      // auto-switches to the next one.
      if (direct?.denied) {
        return { success: false as const, error: "anime4up featured server refused this episode" };
      }
    } catch {}
    return { success: true as const, data: { videoUrl: iframeUrl, type: "iframe" as const } };
  }
  // Providers whose stream we can pull server-side (real .m3u8/.mp4 for the
  // capture set; data-options JSON for ok.ru). Extracting lets them play in
  // the custom <video> player instead of the provider's iframe. If extraction
  // comes up empty (Cloudflare, layout drift, geo-block), fall back to the
  // iframe so the user still gets a picture.
  if (CUSTOM_PLAYER_PROVIDERS.has(provider)) {
    try {
      const direct = await window.pantoufa.directExtract?.(provider, iframeUrl, { background });
      if (direct?.url) return { success: true as const, data: { videoUrl: direct.url, type: direct.type } };
      if (direct?.denied) return { success: false as const, error: "Video file is no longer available" };
    } catch {}
    return { success: true as const, data: { videoUrl: iframeUrl, type: "iframe" as const } };
  }
  // Remaining providers (generic/unknown): render the embed in a visible
  // iframe — we have no extractor for them, so the provider's own player
  // is the surface.
  return { success: true as const, data: { videoUrl: iframeUrl, type: "iframe" as const } };
}
