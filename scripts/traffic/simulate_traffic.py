#!/usr/bin/env python3
"""
Simulates a day of realistic FixUB traffic, for load / insights testing. Standard library only.

What it does
  * Sessions arrive as a Poisson process whose rate follows a daily curve for Ulaanbaatar
    (UTC+8): quiet night, morning commute peak, lunch bump, big evening peak.
  * Each session is one of four personas, with a journey that mimics what the screens call:
        anonymous (map pans, report details, track-by-ref, statistics)      ~80%
        citizen   (demo sign-in, notifications bell, "my reports")          ~12%
        staff     (demo sign-in, org dashboard, queue, activity)             ~5%
        admin     (demo sign-in, dashboard, queue filters, users, activity)  ~3%
  * With --randomize, every day differs (volume, weekend dip, peak timing, persona mix, burstiness,
    surges). The seed is printed, so any interesting day can be replayed with --seed.
  * Think time between requests is log-normal, like a person reading a screen.
  * It reports per-endpoint latency (p50/p95/p99), status codes and a per-hour table, so you can
    see how latency moves along the daily curve.

What it does NOT do
  * Writes (new reports, "me too", status changes). Those are Next server actions with per-user
    rate limits (src/server/rate-limit.ts), so they are better covered by the Playwright suite.
  * Fetch JS/CSS/map tiles. It loads HTML pages and the JSON API only.

Quick start (local Docker database, `npm run db:up && npm run db:migrate && npm run db:seed && npm run dev`)
    python3 scripts/traffic/simulate_traffic.py                       # a full day, real time (24 h)
    python3 scripts/traffic/simulate_traffic.py --speedup 48          # a full day in 30 minutes
    python3 scripts/traffic/simulate_traffic.py --speedup 48 --daily-sessions 20000   # heavier day
    python3 scripts/traffic/simulate_traffic.py --smoke               # 1 minute sanity check

Signed-in personas need DEMO_LOGIN=true on the target (local or CI). Without it the script
detects the 404 on /api/auth/demo/sign-in and continues with anonymous traffic only.

Remote targets (e.g. production) are refused unless you pass --allow-remote. Only point this at
a site you own, at a rate you have agreed; Cloudflare may also rate-limit or challenge it.
"""

from __future__ import annotations

import argparse
import json
import math
import random
import sys
import threading
import time
import urllib.error
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

UB_TZ = timezone(timedelta(hours=8))  # Ulaanbaatar has no DST
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]"}

# Relative traffic by hour of day in Ulaanbaatar. Shape, not measurement: tune to your own
# analytics once you have a week of real data (see --profile).
DEFAULT_HOURLY = [
    1, 0.6, 0.4, 0.3, 0.3, 0.6,      # 00-05
    1.5, 3.5, 6, 5, 4, 4.5,           # 06-11  morning commute
    5.5, 5, 4, 4, 4.5, 6,             # 12-17  lunch bump, afternoon ramp
    7.5, 8, 7, 5.5, 3.5, 2,           # 18-23  evening peak
]

PERSONAS = [("anonymous", 80), ("citizen", 12), ("staff", 5), ("admin", 3)]
CITIZENS = ["u-citizen", "u-citizen-2"]
STAFF = ["u-road-staff", "u-road-mgr", "u-light-staff", "u-san-staff", "u-water-staff"]
ADMINS = ["u-admin"]

# Ulaanbaatar map extent the public map is panned around in.
UB_BOX = (106.75, 47.82, 107.10, 47.98)
STATUSES = ["reported", "investigating", "in_progress", "resolved", "closed"]  # src/server/schemas/operations.ts


# --------------------------------------------------------------------------- metrics


