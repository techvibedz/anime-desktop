const assert = require("node:assert/strict");
const fs = require("node:fs");
const ts = require("typescript");
const file = fs.existsSync("src/lib/supplementalEpisodes.ts") ? "src/lib/supplementalEpisodes.ts" : "lib/supplementalEpisodes.ts";
const helper = {};
new Function("exports", ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText)(helper);
const { mergeEpisodes, trustedSources, supplementEpisodes, witRows, finaleHref, isOfficialFallback } = helper;
const title = "Example Show 2nd Season";
const page = "https://witanime.site/anime/example-show-2nd-season";
const anchor = [3, 1].map(number => ({ number, href: page + "/" + number }));
const detail = { title, episodes: anchor, totalEpisodes: 2 };
const list = [1, 2, 3, 4].map(number => ({ number, href: "https://anime3rb.com/episode/example-show-season-2/" + number }));
const numbers = rows => rows.map(e => e.number);
const trusted = trustedSources(anchor, [], list, title);
assert.deepEqual(numbers(trusted.a3rb), [1, 2, 3, 4]);
const merged = mergeEpisodes(detail, trusted.a3rb);
assert.deepEqual(numbers(merged.episodes), [4, 3, 2, 1]);
assert.equal(merged.episodes[1].href, anchor[0].href);
assert.equal(merged.totalEpisodes, 4);
assert.equal(mergeEpisodes(merged, list), merged);
assert.equal(detail.episodes.length, 2);
assert.deepEqual(numbers(trustedSources(anchor, list, [], title, "https://animee4up.com/anime/example-show-2nd-season/").up4), [1, 2, 3, 4]);
assert.deepEqual(trustedSources(anchor, [], list.slice(3), title).a3rb, []);
assert.ok(!numbers(trustedSources(anchor, [], list, "Example Show Part 2").a3rb).includes(4));
assert.deepEqual(trustedSources(anchor, [], list, "Example Show Season 1").a3rb, []);
assert.ok(!numbers(trustedSources(anchor, [], list.map(e => ({...e, inferred: true})), title).a3rb).includes(4));
const zi = {title: "Zi Jin: Yu Miao Fang", episodes: anchor};
const official = supplementEpisodes(zi);
assert.equal(official.episodes[0].href, finaleHref);
assert.match(finaleHref, /^pantoufa:\/\/lookup\//);
assert(isOfficialFallback(finaleHref));
const retired = "https://www.youtube.com/embed/C4EgSpv93AY";
assert(isOfficialFallback(retired));
assert.equal(supplementEpisodes({...zi, episodes:[{number:16, href:retired}]}).episodes[0].href, finaleHref);
assert(isOfficialFallback("https://osnplus.com/ar/episode/episode-16-77366"));
assert(isOfficialFallback("https://tuktukcinemas.com/zi-jin-yu-miao-fang-s01-e16-last/"));
assert(!isOfficialFallback("https://www.youtube.com/embed/other"));
assert.equal(supplementEpisodes({...zi, title: "Zi Jin: Yu Miao Fang 2"}).episodes.length, 2);
assert.equal(mergeEpisodes(official, [{number:16, href:"native"}]).episodes[0].href, "native");
const html = [1,2,3,4,4].map(n => '<a href="/watch/example-show-2nd-season/' + n + '">').join("") +
  '<a href="/watch/unrelated/5"><a href="https://bad.invalid/watch/example-show-2nd-season/6">';
const rows = witRows(html, page);
assert.deepEqual(numbers(rows), [1,2,3,4]);
(async () => {
  let calls = 0;
  const load = async () => { calls++; return rows; };
  const open = () => new Promise(resolve => {
    assert.equal(supplementEpisodes(detail, "https://anime3rb.com/titles/example-show-season-2", load, resolve), detail);
  });
  const timeout = setTimeout(() => { throw Error("No episode update received"); }, 1500);
  const results = await Promise.all([open(), open()]);
  clearTimeout(timeout);
  assert.equal(calls, 1);
  for (const result of results) assert.deepEqual(numbers(result.episodes), [4,3,2,1]);
  console.log("Episode discovery passed: real links, season limits, gaps, finale, deduplication and native precedence");
})().catch(error => { console.error(error); process.exitCode = 1; });
