// Ramp test: how much traffic the site takes before it gets slow or refuses, inside a fixed budget
// of requests, so that it can be run on Cloudflare's free plan without using up the day.
//
//   npm run traffic:ramp                                  a local `npm run preview` (port 8787)
//   npm run traffic:ramp -- --url https://ubfix.site      the real site: at most 1,000 requests
//
//   --stages 2,5,10,20,40   requests per second, one stage after the other
//   --seconds 10            how long each stage lasts
//   --budget 1000           never send more than this (5,000 at most: 5% of the free plan's day)
//
// It is read-only: GET, signed out, only the addresses in VISIT. Requests go out on a clock,
// whether or not the earlier ones were answered, as real visitors do: a slow site is not spared.
// It stops by itself at the first sign of trouble (see `trouble`). The small daily traffic that
// checks the site is healthy is synthetic.mjs, next to this file.

const FREE_REQUESTS_A_DAY = 100_000;
const MAX_BUDGET = 5_000;
const MAX_IN_FLIGHT = 100;
/** A stage passes when fewer than 1% of its requests fail and 95% are answered within this time. */
const GOOD_P95_MS = 500;
const GOOD_FAILED = 0.01;

/**
 * What one signed-out visitor asks for in a five-minute visit, in this proportion: the page, what
 * the first screen loads, then the two lists an open tab reads again every minute.
 */
const VISIT = [
  "/", "/api/v1/me", "/api/v1/reports", "/api/v1/organizations", "/api/v1/categories",
  "/api/v1/reports", "/api/v1/organizations", "/api/v1/reports", "/api/v1/organizations", "/statistics",
  "/api/v1/statistics?days=30", "/api/v1/reports", "/api/v1/organizations", "/api/v1/reports", "/api/v1/organizations",
];
const VISIT_SECONDS = 300;

const args = Object.fromEntries(
  process.argv.slice(2).flatMap((a, i, all) => (a.startsWith("--") ? [[a.slice(2), all[i + 1]]] : [])),
);
const positive = (name, fallback, max = Infinity) => {
  const n = Number(args[name] ?? fallback);
  if (!(n > 0)) usage(`--${name} must be a number above 0.`);
  return Math.min(n, max);
};
function usage(message) {
  console.error(message);
  process.exit(2);
}

const base = (args.url ?? "http://localhost:8787").replace(/\/+$/, "");
const budget = Math.floor(positive("budget", 1000, MAX_BUDGET));
const seconds = positive("seconds", 10, 120);
const stages = (args.stages ?? "2,5,10,20,40").split(",").map(Number);
if (!stages.every((r) => r > 0 && r <= 200)) usage("--stages must be numbers from 1 to 200, such as 2,5,10.");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0;
const count = (list, test) => list.filter(test).length;

let sent = 0;
let inFlight = 0;

async function get(path) {
  sent++;
  inFlight++;
  const started = performance.now();
  const answer = { path, status: 0, code: "", cache: "", ms: 0 };
  try {
    const res = await fetch(base + path, {
      // The same marks as synthetic.mjs, so one Cloudflare rule and one log filter match both.
      headers: { "User-Agent": "FixUB-synthetic-traffic/1.0 (+read-only load check)", "X-Synthetic-Traffic": "1" },
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });
    const body = await res.text();
    answer.status = res.status;
    answer.cache = res.headers.get("x-fixub-cache") ?? "";
    // Cloudflare's own refusals carry a number: 1015 rate limited, 1027 the day's requests are
    // used up, 1102 too much CPU time or memory.
    if (res.status >= 400) answer.code = body.match(/\b(1015|1027|1102)\b/)?.[1] ?? (res.headers.get("cf-mitigated") ? "challenge" : "");
  } catch (err) {
    answer.code = String(err.cause?.code ?? err.name);
  }
  answer.ms = performance.now() - started;
  inFlight--;
  return answer;
}
const isFailed = (a) => a.status === 0 || a.status >= 400;

