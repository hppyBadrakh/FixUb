#!/usr/bin/env python3
"""
Runs the SAME randomised day of traffic against the FixUB app in containers with different CPU and
memory limits, and compares them. Standard library only; needs Docker with the compose plugin.

    python3 scripts/traffic/container_matrix.py                         # default grid, ~15 min per cell
    python3 scripts/traffic/container_matrix.py --cells 0.5:512m,1:512m,2:1g --speedup 144
    python3 scripts/traffic/container_matrix.py --seed 42 --daily-sessions 6000 -- --spikes

For every cell (cpus:memory) it
  1. resets the database to the seed data (so every cell starts identical; --no-reset skips this),
  2. starts the app container with those limits (docker-compose.loadtest.yml) and times the cold start,
  3. replays the day with simulate_traffic.py using the same --seed (same arrivals, same personas),
  4. samples `docker stats` every ~2 s: peak / mean CPU %, peak memory,
  5. records OOM kills, restarts and the exit code.
Then it prints one comparison table, names the smallest cell that met the targets, and writes
everything to loadtest-results/<timestamp>/ (summary JSON per cell, stats CSV, results.md).

A cell PASSES when: error rate <= --max-error-rate, no dropped sessions, p95 <= --slo-p95 ms, no OOM
kill and no restart.

Read the results with these caveats:
  * The load generator and the database run on the same machine as the app container. Their CPU use
    competes with it, so don't compare against a "2 CPU" cell on a 2-core host. Give the host at
    least cpus + 2 cores.
  * The container runs `next start` on plain Node. Production is Cloudflare Workers (per-request
    isolates, no shared process), so memory and CPU behaviour differ. These results size the code
    and its queries, not the Workers deployment.
  * The database container is not limited. Slow cells where CPU stays low point at the database or
    the WebSocket proxy, not the app.
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import subprocess
import sys
import threading
import time
import urllib.request
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
COMPOSE = ["docker", "compose", "-f", "docker-compose.yml", "-f", "docker-compose.loadtest.yml"]
SIM = ROOT / "scripts" / "traffic" / "simulate_traffic.py"
SERVICE = "app"


def sh(cmd, *, env=None, check=True, capture=False, timeout=None):
    e = {**os.environ, **(env or {})}
    r = subprocess.run(cmd, cwd=ROOT, env=e, text=True, capture_output=capture, timeout=timeout)
    if check and r.returncode != 0:
        out = (r.stdout or "") + (r.stderr or "") if capture else ""
        raise SystemExit(f"command failed ({r.returncode}): {' '.join(cmd)}\n{out}")
    return r


def to_mib(text: str) -> float:
    m = re.match(r"([\d.]+)\s*([KMGT]?i?B)", text.strip())
    if not m:
        return 0.0
    n, unit = float(m.group(1)), m.group(2).upper()
    return n * {"B": 1 / 1048576, "KIB": 1 / 1024, "KB": 1 / 1024, "MIB": 1, "MB": 1, "GIB": 1024, "GB": 1024}.get(unit, 0)


class StatsSampler(threading.Thread):
    """Polls `docker stats` for one container. CPU % is of one core: 100 = one full core."""

    def __init__(self, container: str, interval: float = 2.0):
        super().__init__(daemon=True)
        self.container, self.interval = container, interval
        self.samples: list[tuple[float, float, float]] = []  # (t, cpu %, mem MiB)
        self.stop = threading.Event()

    def run(self):
        t0 = time.monotonic()
        while not self.stop.is_set():
            r = subprocess.run(["docker", "stats", "--no-stream", "--format", "{{json .}}", self.container],
                               capture_output=True, text=True)
            try:
                d = json.loads(r.stdout.strip().splitlines()[-1])
                cpu = float(d["CPUPerc"].rstrip("%"))
                mem = to_mib(d["MemUsage"].split("/")[0])
                self.samples.append((time.monotonic() - t0, cpu, mem))
            except Exception:
                pass  # container not running (yet / any more)
            self.stop.wait(self.interval)


def wait_healthy(url: str, timeout: float) -> float | None:
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        try:
            with urllib.request.urlopen(url + "/api/health", timeout=5) as r:
                if r.status == 200:
                    return time.monotonic() - t0
        except Exception:
            pass
        time.sleep(1)
    return None


def inspect_container(cid: str) -> dict:
    r = subprocess.run(["docker", "inspect", cid, "--format",
                        "{{.State.OOMKilled}}|{{.RestartCount}}|{{.State.ExitCode}}|{{.State.Running}}"],
                       capture_output=True, text=True)
    try:
        oom, restarts, code, running = r.stdout.strip().split("|")
        return {"oom": oom == "true", "restarts": int(restarts), "exit_code": int(code), "running": running == "true"}
    except ValueError:
        return {"oom": False, "restarts": 0, "exit_code": -1, "running": False}


def container_id() -> str:
    return sh(COMPOSE + ["ps", "-q", SERVICE], capture=True).stdout.strip()


def parse_cells(spec: str) -> list[tuple[str, str]]:
    cells = []
    for part in spec.split(","):
        cpus, _, mem = part.strip().partition(":")
        if not re.fullmatch(r"\d+(\.\d+)?", cpus) or not re.fullmatch(r"\d+[kmg]", mem, re.I):
            raise SystemExit(f"bad cell {part!r}: use cpus:memory, e.g. 0.5:512m")
        cells.append((cpus, mem.lower()))
    return cells


def run_cell(cpus, mem, args, outdir: Path, extra: list[str]) -> dict:
    label = f"{cpus}cpu-{mem}"
    env = {"APP_CPUS": cpus, "APP_MEM": mem, "APP_PORT": str(args.port), "APP_NODE_OPTIONS": args.node_options}
    print(f"\n=== cell {label} ===", flush=True)
    if not args.no_reset:
        print("resetting the database to the seed data ...", flush=True)
        # Generous limits for the reset itself: only the replay below runs under the cell's limits.
        sh(COMPOSE + ["run", "--rm", "--no-deps", SERVICE, "node_modules/.bin/tsx", "scripts/db/reset.ts", "--yes"],
           env={**env, "APP_CPUS": "2", "APP_MEM": "1g"}, capture=True)
    t_up = time.monotonic()
    sh(COMPOSE + ["up", "-d", "--force-recreate", "--no-deps", SERVICE], env=env, capture=True)
    base = f"http://localhost:{args.port}"
    cid = container_id()
    cold = wait_healthy(base, args.start_timeout)
    cell = {"label": label, "cpus": cpus, "mem": mem, "cold_start_s": cold}
    if cold is None:
        logs = subprocess.run(["docker", "logs", "--tail", "30", cid], capture_output=True, text=True)
        print((logs.stdout + logs.stderr)[-2000:])
        cell.update(failed="did not become healthy", passed=False)
        sh(COMPOSE + ["rm", "-sf", SERVICE], env=env, check=False, capture=True)
        return cell
    cold = time.monotonic() - t_up
    cell["cold_start_s"] = cold
    print(f"healthy after {cold:.1f}s; replaying the day (seed {args.seed}) ...", flush=True)

    sampler = StatsSampler(cid)
    sampler.start()
    summary_path = outdir / f"{label}.json"
    cmd = [sys.executable, str(SIM), "--base-url", base, "--randomize", "--seed", str(args.seed),
           "--sim-hours", str(args.sim_hours), "--speedup", str(args.speedup), "--start-hour", str(args.start_hour),
           "--daily-sessions", str(args.daily_sessions), "--max-sessions", str(args.max_sessions),
           "--report-every", "120", "--max-error-rate", "1", "--json-summary", str(summary_path),
           "--log", str(outdir / f"{label}.requests.jsonl")] + extra
    subprocess.run(cmd, cwd=ROOT)
    sampler.stop.set()
    sampler.join(timeout=10)

    state = inspect_container(cid)
    cell.update(state)
    try:
        cell["sim"] = json.loads(summary_path.read_text())
    except Exception:
        cell.update(failed="simulator wrote no summary", passed=False)
        sh(COMPOSE + ["rm", "-sf", SERVICE], env=env, check=False, capture=True)
        return cell
    cpu = [s[1] for s in sampler.samples]
    mem = [s[2] for s in sampler.samples]
    cell["cpu_peak"], cell["cpu_mean"] = (max(cpu), sum(cpu) / len(cpu)) if cpu else (None, None)
    cell["mem_peak_mib"] = max(mem) if mem else None
    with open(outdir / f"{label}.stats.csv", "w", newline="") as f:
        w = csv.writer(f)
        w.writerow(["seconds", "cpu_percent_of_one_core", "mem_mib"])
        w.writerows(sampler.samples)
    s = cell["sim"]
    cell["passed"] = (s["error_rate"] <= args.max_error_rate and s["dropped"] == 0 and s["p95"] <= args.slo_p95
                      and not state["oom"] and state["restarts"] == 0 and state["running"])
    if not state["running"] or state["oom"]:
        logs = subprocess.run(["docker", "logs", "--tail", "15", cid], capture_output=True, text=True)
        cell["last_logs"] = (logs.stdout + logs.stderr)[-1500:]
    sh(COMPOSE + ["rm", "-sf", SERVICE], env=env, check=False, capture=True)
    return cell


def fmt(v, spec="{:.0f}", none="-"):
    return none if v is None else spec.format(v)


def table(cells: list[dict], args) -> str:
    head = ("| cell (cpus:mem) | pass | req/s | p50 ms | p95 ms | p99 ms | err % | dropped | 429 | "
            "CPU peak % | CPU mean % | mem peak MiB | OOM | restarts | cold start s |")
    lines = [head, "|" + "---|" * 15]
    for c in cells:
        s = c.get("sim")
        if not s:
            lines.append(f"| {c['label']} | NO | {c.get('failed', '')} |" + " |" * 12)
            continue
        lines.append("| " + " | ".join([
            f"{c['cpus']}:{c['mem']}", "yes" if c["passed"] else "NO", fmt(s["req_per_s"], "{:.1f}"),
            fmt(s["p50"]), fmt(s["p95"]), fmt(s["p99"]), fmt(100 * s["error_rate"], "{:.2f}"), str(s["dropped"]),
            str(s["rate_limited"]), fmt(c["cpu_peak"]), fmt(c["cpu_mean"]), fmt(c["mem_peak_mib"]),
            "YES" if c["oom"] else "no", str(c["restarts"]), fmt(c["cold_start_s"], "{:.1f}")]) + " |")
    return "\n".join(lines)


def insights(cells: list[dict], args) -> list[str]:
    out = []
    ok = [c for c in cells if c.get("passed")]
    if ok:
        best = min(ok, key=lambda c: (float(c["cpus"]), _mib(c["mem"])))
        out.append(f"Smallest passing cell: {best['cpus']} CPU / {best['mem']} "
                   f"(p95 {best['sim']['p95']:.0f} ms, CPU peak {best['cpu_peak']:.0f}%, memory peak "
                   f"{best['mem_peak_mib']:.0f} MiB). Treat it as a floor: add headroom for a bigger real peak.")
    else:
        out.append("No cell passed. Raise the limits, lower --daily-sessions, or relax --slo-p95.")
    for c in cells:
        s = c.get("sim")
        if not s:
            continue
        limit = float(c["cpus"]) * 100
        if c["oom"]:
            out.append(f"{c['label']}: killed for running out of memory (peak seen {c['mem_peak_mib']:.0f} MiB of {c['mem']}).")
        elif c["cpu_peak"] is not None and c["cpu_peak"] >= 0.9 * limit and s["p95"] > args.slo_p95:
            out.append(f"{c['label']}: CPU-bound (peak {c['cpu_peak']:.0f}% of {limit:.0f}%), latency rises with load: more CPU helps.")
        elif s["p95"] > args.slo_p95 and c["cpu_peak"] is not None and c["cpu_peak"] < 0.6 * limit:
            out.append(f"{c['label']}: slow while CPU stays under 60% of the limit: look at the database / ws-proxy "
                       "(unlimited here but shared) or the load generator, not the app's CPU.")
        if c["mem_peak_mib"] and c["mem_peak_mib"] > 0.85 * _mib(c["mem"]) and not c["oom"]:
            out.append(f"{c['label']}: memory peaked above 85% of the limit: close to an OOM kill.")
    return out


def _mib(mem: str) -> float:
    n, u = float(mem[:-1]), mem[-1].lower()
    return n * {"k": 1 / 1024, "m": 1, "g": 1024}[u]


def main() -> int:
    argv = sys.argv[1:]
    extra = []
    if "--" in argv:
        i = argv.index("--")
        argv, extra = argv[:i], argv[i + 1:]
    ap = argparse.ArgumentParser(description="Replay one randomised day across container limits.",
                                 formatter_class=argparse.ArgumentDefaultsHelpFormatter,
                                 epilog="Arguments after -- are passed to simulate_traffic.py (e.g. -- --spikes).")
    ap.add_argument("--cells", default="0.25:512m,0.5:512m,1:512m,2:512m,1:256m",
                    help="comma-separated cpus:memory limits, one run each")
    ap.add_argument("--seed", type=int, default=42, help="same seed = same day in every cell")
    ap.add_argument("--sim-hours", type=float, default=24)
    ap.add_argument("--speedup", type=float, default=96, help="simulated seconds per real second (24 h / 96 = 15 min)")
    ap.add_argument("--start-hour", type=float, default=0, help="simulated start, hour of day UB time")
    ap.add_argument("--daily-sessions", type=int, default=3000)
    ap.add_argument("--max-sessions", type=int, default=64)
    ap.add_argument("--slo-p95", type=float, default=800, help="pass threshold for overall p95 latency, ms")
    ap.add_argument("--max-error-rate", type=float, default=0.01)
    ap.add_argument("--port", type=int, default=3000, help="host port for the app container")
    ap.add_argument("--node-options", default="", help="NODE_OPTIONS for the app, e.g. --max-old-space-size=384")
    ap.add_argument("--start-timeout", type=float, default=120)
    ap.add_argument("--no-reset", action="store_true", help="don't reset the database between cells")
    ap.add_argument("--no-build", action="store_true", help="reuse the existing fixub-app:loadtest image")
    ap.add_argument("--down", action="store_true", help="stop everything when finished (the database volume is kept)")
    ap.add_argument("--out", default="loadtest-results")
    args = ap.parse_args(argv)

    cells = parse_cells(args.cells)
    if shutil_which("docker") is None:
        raise SystemExit("docker not found")
    r = subprocess.run(["docker", "info"], capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit("Docker daemon is not reachable. Start Docker Desktop / the docker service first.")
    cores = os.cpu_count() or 1
    if cores < max(float(c) for c, _ in cells) + 2:
        print(f"warning: this machine has {cores} cores; the largest cell asks for "
              f"{max(float(c) for c, _ in cells):g} and the load generator + database need about 2 more, "
              "so the biggest cells will be CPU-starved by the test itself.", file=sys.stderr)

    outdir = ROOT / args.out / datetime.now().strftime("%Y%m%d-%H%M%S")
    outdir.mkdir(parents=True)
    print(f"Results go to {outdir}")
    real_min = args.sim_hours * 60 / args.speedup
    print(f"{len(cells)} cells x ~{real_min:.0f} min (+ reset and start) = about {len(cells) * (real_min + 1):.0f} min")

    if not args.no_build:
        print("building the app image ...", flush=True)
        sh(COMPOSE + ["build", SERVICE])
    sh(COMPOSE + ["up", "-d", "--wait", "db", "ws-proxy"])

    results = []
    try:
        for cpus, mem in cells:
            results.append(run_cell(cpus, mem, args, outdir, extra))
    except KeyboardInterrupt:
        print("\ninterrupted: reporting the cells finished so far")
    finally:
        sh(COMPOSE + ["rm", "-sf", SERVICE], check=False, capture=True)
        if args.down:
            sh(COMPOSE + ["down"], check=False, capture=True)

    md = [f"# Container matrix: seed {args.seed}, {args.sim_hours:g} simulated hours at x{args.speedup:g}, "
          f"{args.daily_sessions} sessions/day", "",
          f"Pass = error rate <= {100 * args.max_error_rate:g}%, no dropped sessions, p95 <= {args.slo_p95:g} ms, "
          "no OOM kill, no restart.", "", table(results, args), "", "## Insights", ""]
    md += [f"- {line}" for line in insights(results, args)]
    for c in results:
        if c.get("last_logs"):
            md += ["", f"### Last container log, {c['label']}", "```", c["last_logs"], "```"]
    text = "\n".join(md)
    (outdir / "results.md").write_text(text + "\n")
    print("\n" + text)
    print(f"\nSaved to {outdir}")
    return 0 if any(c.get("passed") for c in results) else 1


def shutil_which(name):
    import shutil
    return shutil.which(name)


if __name__ == "__main__":
    sys.exit(main())
