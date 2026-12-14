// POST /api/client-error: browser errors become one short `[client]` log line each.
import { afterEach, describe, expect, it, vi } from "vitest";
import { POST as clientError, clientErrorLine } from "@/app/api/client-error/route";

const post = (body: string) => clientError(new Request("http://local.invalid/api/client-error", { method: "POST", body }));

describe("POST /api/client-error", () => {
  afterEach(() => vi.restoreAllMocks());

  it("logs a known report, cut to size, and answers 204", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post(
      JSON.stringify({ kind: "error", message: "TypeError: x is undefined", page: "/reports/r1", line: 12, stack: "s".repeat(5_000), extra: "dropped" }),
    );
    expect(res.status).toBe(204);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toBe("[client]");
    const line = JSON.parse(String(log.mock.calls[0][1]));
    expect(line).toMatchObject({ kind: "error", message: "TypeError: x is undefined", page: "/reports/r1", line: 12 });
    expect(line.stack).toHaveLength(2_000);
    expect(line).not.toHaveProperty("extra");
  });

  it("ignores what isn't a report", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await post("not json")).status).toBe(204);
    expect((await post(JSON.stringify({ kind: "shell", message: "rm -rf" }))).status).toBe(204);
    expect((await post(JSON.stringify({ kind: "error", message: "x", pad: "p".repeat(10_000) }))).status).toBe(204);
    expect(log).not.toHaveBeenCalled();
    expect(clientErrorLine({ kind: "error" })).toBeNull();
  });
});
