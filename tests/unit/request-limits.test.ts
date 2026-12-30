import { testDatabaseUrl } from "../support/test-database-env";
import { describe, expect, it, vi } from "vitest";
import type { RateLimitStore } from "@/server/security/rate-limit";

// files/http.ts loads the database client, which validates the configuration: a MySQL URL nothing connects to.
vi.stubEnv("DATABASE_URL", testDatabaseUrl());
const { MemoryRateLimitStore } = await import("@/server/security/rate-limit");
const { enforceRequestLimit, RateLimitedError, REQUEST_LIMITS, requestRetryAfter, resetRequestLimits } = await import("@/server/security/request-limits");
const { errorResponse } = await import("@/server/files/http");

/* P1 item 14: per-user limits on heavy endpoints; 429 + Retry-After, which the exam client retries. */

const T = 1_000_000;

describe("requestRetryAfter", () => {
  it("allows up to the allowance in the window, then locks briefly", async () => {
    resetRequestLimits();
    const { freeAttempts, baseLockMs } = REQUEST_LIMITS.submit;
    for (let i = 0; i < freeAttempts; i++) expect(await requestRetryAfter("submit", "u1", T)).toBe(0);
    expect(await requestRetryAfter("submit", "u1", T)).toBe(baseLockMs);
  });

  it("a request made while locked is refused but not counted: waiting out the lock is enough", async () => {
    resetRequestLimits();
    const { freeAttempts, baseLockMs, windowMs } = REQUEST_LIMITS.report;
    for (let i = 0; i <= freeAttempts; i++) await requestRetryAfter("report", "u1", T);
    for (let i = 0; i < 5; i++) expect(await requestRetryAfter("report", "u1", T + 1000)).toBe(baseLockMs - 1000);
    // After the window and the lock, the counter starts again.
    expect(await requestRetryAfter("report", "u1", T + windowMs + baseLockMs + 1)).toBe(0);
  });

  it("is per user and per kind", async () => {
    resetRequestLimits();
    for (let i = 0; i <= REQUEST_LIMITS.submit.freeAttempts; i++) await requestRetryAfter("submit", "u1", T);
    expect(await requestRetryAfter("submit", "u1", T)).toBeGreaterThan(0);
    expect(await requestRetryAfter("submit", "u2", T)).toBe(0);
    expect(await requestRetryAfter("autosave", "u1", T)).toBe(0);
  });

  it("never blocks when the limiter itself fails", async () => {
    const broken: RateLimitStore = {
      fail: async () => {
        throw new Error("store down");
      },
      retryAfter: async () => {
        throw new Error("store down");
      },
      reset: async () => {},
      clear: async () => {},
    };
    resetRequestLimits(broken);
    expect(await requestRetryAfter("autosave", "u1", T)).toBe(0);
    resetRequestLimits();
  });

  it("allowances stay far above what a person does (autosave: 2/s sustained for 5 minutes)", () => {
    expect(REQUEST_LIMITS.autosave.freeAttempts / (REQUEST_LIMITS.autosave.windowMs / 1000)).toBe(2);
    expect(REQUEST_LIMITS.autosave.maxLockMs).toBeLessThanOrEqual(60_000);
    expect(REQUEST_LIMITS.upload.freeAttempts).toBeGreaterThanOrEqual(120);
  });
});

describe("enforceRequestLimit and the HTTP answer", () => {
  it("throws RateLimitedError, answered as 429 with Retry-After in whole seconds", async () => {
    resetRequestLimits(new MemoryRateLimitStore());
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < REQUEST_LIMITS.submit.freeAttempts; i++) await enforceRequestLimit("submit", "u9", T);
    const err = await enforceRequestLimit("submit", "u9", T).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RateLimitedError);
    expect((err as InstanceType<typeof RateLimitedError>).retryAfterSeconds).toBe(10);
    const res = errorResponse(err);
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBe("10");
    expect(await res.json()).toEqual({ ok: false, error: "Too many requests. Please wait a moment and try again." });
    // Logged without the user id.
    expect(warn.mock.calls.map((c) => String(c[0])).join("\n")).not.toContain("u9");
    warn.mockRestore();
    resetRequestLimits();
  });
});
