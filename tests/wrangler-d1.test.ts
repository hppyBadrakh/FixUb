import { afterEach, describe, expect, test, vi } from "vitest";
import { executeD1, failureSummary, parseD1Rows, type Spawn } from "../scripts/db/wrangler-d1";

afterEach(() => vi.unstubAllEnvs());

function fake(result: { status: number | null; stdout?: string; stderr?: string }) {
  const calls: { args: string[]; env: NodeJS.ProcessEnv }[] = [];
  const spawn: Spawn = (_cmd, args, options) => {
    calls.push({ args, env: options.env });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  };
  return { spawn, calls };
}

describe("executeD1 spawns wrangler with the target's environment", () => {
  test.each(["production", "local"] as const)("%s never sees CLOUDFLARE_ENV, even when the parent has it", (target) => {
    vi.stubEnv("CLOUDFLARE_ENV", "dev");
    const { spawn, calls } = fake({ status: 0, stdout: "[]" });
    executeD1(target, ["--command", "SELECT 1"], spawn);
    expect(calls).toHaveLength(1);
    expect("CLOUDFLARE_ENV" in calls[0].env).toBe(false);
    expect(calls[0].args).toContain(target === "local" ? "--local" : "--remote");
    expect(calls[0].args).not.toContain("--env");
  });

  test("dev passes the environment explicitly", () => {
    vi.stubEnv("CLOUDFLARE_ENV", "");
    const { spawn, calls } = fake({ status: 0 });
    executeD1("dev", ["--command", "SELECT 1"], spawn);
    expect(calls[0].env.CLOUDFLARE_ENV).toBe("dev");
    expect(calls[0].args).toEqual(expect.arrayContaining(["--env", "dev", "--remote"]));
  });
});

describe("a failed run", () => {
  test("shows the exit code and a short summary, never wrangler's output", () => {
    const secret = "session-token-abc123";
    const { spawn } = fake({
      status: 1,
      stdout: `{"results":[{"token":"${secret}","email":"someone@example.com"}]}`,
      stderr: `X [ERROR] near "INSERT INTO sessions VALUES ('${secret}')": syntax error\nmore lines with ${secret}`,
    });
    let message = "";
    try {
      executeD1("local", ["--file", "x.sql"], spawn);
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("exit code 1");
    expect(message).not.toContain(secret);
    expect(message).not.toContain("someone@example.com");
    expect(message).not.toContain("INSERT");
    expect(message).not.toContain("more lines");
  });

  test("the summary is cut short and copes with no stderr", () => {
    expect(failureSummary(1, "x".repeat(500)).length).toBeLessThan(160);
    expect(failureSummary(null, "")).toBe("wrangler failed (exit code none)");
  });
});

describe("redaction allowlist", () => {
  test("an unquoted token, an email and a long hex string never appear; error codes do", () => {
    const msg = failureSummary(1, "Invalid token abc9XYZ for bob@example.com id 0123456789abcdef0123 D1_ERROR: SQLITE_CONSTRAINT [code: 7500]");
    for (const leak of ["abc9XYZ", "bob@example.com", "example.com", "0123456789abcdef0123"]) expect(msg).not.toContain(leak);
    expect(msg).toContain("D1_ERROR");
    expect(msg).toContain("SQLITE_CONSTRAINT");
    expect(msg).toContain("[code: 7500]");
  });

  test("a long unbroken token is masked even without hex", () => {
    expect(failureSummary(1, "failed with Zq8Lm2Xv9Rt4Yw6Nb3Kd7Hs5")).not.toContain("Zq8Lm2");
  });
});

describe("parseD1Rows", () => {
  test("reads the rows", () => {
    expect(parseD1Rows<{ n: number }>('noise\n[{"results":[{"n":3}]}]')).toEqual([{ n: 3 }]);
  });

  test("bad output gives an error that quotes none of it", () => {
    let message = "";
    try {
      parseD1Rows("[ secret-token-xyz not json");
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain("not the expected JSON");
    expect(message).not.toContain("secret-token-xyz");
  });
});
