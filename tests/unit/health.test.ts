import { describe, expect, it } from "vitest";
import { checkReadiness, livenessResponse, readinessResponse } from "@/server/health";

const SECRET_URL = "mysql://app:s3cret-pass@db.internal:3306/assessment";

describe("health checks", () => {
  it("liveness answers 200 without touching any dependency, and is never cached", async () => {
    const res = livenessResponse();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("readiness is ready when the database probe succeeds", async () => {
    const result = await checkReadiness(async () => 1);
    expect(result).toEqual({ ready: true });
    const res = readinessResponse(result);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ready" });
  });

  it("a failing probe gives 503 with no error message, connection string or stack", async () => {
    const logged: string[] = [];
    const result = await checkReadiness(
      async () => {
        throw new Error(`connect ECONNREFUSED ${SECRET_URL}`);
      },
      { log: (l) => logged.push(l) },
    );
    expect(result).toEqual({ ready: false, reason: "database_unavailable" });
    const res = readinessResponse(result);
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ status: "not_ready", checks: { database: "unavailable" } });
    for (const text of [body, ...logged]) {
      expect(text).not.toContain("s3cret");
      expect(text).not.toContain("db.internal");
      expect(text).not.toContain("ECONNREFUSED");
      expect(text).not.toMatch(/\bat\s.+:\d+/); // no stack frames
    }
    expect(JSON.parse(logged[0])).toEqual({ evt: "health.not_ready", reason: "database_unavailable", errorName: "Error" });
  });

  it("a hanging probe times out as not ready", async () => {
    const result = await checkReadiness(() => new Promise(() => {}), { timeoutMs: 20, log: () => {} });
    expect(result).toEqual({ ready: false, reason: "database_timeout" });
    expect(await readinessResponse(result).json()).toEqual({ status: "not_ready", checks: { database: "timeout" } });
  });

  it("a client that can't even be created (bad configuration) is not ready, not a crash", async () => {
    const result = await checkReadiness(() => Promise.reject(new TypeError("bad config")), { log: () => {} });
    expect(result.ready).toBe(false);
  });
});
