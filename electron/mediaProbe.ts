/** Small bounded checks shared by direct servers and aggregate mirror races. */
type Open = (url: string, range: string | null, signal: AbortSignal) => Promise<Response>;

export function mediaResponse(res: Response) {
  return (res.status === 200 || res.status === 206)
    && res.headers.get("content-length") !== "0"
    && !/text\/html|application\/(?:json|xhtml|problem\+json)/i.test(res.headers.get("content-type") || "");
}

const LIMIT = 2_000_000;
async function playlist(res: Response) {
  if (!res.body || Number(res.headers.get("content-length")) > LIMIT) {
    void res.body?.cancel().catch(() => {});
    return "";
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = "", bytes = 0;
  try {
    while (true) {
      const part = await reader.read();
      if (part.done) return (text + decoder.decode()).trim();
      if ((bytes += part.value.byteLength) > LIMIT) return "";
      text += decoder.decode(part.value, { stream: true });
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export async function probeStream(raw: string, open: Open, ms = 8000, hls = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  const failed = { ok: false, status: 0 };
  try {
    let url = new URL(raw);
    if (!/^https?:$/.test(url.protocol) || url.username || url.password) return failed;
    let manifest = hls || /\.m3u8$/i.test(url.pathname);
    const seen = new Set<string>();
    for (let depth = 0; depth <= 3; depth++) {
      if (seen.has(url.href)) return failed;
      seen.add(url.href);
      const range = manifest ? null : depth ? "bytes=0-511" : "bytes=0-1";
      let res = await open(url.href, range, controller.signal);
      if (!manifest && !depth && /mpegurl/i.test(res.headers.get("content-type") || "")) {
        // Extensionless HLS may have returned only the two requested bytes.
        manifest = true;
        if (res.status === 206) {
          void res.body?.cancel().catch(() => {});
          res = await open(url.href, null, controller.signal);
        }
      }
      const ok = mediaResponse(res);
      if (!ok || !manifest) {
        void res.body?.cancel().catch(() => {});
        return { ok, status: res.status };
      }
      const text = await playlist(res);
      if (!/^#EXTM3U(?:\s|$)/.test(text)) return failed;
      const uri = text.split(/\r?\n/).map(s => s.trim()).find(s => s && !s.startsWith("#"));
      if (!uri) return failed;
      const next = new URL(uri, res.url || url.href);
      if (!/^https?:$/.test(next.protocol) || next.username || next.password ||
          (url.protocol === "https:" && next.protocol !== "https:") ||
          /^(?:localhost|.*\.localhost|.*\.local|\[.*\]|\d+\.\d+\.\d+\.\d+)$/i.test(next.hostname)) return failed;
      manifest = !text.includes("#EXTINF:");
      if (manifest && !text.includes("#EXT-X-STREAM-INF:")) return failed;
      url = next;
    }
    return failed;
  } catch { return failed; }
  finally { clearTimeout(timer); controller.abort(); }
}
