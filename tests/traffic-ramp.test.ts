// The ramp test (scripts/traffic/ramp.mjs) is pointed at the real site, so what matters is that it
// keeps to its budget, only reads, and stops when the site refuses.
import { spawn } from "node:child_process";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";

async function ramp(answer: RequestListener, ...args: string[]) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    answer(req, res);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const child = spawn(process.execPath, ["scripts/traffic/ramp.mjs", "--url", url, "--seconds", "1", ...args]);
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    const code = await new Promise<number | null>((done) => child.on("close", done));
    return { requests, output, code };
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
const fine: RequestListener = (_req, res) => void res.end("{}");

describe("the traffic ramp", () => {
  it("runs every stage, with GET only, and reports the highest good one", async () => {
    const { requests, output, code } = await ramp(fine, "--stages", "10,20");
    expect(requests).toHaveLength(1 + 10 + 20); // the health check first
    expect(requests.every((r) => r.startsWith("GET "))).toBe(true);
    expect(output).toContain("Good up to 20 requests a second");
    expect(code).toBe(0);
  });

  it("never sends more than its budget, whatever it is asked for", async () => {
    const { requests, output } = await ramp(fine, "--stages", "10,20,40", "--budget", "35");
    expect(requests).toHaveLength(1 + 10 + 20);
    expect(output).toContain("Stopped by the budget");

    const huge = await ramp(fine, "--stages", "1", "--budget", "1000000");
    expect(huge.output).toContain("budget 5000 requests");
  });

  it.each([
    ["a rate limit", 429, "slow down"],
    ["the day's requests being used up", 429, "error code: 1027"],
    ["too much CPU time", 503, "error code: 1102"],
    ["a Cloudflare challenge", 403, "Just a moment"],
  ])("stops at %s", async (_name, status, body) => {
    let served = 0;
    const { requests, output } = await ramp((_req, res) => {
      if (++served <= 5) return void res.end("{}");
      res.statusCode = status;
      res.end(body);
    }, "--stages", "20,40,80");
    expect(requests.length).toBeLessThan(20);
    expect(output).toContain("Cloudflare refused a request");
  });

  it("stops at the first stage that is too slow", async () => {
    const { requests, output, code } = await ramp((_req, res) => void setTimeout(() => res.end("{}"), 650), "--stages", "5,10,20");
    expect(requests).toHaveLength(1 + 5);
    expect(output).toContain("No stage was good.");
    expect(code).toBe(1);
  });

  it("sends nothing more to a site that isn't healthy", async () => {
    const { requests, code } = await ramp((_req, res) => {
      res.statusCode = 503;
      res.end("{}");
    });
    expect(requests).toEqual(["GET /api/health"]);
    expect(code).toBe(2);
  });
});
