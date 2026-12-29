import type { AnimeDetail } from "./api";

// The Arabic listings stop at 14/15. Keep this separate from scraped metadata
// so a normal listing takes precedence as soon as the source catches up.
const finale = "https://tuktukcinemas.com/zi-jin-yu-miao-fang-s01-e16-last/";
const title = "Zi Jin: Yu Miao Fang";

export function supplementEpisodes<T extends AnimeDetail>(detail: T): T {
  if (!/^zi[ -]jin\s*:?\s+yu[ -]miao[ -]fang$/i.test(detail.title.trim()) ||
      detail.episodes.some(ep => ep.number === 16 && ep.href)) return detail;
  const episodes = detail.episodes.filter(ep => ep.number !== 16);
  const descending = episodes.length > 1 && episodes[0].number > episodes[episodes.length - 1].number;
  const ep = { number: 16, title: "الحلقة 16", type: "", screenshot: "", href: finale };
  return { ...detail, totalEpisodes: Math.max(16, detail.totalEpisodes || 0),
    episodes: descending ? [ep, ...episodes] : [...episodes, ep] };
}

export function supplementalServers(url: string) {
  if (url.replace(/\/$/, "") !== finale.slice(0, -1)) return null;
  // Public embed IDs from the episode's player. Resolve signed media at play time.
  const servers = [["720p", "jxx5pa2gi2pp"], ["480p", "uksz43e87alx"], ["Source", "v79s0toza9pl"]]
    .map(([quality, id]) => ({ id, name: "MP4Upload " + quality, provider: "mp4upload",
      source: "tuktuk", iframeUrl: "https://www.mp4upload.com/embed-" + id + ".html" }));
  return { success: true, data: { animeTitle: title, episodeTitle: "الحلقة 16", animeHref: "",
    navigation: { prev: null, next: null }, servers, serverCount: servers.length } };
}
