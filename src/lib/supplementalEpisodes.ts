import type { AnimeDetail, Episode } from "./api";

// iQIYI Animation publishes the complete season in a single video. Use the
// official player at the finale transition with its Arabic track enabled.
export const finaleHref = "https://www.youtube.com/embed/C4EgSpv93AY";
export const finalePlayer = finaleHref + "?start=13885&cc_load_policy=1&cc_lang_pref=ar&hl=ar&playsinline=1&rel=0&autoplay=1";

export function isOfficialFallback(url?: string | null) {
  // Recognize old history entries locally. Never navigate to these old links.
  const value = url?.replace(/\/$/, "");
  return value === finaleHref || value === "https://osnplus.com/ar/episode/episode-16-77366" ||
    value === "https://tuktukcinemas.com/zi-jin-yu-miao-fang-s01-e16-last";
}

function identity(value: string) {
  return value.normalize("NFKC").toLowerCase()
    .replace(/(\d+)(?:st|nd|rd|th)[\s-]+season\b/g, "season $1")
    .replace(/\bs(?:eason)?[\s-]*0*(\d+)\b/g, "season $1")
    .replace(/[^a-z0-9\u0600-\u06ff\u3040-\u30ff\u3400-\u9fff]+/g, " ").trim();
}

function seriesKey(href: string | null | undefined) {
  if (!href) return "";
  try {
    const parts = new URL(href).pathname.split("/").filter(Boolean);
    if (!["anime", "episode", "titles", "watch"].includes(parts[0])) return "";
    return identity(decodeURIComponent(parts[1] || ""));
  } catch { return ""; }
}

// Ambiguous title searches may match a whole series instead of one cour.
// Permit extensions only on exact matches. For parts, keep the old range.
export function trustedSources(anchor: Episode[], up4: Episode[], a3rb: Episode[], title: string, up4Href?: string) {
  const numbers = new Set(anchor.filter(ep => !isOfficialFallback(ep.href)).map(ep => ep.number));
  const key = identity(title);
  const min = Math.min(...numbers);
  const max = Math.max(...numbers);
  const clamp = (rows: Episode[], page?: string) => {
    const other = seriesKey(page);
    const season = (s: string) => s.match(/\bseason (\d+)\b/)?.[1];
    if (other && season(other) && season(key) !== season(other) &&
        !(season(other) === "1" && !season(key))) return [];
    if (!numbers.size) return rows;
    if (!rows.some(e => numbers.has(e.number) && e.href)) return [];
    const exact = key && other === key && !/\b(part|cour|movie|ova|special)\b|الجزء/.test(key);
    return rows.filter(e => e.href && (e.number >= min && e.number <= max ||
      exact && e.number > 0 && !("inferred" in e && e.inferred)));
  };
  return { up4: clamp(up4, up4Href), a3rb: clamp(a3rb, a3rb.find(e => e.href)?.href || "") };
}

export function mergeEpisodes<T extends AnimeDetail>(detail: T, rows: Episode[]): T {
  const byNumber = new Map(detail.episodes.map(e => [e.number, e]));
  let changed = false;
  for (const row of rows) {
    const old = byNumber.get(row.number);
    if (!row.href || (old?.href && !isOfficialFallback(old.href) && !("inferred" in old && old.inferred))) continue;
    if (old?.href === row.href || ("inferred" in row && row.inferred)) continue;
    byNumber.set(row.number, row);
    changed = true;
  }
  if (!changed) return detail;
  const first = detail.episodes[0], last = detail.episodes[detail.episodes.length - 1];
  const direction = first && last && first.number > last.number ? -1 : 1;
  const episodes = [...byNumber.values()].sort((a, b) => direction * (a.number - b.number));
  return { ...detail, episodes, totalEpisodes: Math.max(detail.totalEpisodes || 0, episodes.length) };
}

export function witRows(html: string, page: string): Episode[] {
  const base = new URL(page);
  if (!/^https:\/\/(?:www\.)?witanime\.[a-z]+$/.test(base.origin)) return [];
  const slug = base.pathname.match(/^\/anime\/([^/]+)\/?$/)?.[1];
  if (!slug) return [];
  const found = new Map<number, Episode>();
  for (const [, link] of html.matchAll(/href=["']([^"']*\/watch\/[^"']+)["']/gi)) {
    try {
      const url = new URL(link, base);
      const parts = url.pathname.match(/^\/watch\/([^/]+)\/(\d+)\/?$/);
      if (!parts || url.origin !== base.origin || url.username || url.password || parts[1] !== slug) continue;
      const number = Number(parts[2]);
      if (number > 0 && number < 10000) found.set(number, {
        number, href: url.origin + url.pathname, title: "الحلقة " + number, type: "", screenshot: "",
      });
    } catch {}
  }
  return [...found.values()];
}

type Entry = { rows: Episode[]; until: number; pending?: Promise<Episode[]> };
const indexes = new Map<string, Entry>();

// Non-WitAnime detail pages previously searched WitAnime only after a user
// opened an episode, so a missing episode could never reach that lookup.
export function supplementEpisodes<T extends AnimeDetail>(detail: T, animeUrl = "",
  load?: () => Promise<Episode[]>, notify?: (next: T) => void, force = false): T {
  const key = identity(detail.title);
  if (!key || /\/movie\/|stardima\.com/i.test(animeUrl)) return detail;
  const cacheKey = animeUrl + "|" + key;
  const entry = indexes.get(cacheKey) ?? { rows: [], until: 0 };
  const fill = (rows: Episode[]) => {
    const matching = trustedSources(detail.episodes, [], rows, detail.title).a3rb;
    const next = mergeEpisodes(detail, matching);
    if (key !== "zi jin yu miao fang" || next.episodes.some(e => e.number === 16 && e.href)) return next;
    return mergeEpisodes(next, [{ number: 16, title: "الحلقة 16", type: "iQIYI", screenshot: "", href: finaleHref }]);
  };
  const initial = fill(entry.rows);
  if (load && notify && !/witanime\./i.test(animeUrl) && (force || entry.until < Date.now())) {
    if (!entry.pending) {
      if (indexes.size >= 100) indexes.delete(indexes.keys().next().value!);
      indexes.set(cacheKey, entry);
      entry.pending = load().catch(() => []).then(rows => {
        entry.until = Date.now() + (rows.length ? 300_000 : 60_000);
        if (rows.length) entry.rows = rows;
        entry.pending = undefined;
        return rows;
      });
    }
    void entry.pending.then(rows => {
      if (!rows.length) return;
      const next = fill(rows);
      if (next.episodes.length !== initial.episodes.length ||
          next.episodes.some((e,i) => e.href !== initial.episodes[i]?.href)) notify(next);
    }).catch(() => {});
  }
  return initial;
}