class Metrics:
    def __init__(self, log_path: str | None):
        self.lock = threading.Lock()
        self.lat: dict[str, list[float]] = defaultdict(list)
        self.codes: dict[str, dict[str, int]] = defaultdict(lambda: defaultdict(int))
        self.hour_lat: dict[int, list[float]] = defaultdict(list)
        self.hour_err: dict[int, int] = defaultdict(int)
        self.total = 0
        self.errors = 0
        self.rate_limited = 0
        self.sessions_started = 0
        self.sessions_done = 0
        self.dropped = 0
        self.window = []  # (ms, ok) since last periodic print
        self.log = open(log_path, "a", buffering=1) if log_path else None

    def record(self, persona: str, label: str, status: int, ms: float, ok: bool, sim_hour: int):
        with self.lock:
            self.total += 1
            self.lat[label].append(ms)
            self.codes[label][str(status)] += 1
            self.hour_lat[sim_hour].append(ms)
            if status == 429:
                self.rate_limited += 1
            if not ok:
                self.errors += 1
                self.hour_err[sim_hour] += 1
            self.window.append((ms, ok))
            if self.log:
                self.log.write(
                    json.dumps({"t": round(time.time(), 3), "sim_hour": sim_hour, "persona": persona,
                                "endpoint": label, "status": status, "ms": round(ms, 1), "ok": ok}) + "\n"
                )

    def drain_window(self):
        with self.lock:
            w, self.window = self.window, []
        return w


def pct(values: list[float], p: float) -> float:
    if not values:
        return float("nan")
    s = sorted(values)
    k = (len(s) - 1) * p / 100
    lo, hi = math.floor(k), math.ceil(k)
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


# --------------------------------------------------------------------------- HTTP session