/** Why to stop now, or null. Pushing on would only use up the day's allowance, or hurt real visitors. */
function trouble(answers) {
  const refused = answers.find((a) => a.status === 429 || a.status === 403 || ["1015", "1027", "1102", "challenge"].includes(a.code));
  if (refused) return `Cloudflare refused a request: ${refused.status} ${refused.code} on ${refused.path}`;
  const failed = count(answers, isFailed);
  if (failed >= 3 && failed / answers.length > 0.05) return `${failed} of ${answers.length} requests failed`;
  return null;
}

console.log(`Ramp test → ${base}   budget ${budget} requests (${((budget / FREE_REQUESTS_A_DAY) * 100).toFixed(1)}% of a free day)\n`);
const first = await get("/api/health");
if (isFailed(first)) usage(`${base}/api/health answered ${first.status || first.code}. Nothing else was sent.`);

const row = (...cells) => console.log(cells.map((c, i) => String(c).padStart([7, 10, 6, 8, 8, 8, 8, 7, 7][i])).join(""));
row("req/s", "visitors", "sent", "p50 ms", "p95 ms", "p99 ms", "failed", "cached", "result");

const all = [];
let passed = null;
let stop = null;
let next = 0;
for (const rate of stages) {
  const planned = Math.round(rate * seconds);
  if (sent + planned > budget) {
    stop = `the budget: ${rate} requests a second needs ${planned} more, ${budget - sent} are left`;
    break;
  }
  const answers = [];
  const open = [];
  const started = performance.now();
  let dropped = 0;
  for (let i = 0; i < planned && !stop; i++) {
    const wait = started + (i * 1000) / rate - performance.now();
    if (wait > 0) await sleep(wait);
    if (inFlight >= MAX_IN_FLIGHT) {
      dropped++; // the site (or this computer) is that far behind
      continue;
    }
    open.push(get(VISIT[next++ % VISIT.length]).then((a) => answers.push(a)));
    stop = trouble(answers);
  }
  await Promise.all(open);
  stop ??= trouble(answers);
  all.push(...answers);

  const ms = answers.map((a) => a.ms).sort((a, b) => a - b);
  const failed = count(answers, isFailed) + dropped;
  const good = !stop && failed / planned < GOOD_FAILED && at(ms, 0.95) <= GOOD_P95_MS;
  const visitors = Math.round((rate * VISIT_SECONDS) / VISIT.length);
  row(rate, visitors, answers.length, ...[0.5, 0.95, 0.99].map((q) => Math.round(at(ms, q))), failed, count(answers, (a) => a.cache === "HIT"), good ? "ok" : "LIMIT");
  if (good) passed = { rate, visitors };
  else stop ??= `95% of the requests took up to ${Math.round(at(ms, 0.95))} ms (the goal is ${GOOD_P95_MS}), ${failed} failed`;
  if (stop) break;
}

console.log("\nBy address:");
for (const path of [...new Set(VISIT)]) {
  const ms = all.filter((a) => a.path === path).map((a) => a.ms).sort((a, b) => a - b);
  if (ms.length) console.log(`  ${path.padEnd(28)} ${String(ms.length).padStart(5)} requests   p50 ${Math.round(at(ms, 0.5))} ms   p95 ${Math.round(at(ms, 0.95))} ms`);
}

const visits = Math.floor(FREE_REQUESTS_A_DAY / VISIT.length);
console.log(`\nStopped by ${stop ?? "the end of the last stage: no limit found"}.`);
console.log(passed ? `Good up to ${passed.rate} requests a second, about ${passed.visitors} visitors at the same time.` : "No stage was good.");
console.log(`Sent ${sent} requests, ${((sent / FREE_REQUESTS_A_DAY) * 100).toFixed(2)}% of the free plan's day.`);
console.log(`The free plan's requests are enough for about ${visits.toLocaleString("en")} visits of five minutes a day, if nothing else used them.`);
console.log("Rows read from D1 are a second daily limit (5 million) and not visible from here: npx wrangler d1 info fixub");
// Slow or refusing is an answer, not a failure of the test. Only "nothing worked" is.
process.exit(passed ? 0 : 1);
