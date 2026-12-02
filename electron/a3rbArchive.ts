// Wayback Machine fallback for anime3rb pages (mobile lib/scraper/a3rbArchive.ts
// parity). Used only once anime3rb.com is CONFIRMED firewall-blocked for this
// network (a real browser was refused too) — never for an ordinary miss, since
// anime3rb tarpits unknown slugs and the renderer probes several per title.
//
// The `id_` modifier returns the raw captured HTML, so the renderer's existing
// parsers (title page, episode list, home JSON-LD, titles sitemap) accept it
// unchanged. Not for playback: vid3rb player tokens in a capture are long
// expired, and the renderer drops those servers (see scrapeAnime3rbEpisodeServers).

const AVAILABILITY_API = "https://archive.org/wayback/available";
const AVAILABILITY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const HTML_TTL_MS = 24 * 60 * 60 * 1000;
// ponytail: per-session maps; a session touches at most a few hundred pages.
const availability = new Map<string, { snapshot: string | null; ts: number }>();
const pages = new Map<string, { html: string; ts: number }>();

/** /web/<ts>/<url> → /web/<ts>id_/<url> (raw capture, no Wayback toolbar). */
export function rawSnapshotUrl(url: string): string {
  return url.replace(/^(https?:\/\/web\.archive\.org\/web\/\d+)\//, "$1id_/");
}

export async function resolveArchiveSnapshot(targetUrl: string, fetcher: typeof fetch = fetch): Promise<string | null> {
  const hit = availability.get(targetUrl);
  if (hit && Date.now() - hit.ts < AVAILABILITY_TTL_MS) return hit.snapshot;
  try {
    const res = await fetcher(`${AVAILABILITY_API}?url=${encodeURIComponent(targetUrl)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const closest = ((await res.json()) as {
      archived_snapshots?: { closest?: { url?: string; status?: string; available?: boolean } };
    })?.archived_snapshots?.closest;
    // Only captures that were a real 200 — not a snapshot of a block page.
    const snapshot = closest?.available && closest.url && closest.status === "200" ? rawSnapshotUrl(closest.url) : null;
    availability.set(targetUrl, { snapshot, ts: Date.now() });
    return snapshot;
  } catch {
    return null;
  }
}

export async function fetchArchiveHtml(
  targetUrl: string,
  looksValid: (html: string) => boolean,
  fetcher: typeof fetch = fetch,
): Promise<string | null> {
  const cached = pages.get(targetUrl);
  if (cached && Date.now() - cached.ts < HTML_TTL_MS) return looksValid(cached.html) ? cached.html : null;
  const snapshot = await resolveArchiveSnapshot(targetUrl, fetcher);
  if (!snapshot) return null;
  try {
    const res = await fetcher(snapshot, {
      headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const html = await res.text();
    if (!html || !looksValid(html)) return null;
    pages.set(targetUrl, { html, ts: Date.now() });
    return html;
  } catch {
    return null;
  }
}

/** Test hook. */
export function _resetArchive(): void {
  availability.clear();
  pages.clear();
}