class Shared:
    """Report ids / refs / category slugs learnt from responses, so detail calls hit real rows."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reports: list[tuple[str, str]] = []  # (id, ref)
        self.categories: list[str] = []
        self.demo_login_available = True

    def learn_reports(self, data):
        rows = (data or {}).get("data", {}).get("reports", []) if isinstance(data, dict) else []
        pairs = [(r.get("id"), r.get("ref")) for r in rows if isinstance(r, dict) and r.get("id")]
        if pairs:
            with self.lock:
                self.reports = (pairs + self.reports)[:500]

    def learn_categories(self, data):
        rows = (data or {}).get("data", {}).get("categories", []) if isinstance(data, dict) else []
        slugs = [c.get("slug") for c in rows if isinstance(c, dict) and c.get("slug")]
        if slugs:
            with self.lock:
                self.categories = slugs

    def pick_report(self):
        with self.lock:
            return random.choice(self.reports) if self.reports else None

    def pick_category(self):
        with self.lock:
            return random.choice(self.categories) if self.categories else None


class Visitor:
    def __init__(self, cfg, metrics: Metrics, shared: Shared, persona: str, stop: threading.Event, clock):
        self.cfg, self.m, self.shared, self.persona, self.stop, self.clock = cfg, metrics, shared, persona, stop, clock
        self.cookies: dict[str, str] = {}

    def think(self, scale: float = 1.0):
        # Log-normal around ~4 s: most pauses short, a few long reads.
        secs = random.lognormvariate(math.log(4.0), 0.7) * scale / self.cfg.think_scale
        self.stop.wait(min(secs, 60))

    def request(self, label, method, path, *, body=None, headers=None, expect=(200,), page=False):
        if self.stop.is_set():
            return 0, None
        h = {"User-Agent": "fixub-traffic-sim/1.0", "Accept": "text/html" if page else "application/json",
             "Origin": self.cfg.base}
        if self.cookies:
            h["Cookie"] = "; ".join(f"{k}={v}" for k, v in self.cookies.items())
        data = None
        if body is not None:
            data = json.dumps(body).encode()
            h["Content-Type"] = "application/json"
        h.update(headers or {})
        req = urllib.request.Request(self.cfg.base + path, data=data, headers=h, method=method)
        t0 = time.perf_counter()
        status, payload = 0, None
        try:
            with urllib.request.urlopen(req, timeout=self.cfg.timeout) as resp:
                status, raw = resp.status, resp.read()
                for c in resp.headers.get_all("Set-Cookie") or []:
                    k, _, v = c.split(";", 1)[0].partition("=")
                    self.cookies[k.strip()] = v.strip()
        except urllib.error.HTTPError as e:
            status, raw = e.code, e.read()
        except Exception:  # timeout, connection refused/reset: status 0
            raw = b""
        ms = (time.perf_counter() - t0) * 1000
        if not page and raw:
            try:
                payload = json.loads(raw)
            except ValueError:
                payload = None
        ok = status in expect
        self.m.record(self.persona, label, status, ms, ok, self.clock().hour)
        if status == 429:
            self.stop.wait(2.0)  # back off like a well-behaved client
        return status, payload

    def get(self, label, path, **kw):
        return self.request(label, "GET", path, **kw)

    # ---- shared building blocks -------------------------------------------------

    def sign_in(self, user_id: str) -> bool:
        if not self.shared.demo_login_available:
            return False
        status, _ = self.request("POST /api/auth/demo/sign-in", "POST", "/api/auth/demo/sign-in",
                                 body={"userId": user_id}, expect=(200, 404))
        if status == 404:
            self.shared.demo_login_available = False
            print("note: demo sign-in is not available on this target (DEMO_LOGIN off?): "
                  "continuing with anonymous traffic only", file=sys.stderr)
            return False
        return status == 200

    def map_pan(self):
        w, s, e, n = UB_BOX
        span = random.choice([0.01, 0.03, 0.06, 0.12, 0.25])
        cx = random.uniform(w + span / 2, e - span / 2) if e - w > span else (w + e) / 2
        cy = random.uniform(s + span * 0.3, n - span * 0.3)
        box = f"{cx - span / 2:.5f},{cy - span * 0.3:.5f},{cx + span / 2:.5f},{cy + span * 0.3:.5f}"
        q = f"bbox={box}"
        if random.random() < 0.3:
            q += "&status=" + ",".join(random.sample(STATUSES, random.randint(1, 3)))
        cat = self.shared.pick_category()
        if cat and random.random() < 0.25:
            q += f"&category={cat}"
        _, data = self.get("GET /api/v1/reports?bbox", f"/api/v1/reports?{q}")
        self.shared.learn_reports(data)

    def report_detail(self):
        picked = self.shared.pick_report()
        if not picked:
            return
        rid, _ = picked
        self.get("GET /reports/{id} (page)", f"/reports/{rid}", page=True, expect=(200, 404))
        self.get("GET /api/v1/reports/{id}", f"/api/v1/reports/{rid}", expect=(200, 404))

    # ---- journeys ----------------------------------------------------------------

    def anonymous(self):
        self.get("GET / (page)", "/", page=True)
        self.get("GET /api/v1/me", "/api/v1/me")
        _, data = self.get("GET /api/v1/categories", "/api/v1/categories")
        self.shared.learn_categories(data)
        for _ in range(random.choice([1, 2, 2, 3, 4, 6])):
            self.think()
            self.map_pan()
            if random.random() < 0.35:
                self.think()
                self.report_detail()
        r = random.random()
        if r < 0.15:
            self.think()
            self.get("GET /statistics (page)", "/statistics", page=True)
            self.get("GET /api/v1/statistics", f"/api/v1/statistics?days={random.choice([7, 30, 90])}")
        elif r < 0.25:
            picked = self.shared.pick_report()
            if picked and picked[1]:
                self.think()
                self.get("GET /api/v1/reports?ref", f"/api/v1/reports?ref={picked[1]}")
        elif r < 0.28:
            self.get("GET /api/health", "/api/health")

    def citizen(self):
        if not self.sign_in(random.choice(CITIZENS)):
            return self.anonymous()
        self.get("GET /api/v1/me", "/api/v1/me")
        self.get("GET /api/v1/notifications", "/api/v1/notifications")
        self.think()
        self.get("GET /my-reports (page)", "/my-reports", page=True)
        self.get("GET /api/v1/reports?mine=1", "/api/v1/reports?mine=1")
        for _ in range(random.randint(0, 3)):
            self.think()
            self.report_detail()
        for _ in range(random.randint(0, 3)):  # the bell polls
            self.think(3)
            self.get("GET /api/v1/notifications", "/api/v1/notifications")

    def staff(self):
        if not self.sign_in(random.choice(STAFF)):
            return self.anonymous()
        self.get("GET /api/v1/me", "/api/v1/me")
        self.get("GET /staff (page)", "/staff", page=True)
        days = random.choice([1, 7, 30])
        self.get("GET /api/v1/staff/dashboard", f"/api/v1/staff/dashboard?days={days}")
        self.get("GET /api/v1/staff/reports", "/api/v1/staff/reports")
        self.get("GET /api/v1/notifications", "/api/v1/notifications")
        for _ in range(random.randint(1, 4)):
            self.think(2)
            if random.random() < 0.5:
                self.get("GET /api/v1/staff/activity", f"/api/v1/staff/activity?limit={random.choice([20, 50, 100])}")
            else:
                self.report_detail()

    def admin(self):
        if not self.sign_in(random.choice(ADMINS)):
            return self.anonymous()
        self.get("GET /api/v1/me", "/api/v1/me")
        self.get("GET /admin (page)", "/admin", page=True)
        self.get("GET /api/v1/admin/dashboard", f"/api/v1/admin/dashboard?days={random.choice([1, 7, 30])}")
        self.get("GET /api/v1/admin/reports", "/api/v1/admin/reports?limit=100")
        for _ in range(random.randint(1, 5)):
            self.think(2)
            r = random.random()
            if r < 0.35:
                q = random.choice(["priority=pending", "status=reported", "organizationId=none",
                                   "sort=oldest", "sort=newest&limit=200", "priority=critical,pending"])
                self.get("GET /api/v1/admin/reports?filter", f"/api/v1/admin/reports?{q}")
            elif r < 0.55:
                self.get("GET /api/v1/admin/activity", f"/api/v1/admin/activity?limit={random.choice([50, 100, 200])}")
            elif r < 0.70:
                self.get("GET /api/v1/admin/users", "/api/v1/admin/users")
                self.get("GET /api/v1/organizations", "/api/v1/organizations")
            elif r < 0.85:
                self.get("GET /admin/reports (page)", "/admin/reports", page=True)
            else:
                self.report_detail()

    def run(self):
        getattr(self, self.persona)()


# --------------------------------------------------------------------------- scheduling


def poisson(lam: float) -> int:
    if lam <= 0:
        return 0
    if lam > 30:
        return max(0, int(random.gauss(lam, math.sqrt(lam)) + 0.5))
    l, k, p = math.exp(-lam), 0, 1.0
    while True:
        p *= random.random()
        if p <= l:
            return k
        k += 1


def hourly_weight(profile: list[float], sim_now: datetime) -> float:
    """Linear interpolation between hour centres, so the rate changes smoothly."""
    x = sim_now.hour + sim_now.minute / 60 + sim_now.second / 3600 - 0.5
    i = math.floor(x)
    f = x - i
    return profile[i % 24] * (1 - f) + profile[(i + 1) % 24] * f


def print_summary(m: Metrics, sim_now: datetime, label="window"):
    w = m.drain_window()
    if not w:
        print(f"[{sim_now:%a %H:%M} UB] no requests in this {label}", flush=True)
        return
    lat = [x[0] for x in w]
    err = sum(1 for x in w if not x[1])
    with m.lock:
        inflight = m.sessions_started - m.sessions_done
        print(f"[{sim_now:%a %H:%M} UB] {len(w):5d} req | p50 {pct(lat, 50):6.0f} ms  p95 {pct(lat, 95):6.0f} ms"
              f" | errors {err} | sessions in flight {inflight} | dropped {m.dropped} | 429s {m.rate_limited}", flush=True)


def final_report(m: Metrics, wall: float, sim_hours: float) -> float:
    print("\n" + "=" * 100)
    print(f"Requests {m.total}   errors {m.errors} ({100 * m.errors / max(m.total, 1):.2f}%)   "
          f"429s {m.rate_limited}   sessions {m.sessions_done}/{m.sessions_started}   "
          f"dropped (saturated) {m.dropped}   wall {wall:.0f}s   avg {m.total / max(wall, 1e-9):.1f} req/s")
    print("-" * 100)
    print(f"{'endpoint':42s} {'n':>7s} {'p50':>7s} {'p95':>7s} {'p99':>7s} {'max':>7s}  statuses")
    for label in sorted(m.lat, key=lambda k: -len(m.lat[k])):
        v = m.lat[label]
        codes = " ".join(f"{k}:{c}" for k, c in sorted(m.codes[label].items()))
        print(f"{label:42s} {len(v):7d} {pct(v, 50):7.0f} {pct(v, 95):7.0f} {pct(v, 99):7.0f} {max(v):7.0f}  {codes}")
    print("-" * 100)
    print("By simulated hour of day (UB time):  hour  requests  p95 ms  errors")
    for h in sorted(m.hour_lat):
        v = m.hour_lat[h]
        print(f"                                     {h:02d}   {len(v):7d}  {pct(v, 95):6.0f}  {m.hour_err[h]:6d}")
    print("=" * 100)
    return m.errors / max(m.total, 1)


def write_summary(path: str, m: Metrics, wall: float, cfg, err_rate: float) -> None:
    allv = [x for v in m.lat.values() for x in v]
    out = {
        "base": cfg.base, "seed": cfg.seed, "speedup": cfg.speedup, "sim_hours": cfg.sim_hours,
        "daily_sessions": cfg.daily_sessions, "randomize": cfg.randomize, "wall_seconds": round(wall, 1),
        "requests": m.total, "errors": m.errors, "error_rate": err_rate, "rate_limited": m.rate_limited,
        "sessions_started": m.sessions_started, "sessions_done": m.sessions_done, "dropped": m.dropped,
        "req_per_s": m.total / max(wall, 1e-9),
        "p50": pct(allv, 50), "p95": pct(allv, 95), "p99": pct(allv, 99), "max": max(allv, default=0),
        "endpoints": {k: {"n": len(v), "p50": pct(v, 50), "p95": pct(v, 95), "p99": pct(v, 99),
                          "codes": dict(m.codes[k])} for k, v in m.lat.items()},
        "hours": {str(h): {"n": len(v), "p95": pct(v, 95), "errors": m.hour_err[h]} for h, v in sorted(m.hour_lat.items())},
    }
    with open(path, "w") as f:
        json.dump(out, f, indent=1)


def main() -> int:
    ap = argparse.ArgumentParser(description="Simulate a day of FixUB traffic.",
                                 formatter_class=argparse.ArgumentDefaultsHelpFormatter)
    ap.add_argument("--base-url", default="http://localhost:3000")
    ap.add_argument("--allow-remote", action="store_true", help="permit a non-local --base-url")
    ap.add_argument("--daily-sessions", type=int, default=1500, help="visitor sessions per simulated 24 h")
    ap.add_argument("--sim-hours", type=float, default=24, help="length of the simulated period")
    ap.add_argument("--speedup", type=float, default=1, help="simulated seconds per real second (arrival rate scales with it)")
    ap.add_argument("--start-hour", type=float, default=None, help="simulated start, hour of day UB time (default: now)")
    ap.add_argument("--max-sessions", type=int, default=64, help="concurrent sessions; arrivals beyond this are counted as dropped")
    ap.add_argument("--think-scale", type=float, default=None, help="divide think times by this (default: speedup, capped at 20)")
    ap.add_argument("--spikes", action="store_true", help="add random 5-15 minute surges (x3-x6), e.g. a news mention")
    ap.add_argument("--profile", help="JSON file with 24 hourly weights, replaces the built-in curve")
    ap.add_argument("--timeout", type=float, default=20)
    ap.add_argument("--report-every", type=float, default=60, help="real seconds between progress lines")
    ap.add_argument("--log", help="append one JSON line per request to this file")
    ap.add_argument("--json-summary", help="write the final numbers to this JSON file (used by container_matrix.py)")
    ap.add_argument("--max-error-rate", type=float, default=0.02, help="exit 1 above this error rate")
    ap.add_argument("--seed", type=int, help="reproduce a run (the seed is always printed)")
    ap.add_argument("--randomize", action="store_true",
                    help="make this day different from the last: random volume, weekend dip, shifted peaks, "
                         "jittered hours, drifting persona mix, slow burstiness and surges")
    ap.add_argument("--smoke", action="store_true", help="1 simulated hour in 1 minute at ~600 sessions/day-equivalent")
    cfg = ap.parse_args()

    cfg.base = cfg.base_url.rstrip("/")
    host =(urlparse(cfg.base).hostname or "").lower()
    if host not in LOCAL_HOSTS and not cfg.allow_remote:
        print(f"Refusing to load-test {cfg.base}: it is not local. Pass --allow-remote if you own it "
              "and have agreed the load.", file=sys.stderr)
        return 2
    if cfg.smoke:
        cfg.sim_hours, cfg.speedup, cfg.daily_sessions = 1, 60, max(cfg.daily_sessions, 20000)
    if cfg.think_scale is None:
        cfg.think_scale = min(max(cfg.speedup, 1), 20)
    if cfg.seed is None:
        cfg.seed = random.randrange(10**6)
    random.seed(cfg.seed)

    profile = DEFAULT_HOURLY
    if cfg.profile:
        with open(cfg.profile) as f:
            profile = [float(x) for x in json.load(f)]
        if len(profile) != 24:
            print("--profile needs exactly 24 numbers", file=sys.stderr)
            return 2
    now_ub = datetime.now(UB_TZ)
    sim_start = now_ub if cfg.start_hour is None else now_ub.replace(
        hour=int(cfg.start_hour), minute=int((cfg.start_hour % 1) * 60), second=0, microsecond=0)

    persona_weights_cfg = [w for _, w in PERSONAS]
    day_scale = 1.0
    if cfg.randomize:
        cfg.spikes = True
        day_scale = min(2.0, max(0.5, random.lognormvariate(0, 0.25)))      # busy day / slow day
        if sim_start.weekday() >= 5:
            day_scale *= random.uniform(0.55, 0.85)                          # weekend dip
        shift = random.choice([-1, 0, 0, 1])                                 # peaks come an hour early/late
        profile = [profile[(h - shift) % 24] * random.lognormvariate(0, 0.2) for h in range(24)]
        persona_weights_cfg = [w * random.uniform(0.7, 1.4) for w in persona_weights_cfg]
        mix = ", ".join(f"{n} {100 * w / sum(persona_weights_cfg):.0f}%" for (n, _), w in zip(PERSONAS, persona_weights_cfg))
        print(f"Randomised day (seed {cfg.seed}): volume x{day_scale:.2f}, peak shift {shift:+d} h, mix: {mix}", flush=True)
    else:
        print(f"Seed {cfg.seed}", flush=True)
    # sessions per simulated second = daily_sessions * weight / (sum of weights * 3600)
    total_w = sum(profile)
    real_duration = cfg.sim_hours * 3600 / cfg.speedup
    peak_rate = cfg.daily_sessions * max(profile) / (total_w * 3600) * cfg.speedup
    print(f"Target {cfg.base} | {cfg.daily_sessions} sessions/day | simulating {cfg.sim_hours:g} h from "
          f"{sim_start:%a %H:%M} UB in {real_duration / 60:.1f} real min (x{cfg.speedup:g}) | "
          f"peak ~{peak_rate:.2f} sessions/s | think-time /{cfg.think_scale:g}", flush=True)

    metrics = Metrics(cfg.log)
    shared = Shared()
    stop = threading.Event()
    t_start = time.monotonic()

    def sim_clock() -> datetime:
        return sim_start + timedelta(seconds=(time.monotonic() - t_start) * cfg.speedup)

    # Warm the id pool and probe the target before the clock starts mattering.
    probe = Visitor(cfg, metrics, shared, "anonymous", stop, sim_clock)
    st, _ = probe.get("GET /api/health", "/api/health", expect=(200,))
    if st != 200:
        print(f"Target did not answer /api/health with 200 (got {st}). Is the server up and the database reachable?",
              file=sys.stderr)
        return 2
    _, data = probe.get("GET /api/v1/categories", "/api/v1/categories")
    shared.learn_categories(data)
    _, data = probe.get("GET /api/v1/reports", "/api/v1/reports")
    shared.learn_reports(data)
    if not shared.reports:
        print("note: the report list is empty (database not seeded?): detail pages will not be exercised",
              file=sys.stderr)

    persona_names = [p for p, _ in PERSONAS]
    persona_weights = persona_weights_cfg

    def session_job(persona: str):
        try:
            Visitor(cfg, metrics, shared, persona, stop, sim_clock).run()
        except Exception as e:  # a bug in a journey must not kill the run
            print(f"session error ({persona}): {e!r}", file=sys.stderr)
        finally:
            with metrics.lock:
                metrics.sessions_done += 1

    pool = ThreadPoolExecutor(max_workers=cfg.max_sessions)
    tick, last_report, spike_until, spike_mult = 0.2, time.monotonic(), None, 1.0
    noise, next_noise = 1.0, sim_start  # slow multiplicative drift on top of Poisson: real traffic is burstier
    try:
        while not stop.is_set():
            elapsed = time.monotonic() - t_start
            if elapsed >= real_duration:
                break
            sim_now = sim_clock()
            if cfg.spikes:
                if spike_until and sim_now >= spike_until:
                    spike_until, spike_mult = None, 1.0
                elif not spike_until and random.random() < tick * cfg.speedup / 3600 * 0.15:  # ~1 per 7 sim-hours
                    spike_until = sim_now + timedelta(minutes=random.uniform(5, 15))
                    spike_mult = random.uniform(3, 6)
                    print(f"[{sim_now:%a %H:%M} UB] spike x{spike_mult:.1f} until {spike_until:%H:%M}", flush=True)
            if cfg.randomize and sim_now >= next_noise:
                noise = min(2.5, max(0.4, math.exp(0.85 * math.log(noise) + random.gauss(0, 0.15))))
                next_noise = sim_now + timedelta(minutes=5)
            rate = (cfg.daily_sessions * day_scale * hourly_weight(profile, sim_now)
                    / (total_w * 3600) * spike_mult * noise)
            for _ in range(poisson(rate * cfg.speedup * tick)):
                with metrics.lock:
                    if metrics.sessions_started - metrics.sessions_done >= cfg.max_sessions:
                        metrics.dropped += 1
                        continue
                    metrics.sessions_started += 1
                pool.submit(session_job, random.choices(persona_names, persona_weights)[0])
            if time.monotonic() - last_report >= cfg.report_every:
                print_summary(metrics, sim_now)
                last_report = time.monotonic()
            time.sleep(tick)
    except KeyboardInterrupt:
        print("\nInterrupted: letting running sessions finish...", flush=True)
    finally:
        stop.set()
        pool.shutdown(wait=True)
        err_rate = final_report(metrics, time.monotonic() - t_start, cfg.sim_hours)
        if cfg.json_summary:
            write_summary(cfg.json_summary, metrics, time.monotonic() - t_start, cfg, err_rate)
        if metrics.log:
            metrics.log.close()
    if err_rate > cfg.max_error_rate:
        print(f"FAIL: error rate {err_rate:.2%} is above --max-error-rate {cfg.max_error_rate:.2%}")
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
