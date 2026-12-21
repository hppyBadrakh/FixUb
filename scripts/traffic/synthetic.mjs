// Synthetic traffic: a randomised batch of read-only requests against a FixUB site, to exercise the
// Worker, D1 and the public pages. GET only: it never signs in, files a report or writes anything.
//
//   node scripts/traffic/synthetic.mjs [--url https://ubfix.site] [--requests 40] [--concurrency 1] [--max-delay 4000] [--seed 123]
//
// Env: SITE_URL, TRAFFIC_REQUESTS, TRAFFIC_CONCURRENCY, TRAFFIC_MAX_DELAY_MS, TRAFFIC_SEED (flags win).
// --concurrency N runs N virtual visitors at once, each pausing a random time between requests.
// Exit code 1 when more than 20% of the requests fail (5xx, network error, or 4xx on a path
// that must answer), so a scheduled run shows red when the site is unhealthy.
// Requests carry "FixUB-synthetic-traffic" in the User-Agent and an X-Synthetic-Traffic header,
// so logs can filter them out and a Cloudflare skip rule can match them.

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith("--") ? [[a.slice(2), all[i + 1]]] : [])),
);
const base = (args.url || process.env.SITE_URL || "https://ubfix.site").replace(/\/+$/, "");
const total = Math.min(Number(args.requests || process.env.TRAFFIC_REQUESTS || 40), 20000);
const concurrency = Math.min(Math.max(Number(args.concurrency || process.env.TRAFFIC_CONCURRENCY || 1), 1), 20);
const maxDelay = Math.min(Number(args["max-delay"] || process.env.TRAFFIC_MAX_DELAY_MS || 4000), 30000);
const seed = Number(args.seed || process.env.TRAFFIC_SEED || Date.now() % 2 ** 31);

// mulberry32: a seeded generator, so a run can be repeated with --seed.
let s = seed >>> 0;
const rand = () => {
  s = (s + 0x6d2b79f5) >>> 0;
  let t = s;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (a) => a[Math.floor(rand() * a.length)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const headers = {
  "User-Agent": "FixUB-synthetic-traffic/1.0 (+read-only load check)",
  "X-Synthetic-Traffic": "1",
  "Accept-Language": pick(["mn", "en", "mn,en;q=0.8"]),
};

async function get(path, { mustOk = true } = {}) {
  const started = Date.now();
  try {
    const res = await fetch(base + path, { headers, redirect: "manual", signal: AbortSignal.timeout(30000) });
    const body = await res.text();
    const ok = res.status < 400 || (!mustOk && res.status < 500);
    const h = ["server", "cf-ray", "cf-mitigated", "content-type"].map((k) => `${k}=${res.headers.get(k) ?? "-"}`).join(" ");
    return { path, status: res.status, ms: Date.now() - started, ok, body, h };
  } catch (err) {
    return { path, status: 0, ms: Date.now() - started, ok: false, body: "", error: String(err.cause?.code || err.message) };
  }
}

// What a visitor can read without signing in. Weights make the home page and the map data the
// most common, like real use.
const fixed = [
  ["/", 5], ["/statistics", 2], ["/login", 1], ["/privacy", 1], ["/terms", 1], ["/reports/new", 1],
  ["/api/health", 2], ["/api/v1/categories", 2], ["/api/v1/statistics", 2], ["/api/v1/organizations", 1],
  ["/api/v1/reports", 4],
];

const boxes = [
  "106.75,47.85,107.10,48.00", // Ulaanbaatar
  "106.85,47.88,106.98,47.95",
  "106.90,47.90,106.94,47.93",
];
const statuses = ["reported", "in_progress", "resolved", "reported,in_progress"];

function buildQueue(reports, categories) {
  const bag = fixed.flatMap(([p, w]) => Array(w).fill(p));
  const q = [];
  for (let i = 0; i < total; i++) {
    const r = rand();
    if (r < 0.2 && reports.length) {
      const rep = pick(reports);
      q.push(pick([`/reports/${rep.id}`, `/api/v1/reports/${rep.id}`, `/api/v1/reports?ref=${rep.ref ?? rep.reference ?? ""}`]));
    } else if (r < 0.35) {
      q.push(`/api/v1/reports?bbox=${pick(boxes)}&status=${pick(statuses)}`);
    } else if (r < 0.45 && categories.length) {
      q.push(`/api/v1/reports?category=${pick(categories)}`);
    } else if (r < 0.5) {
      q.push(pick(["/does-not-exist-" + Math.floor(rand() * 1e6), "/api/v1/reports/none-" + Math.floor(rand() * 1e6)])); // 404 path
    } else {
      q.push(pick(bag));
    }
  }
  return q;
}

const isExpected404 = (p) => p.includes("none-") || p.includes("does-not-exist");

console.log(`synthetic traffic → ${base}  requests=${total} concurrency=${concurrency} max-delay=${maxDelay}ms seed=${seed}`);

// Seed the random paths with real ids and categories from the site itself.
const list = await get("/api/v1/reports");
const cats = await get("/api/v1/categories");
let reports = [], categories = [];
try { reports = JSON.parse(list.body).data.reports ?? []; } catch {}
try { categories = (JSON.parse(cats.body).data.categories ?? []).map((c) => c.id ?? c.slug).filter(Boolean); } catch {}
console.log(`known: ${reports.length} reports, ${categories.length} categories`);

const queue = buildQueue(reports, categories);
const results = [];
// N virtual visitors share one queue; each pauses a random time after every request.
await Promise.all(
  Array.from({ length: concurrency }, async () => {
    while (queue.length) {
      const path = queue.shift();
      const r = await get(path, { mustOk: !isExpected404(path) });
      if (isExpected404(path)) r.ok = r.status === 404;
      results.push(r);
      console.log(`${r.ok ? "ok  " : "FAIL"} ${String(r.status).padStart(3)} ${String(r.ms).padStart(5)}ms ${path}${r.error ? " " + r.error : ""}`);
      await sleep(Math.floor(rand() * maxDelay));
    }
  }),
);

const failed = results.filter((r) => !r.ok);
if (failed.length) {
  const f = failed[0];
  console.log(`\nfirst failure ${f.path}: ${f.status} ${f.h ?? ""}\n${f.body.replace(/\s+/g, " ").slice(0, 300)}`);
}
const ms = results.map((r) => r.ms).sort((a, b) => a - b);
console.log(
  `\n${results.length} requests, ${failed.length} failed, p50=${ms[Math.floor(ms.length / 2)]}ms p95=${ms[Math.floor(ms.length * 0.95)]}ms max=${ms.at(-1)}ms`,
);
const challenged = results.filter((r) => /Attention Required|cf-chl|Just a moment/.test(r.body)).length;
if (challenged) console.log(`::warning::${challenged} responses were Cloudflare challenge pages: allow this traffic in Cloudflare (see README, Operations).`);
process.exit(failed.length / results.length > 0.2 ? 1 : 0);
