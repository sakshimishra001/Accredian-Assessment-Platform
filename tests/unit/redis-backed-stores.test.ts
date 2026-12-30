/**
 * Task 3.1c: Redis-backed presence, rate limiting and cache. NO UPSTASH ACCOUNT OR NETWORK: every
 * Redis case runs the REAL @upstash/redis client against the fake Upstash REST API
 * (tests/support/fake-upstash-rest.ts) on a clock shared with the fake server. Shared contracts run
 * the memory and Redis implementations through the same checks.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { createHash } from "node:crypto";
import type { MonitoringEvent } from "@/lib/proctoring/monitoring-events";
import { cached, createMemoryCache, createRedisCache, type AsyncCache } from "@/server/cache";
import { createMonitoringBus } from "@/server/realtime/bus";
import { createPresenceStore, type PresenceStore } from "@/server/realtime/presence";
import { createRedisPresenceStore, parseActiveRecord, parseSeenRecord } from "@/server/realtime/redis-presence";
import { inProcessTransport } from "@/server/realtime/transport";
import { createCircuit } from "@/server/redis/resilience";
import type { RedisClient } from "@/server/redis/types";
import { loginRetryAfter, recordLoginFailure, recordLoginSuccess, resetLoginThrottle } from "@/server/security/login-throttle";
import { MemoryRateLimitStore, type RateLimitStore, type ThrottlePolicy } from "@/server/security/rate-limit";
import { createFallbackRateLimitStore, RedisRateLimitStore } from "@/server/security/redis-rate-limit";
import { decodeExamSections, EXAM_CONTENT_TTL_MS, examContentKey, examSectionsFor } from "@/server/services/exam-content-cache";
import type { ExamSection } from "@/server/services/attempts";
import { FAKE_UPSTASH_TOKEN, FAKE_UPSTASH_URL, upstashOverFakeRest } from "../support/fake-upstash-rest";
import { createUpstashRedis } from "@/server/redis/upstash";

const SEC = 1000;
const MIN = 60 * SEC;
let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  warn.mockRestore();
  vi.unstubAllGlobals();
});
const logged = () => warn.mock.calls.map((c) => String(c[0]));

// =============================================================================================
// Rate limiting
// =============================================================================================
type LimitHarness = { store: RateLimitStore; now: () => number; advance: (ms: number) => void };
function memoryLimits(): LimitHarness {
  let t = 1_000_000;
  return { store: new MemoryRateLimitStore(), now: () => t, advance: (ms) => (t += ms) };
}
function redisLimits(): LimitHarness & { rest: ReturnType<typeof upstashOverFakeRest>["rest"] } {
  const u = upstashOverFakeRest();
  return { store: new RedisRateLimitStore(u.client), now: u.now, advance: u.advance, rest: u.rest };
}

const policy: ThrottlePolicy = { freeAttempts: 3, windowMs: 10 * MIN, baseLockMs: 30 * SEC, maxLockMs: 4 * MIN };

function rateLimitContract(name: string, make: () => LimitHarness) {
  describe(`RateLimitStore contract: ${name}`, () => {
    let h: LimitHarness;
    beforeEach(() => {
      h = make();
    });
    const fail = (key = "k") => h.store.fail(key, policy, h.now());
    const wait = (key = "k") => h.store.retryAfter(key, h.now());

    it("free attempts, then exponential locks up to the cap", async () => {
      for (let i = 1; i <= 3; i++) expect(await fail()).toEqual({ failures: i, lockedUntil: 0 });
      expect(await wait()).toBe(0);
      expect((await fail()).failures).toBe(4);
      expect(await wait()).toBe(30 * SEC);
      await fail();
      expect(await wait()).toBe(60 * SEC);
      await fail();
      expect(await wait()).toBe(120 * SEC);
      for (let i = 0; i < 5; i++) await fail();
      expect(await wait()).toBe(4 * MIN);
    });

    it("a lock ends exactly when due; failures within the window keep counting", async () => {
      for (let i = 0; i < 4; i++) await fail();
      h.advance(30 * SEC - 1);
      expect(await wait()).toBe(1);
      h.advance(1);
      expect(await wait()).toBe(0);
      expect((await fail()).failures).toBe(5); // same window
      expect(await wait()).toBe(60 * SEC);
    });

    it("after the window (and no lock) counting starts again", async () => {
      await fail();
      await fail();
      h.advance(10 * MIN + 1);
      expect(await fail()).toEqual({ failures: 1, lockedUntil: 0 });
    });

    it("a lock outlasting the window keeps the count until it ends", async () => {
      const long: ThrottlePolicy = { freeAttempts: 1, windowMs: 1 * MIN, baseLockMs: 5 * MIN, maxLockMs: 5 * MIN };
      await h.store.fail("x", long, h.now());
      await h.store.fail("x", long, h.now()); // locked 5 min
      h.advance(2 * MIN); // window over, still locked
      expect((await h.store.fail("x", long, h.now())).failures).toBe(3);
      h.advance(5 * MIN); // lock over, window over
      expect((await h.store.fail("x", long, h.now())).failures).toBe(1);
    });

    it("reset forgets one key; clear forgets all; keys are independent", async () => {
      for (let i = 0; i < 4; i++) await fail("a");
      for (let i = 0; i < 4; i++) await fail("b");
      expect(await wait("c")).toBe(0);
      await h.store.reset("a");
      expect(await wait("a")).toBe(0);
      expect(await wait("b")).toBeGreaterThan(0);
      expect((await fail("a")).failures).toBe(1);
      await h.store.clear();
      expect(await wait("b")).toBe(0);
      expect((await fail("b")).failures).toBe(1);
    });

    it("concurrent failures all count (none bypass the limit)", async () => {
      const results = await Promise.all(Array.from({ length: 8 }, () => fail()));
      expect(results.map((r) => r.failures).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      // 8 failures: 5 over the free 3 → lock 30 s · 2^4 = 8 min, capped at 4 min.
      expect(await wait()).toBe(4 * MIN);
    });
  });
}
rateLimitContract("memory", memoryLimits);
rateLimitContract("Redis (real SDK, fake REST)", redisLimits);

describe("rate limiting: Redis gives exactly the memory store's answers", () => {
  it("over a long pseudo-random sequence of failures, checks, resets and time", async () => {
    const m = memoryLimits();
    const r = redisLimits();
    r.advance(m.now() - r.now()); // same clock reading
    let seed = 42;
    const rand = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
    const pol: ThrottlePolicy = { freeAttempts: 2, windowMs: 90 * SEC, baseLockMs: 10 * SEC, maxLockMs: 2 * MIN };
    for (let step = 0; step < 300; step++) {
      const key = ["a", "b", "c"][Math.floor(rand() * 3)];
      const op = rand();
      if (op < 0.5) expect(await r.store.fail(key, pol, r.now()), `step ${step} fail`).toEqual(await m.store.fail(key, pol, m.now()));
      else if (op < 0.8) expect(await r.store.retryAfter(key, r.now()), `step ${step} wait`).toBe(await m.store.retryAfter(key, m.now()));
      else if (op < 0.85) {
        await m.store.reset(key);
        await r.store.reset(key);
      } else {
        const ms = Math.floor(rand() * 40 * SEC);
        m.advance(ms);
        r.advance(ms);
      }
    }
  });
});

describe("Redis rate limit specifics", () => {
  it("a lock never shrinks when a smaller lock arrives late (concurrent requests out of order)", async () => {
    const r = redisLimits();
    for (let i = 0; i < 5; i++) await r.store.fail("k", policy, r.now()); // 5th failure: 60 s lock
    expect(await r.store.retryAfter("k", r.now())).toBe(60 * SEC);
    // A request that counted failure #4 applies its 30 s lock only now:
    await r.rest.store.set("rl:v1:g0:k:n", "3");
    expect(await r.store.fail("k", policy, r.now())).toMatchObject({ failures: 4 });
    expect(await r.store.retryAfter("k", r.now())).toBe(60 * SEC);
  });
});

describe("sign-in throttle on Redis", () => {
  afterEach(() => resetLoginThrottle());

  it("keys never contain the email address or IP (hashed); behaviour unchanged", async () => {
    const r = redisLimits();
    resetLoginThrottle(r.store);
    for (let i = 0; i < 6; i++) await recordLoginFailure("staff", "Alice@Example.com", "203.0.113.9", r.now());
    expect(await loginRetryAfter("staff", "alice@example.com ", "203.0.113.9", r.now())).toBe(30 * SEC);
    expect(await loginRetryAfter("staff", "alice@example.com", "198.51.100.1", r.now())).toBe(0);
    await recordLoginSuccess("staff", "alice@example.com", "203.0.113.9");
    expect(await loginRetryAfter("staff", "alice@example.com", "203.0.113.9", r.now())).toBe(0);
    const wire = JSON.stringify(r.rest.requests.map((q) => q.body));
    expect(wire).not.toMatch(/alice|example\.com|203\.0\.113\.9|198\.51\.100\.1/i);
    const digest = createHash("sha256").update("alice@example.com").digest("hex").slice(0, 32);
    expect(wire).toContain(`staff:${digest}`);
  });
});

describe("WP5: two web instances share one sign-in throttle through Upstash", () => {
  it("failures recorded on instance A lock the account on instance B; success on B clears it for A", async () => {
    const u = upstashOverFakeRest();
    // Two separate clients and stores on the same Upstash database, as two Cloud Run instances have.
    const instanceA = new RedisRateLimitStore(u.client);
    const instanceB = new RedisRateLimitStore(createUpstashRedis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, timeoutMs: 500 }));

    resetLoginThrottle(instanceA);
    for (let i = 0; i < 6; i++) await recordLoginFailure("exam", "carol@example.com", "198.51.100.4", u.now());
    expect(await loginRetryAfter("exam", "carol@example.com", "198.51.100.4", u.now())).toBe(30 * SEC);

    resetLoginThrottle(instanceB);
    expect(await loginRetryAfter("exam", "carol@example.com", "198.51.100.4", u.now())).toBe(30 * SEC); // shared, not per instance
    // A different account on B is unaffected.
    expect(await loginRetryAfter("exam", "dave@example.com", "198.51.100.4", u.now())).toBe(0);

    u.advance(30 * SEC);
    await recordLoginSuccess("exam", "carol@example.com", "198.51.100.4");
    resetLoginThrottle(instanceA);
    expect(await loginRetryAfter("exam", "carol@example.com", "198.51.100.4", u.now())).toBe(0);
    resetLoginThrottle();
  });

  it("the same lock is not shared with memory stores (why production must not run several instances on REDIS_DRIVER=memory)", async () => {
    const instanceA = new MemoryRateLimitStore();
    const instanceB = new MemoryRateLimitStore();
    const now = 1_000_000;
    resetLoginThrottle(instanceA);
    for (let i = 0; i < 6; i++) await recordLoginFailure("exam", "erin@example.com", "198.51.100.5", now);
    expect(await loginRetryAfter("exam", "erin@example.com", "198.51.100.5", now)).toBe(30 * SEC);
    resetLoginThrottle(instanceB);
    expect(await loginRetryAfter("exam", "erin@example.com", "198.51.100.5", now)).toBe(0);
    resetLoginThrottle();
  });
});

describe("rate limiting falls back to per-instance memory when Redis fails", () => {
  function fallbackHarness() {
    const r = redisLimits();
    const memory = new MemoryRateLimitStore();
    const circuit = createCircuit({ clock: r.now });
    const store = createFallbackRateLimitStore({ primary: r.store, fallback: memory, circuit });
    return { ...r, memory, circuit, store };
  }

  it("errors: the failure is counted in memory, sign-in keeps working, the outage is logged without personal data", async () => {
    const h = fallbackHarness();
    h.rest.fail.always = "http500";
    resetLoginThrottle(h.store);
    for (let i = 0; i < 6; i++) await recordLoginFailure("exam", "bob@example.com", "203.0.113.7", h.now());
    expect(await loginRetryAfter("exam", "bob@example.com", "203.0.113.7", h.now())).toBe(30 * SEC); // limited per instance
    expect(h.memory.size).toBeGreaterThan(0);
    expect(logged().some((l) => l.includes('"evt":"redis.fallback"') && l.includes('"store":"rate-limit"'))).toBe(true);
    expect(logged().join("\n")).not.toMatch(/bob|example\.com|203\.0\.113\.7|AbCdEfSecretToken123/);
    resetLoginThrottle();
  });

  it("the circuit opens: during 30 s Redis isn't tried at all; afterwards it is tried again", async () => {
    const h = fallbackHarness();
    h.rest.fail.next = "http500";
    await h.store.fail("k", policy, h.now()); // fails → opens the circuit
    const tried = h.rest.requests.length;
    await h.store.fail("k", policy, h.now());
    await h.store.retryAfter("k", h.now());
    expect(h.rest.requests.length).toBe(tried); // straight to memory
    h.advance(30 * SEC);
    await h.store.retryAfter("k", h.now());
    expect(h.rest.requests.length).toBeGreaterThan(tried);
  });

  it("a Redis that never answers is abandoned at the request timeout (sign-in isn't held)", async () => {
    const u = upstashOverFakeRest({ timeoutMs: 50 });
    const memory = new MemoryRateLimitStore();
    const store = createFallbackRateLimitStore({ primary: new RedisRateLimitStore(u.client), fallback: memory, circuit: createCircuit({ clock: u.now }) });
    u.rest.fail.always = "hang";
    const started = Date.now();
    expect(await store.fail("k", policy, u.now())).toEqual({ failures: 1, lockedUntil: 0 });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

// =============================================================================================
// Presence
// =============================================================================================
type PresenceHarness = { store: PresenceStore; events: MonitoringEvent[]; advance: (ms: number) => void; sweep: () => void };
function memoryPresence(): PresenceHarness {
  let t = 1_000_000;
  const bus = createMonitoringBus();
  const events: MonitoringEvent[] = [];
  bus.subscribe("exam-A", (e) => events.push(e));
  bus.subscribe("exam-B", (e) => events.push(e));
  const store = createPresenceStore({ transport: inProcessTransport(bus), clock: () => t });
  return { store, events, advance: (ms) => (t += ms), sweep: () => store.sweep() };
}
function redisPresence(timeoutMs = 500) {
  const u = upstashOverFakeRest({ timeoutMs });
  const bus = createMonitoringBus();
  const events: MonitoringEvent[] = [];
  bus.subscribe("exam-A", (e) => events.push(e));
  bus.subscribe("exam-B", (e) => events.push(e));
  const store = createRedisPresenceStore({ redis: u.client, transport: inProcessTransport(bus), clock: u.now });
  return { store, events, advance: u.advance, sweep: () => {}, rest: u.rest, u };
}
const CONN = "conn-0001-aaaa";
const CONN2 = "conn-0002-bbbb";
const beat = (s: PresenceStore, attemptId = "att-1", assessmentId = "exam-A", learnerId = "lina", connectionId = CONN, status?: { camera: "on" | "off" | null; face: null; screen: null }) =>
  s.heartbeat({ attemptId, assessmentId, learnerId, connectionId }, status);
const types = (h: PresenceHarness) => h.events.map((e) => e.type);

function presenceContract(name: string, make: () => PresenceHarness) {
  describe(`PresenceStore contract: ${name}`, () => {
    let h: PresenceHarness;
    beforeEach(() => {
      h = make();
    });

    it("a heartbeat creates presence; online within 60 s, offline after (computed when read)", async () => {
      expect(await h.store.get("att-1")).toBeNull();
      expect(await beat(h.store)).toBe(true);
      expect(await h.store.get("att-1")).toMatchObject({ online: true, status: { camera: null, face: null, screen: null } });
      h.advance(60 * SEC);
      expect((await h.store.get("att-1"))!.online).toBe(true); // exactly at the threshold
      h.advance(1);
      expect((await h.store.get("att-1"))!.online).toBe(false);
    });

    it("duplicate heartbeats publish LEARNER_ONLINE once; after going offline it comes back online", async () => {
      await beat(h.store);
      h.advance(20 * SEC);
      await beat(h.store);
      await beat(h.store);
      expect(types(h)).toEqual(["LEARNER_ONLINE"]);
      h.advance(61 * SEC);
      await beat(h.store);
      expect(types(h).filter((t) => t === "LEARNER_ONLINE")).toHaveLength(2);
    });

    it("concurrent heartbeats (two tabs / instances) publish LEARNER_ONLINE once", async () => {
      await Promise.all([beat(h.store, "att-1", "exam-A", "lina", CONN), beat(h.store, "att-1", "exam-A", "lina", CONN2), beat(h.store)]);
      expect(types(h)).toEqual(["LEARNER_ONLINE"]);
    });

    it("a new camera state while online publishes PROCTORING_STATUS_CHANGED; the same state nothing", async () => {
      await beat(h.store, "att-1", "exam-A", "lina", CONN, { camera: "on", face: null, screen: null });
      await beat(h.store, "att-1", "exam-A", "lina", CONN, { camera: "off", face: null, screen: null });
      await beat(h.store, "att-1", "exam-A", "lina", CONN, { camera: "off", face: null, screen: null });
      await beat(h.store); // no status: keeps the last one
      expect(types(h)).toEqual(["LEARNER_ONLINE", "PROCTORING_STATUS_CHANGED"]);
      expect((await h.store.get("att-1"))!.status.camera).toBe("off");
    });

    it("the current page leaving makes the learner offline at once; a stale page can't override a newer one", async () => {
      await beat(h.store, "att-1", "exam-A", "lina", CONN);
      await beat(h.store, "att-1", "exam-A", "lina", CONN2); // reloaded
      await h.store.leave("att-1", CONN);
      expect((await h.store.get("att-1"))!.online).toBe(true);
      await h.store.leave("att-1", CONN2);
      expect((await h.store.get("att-1"))!.online).toBe(false);
      await h.store.leave("att-1", CONN2); // no second OFFLINE
      expect(types(h)).toEqual(["LEARNER_ONLINE", "LEARNER_OFFLINE"]);
    });

    it("a heartbeat claiming another assessment or learner for an attempt changes nothing", async () => {
      await beat(h.store, "att-1", "exam-A", "lina");
      expect(await beat(h.store, "att-1", "exam-B", "lina")).toBe(false);
      expect(await beat(h.store, "att-1", "exam-A", "mia")).toBe(false);
      expect(await h.store.get("att-1")).toMatchObject({ online: true });
    });

    it("forget removes presence; batched reads return exactly the attempts seen", async () => {
      await beat(h.store, "a1", "exam-A", "l1");
      await beat(h.store, "a2", "exam-B", "l2");
      await h.store.forget("a1");
      expect(await h.store.get("a1")).toBeNull();
      const many = await h.store.getMany(["a1", "a2", "never"]);
      expect([...many.keys()]).toEqual(["a2"]);
      expect(many.get("a2")).toEqual(await h.store.get("a2"));
      expect((await h.store.getMany([])).size).toBe(0);
    });

    it("a record is kept 30 min after going offline (last seen), then forgotten", async () => {
      await beat(h.store);
      h.advance(60 * SEC + 30 * MIN); // last moment kept
      h.sweep();
      expect(await h.store.get("att-1")).toMatchObject({ online: false });
      h.advance(1);
      h.sweep();
      expect(await h.store.get("att-1")).toBeNull();
    });
  });
}
presenceContract("memory", memoryPresence);
presenceContract("Redis (real SDK, fake REST)", () => redisPresence());

describe("Redis presence specifics: active presence (90 s) and last seen (30 min) are separate", () => {
  const ON = "pr:v1:on:att-1";
  const SEEN = "pr:v1:seen:att-1";

  it("two keys: active expires 90 s after a heartbeat, last seen 60 s + 30 min (+1 ms) after", async () => {
    const h = redisPresence();
    await beat(h.store);
    expect(await h.rest.store.pttl(ON)).toBe(90 * SEC);
    expect(await h.rest.store.pttl(SEEN)).toBe(60 * SEC + 30 * MIN + 1);
    h.advance(20 * SEC);
    await beat(h.store); // each heartbeat renews both
    expect(await h.rest.store.pttl(ON)).toBe(90 * SEC);
    expect(await h.rest.store.pttl(SEEN)).toBe(60 * SEC + 30 * MIN + 1);
  });

  it("boundaries: online to 60 s; offline after (active key still there to 90 s); at 90 s the active key is gone and last seen remains", async () => {
    const h = redisPresence();
    const t0 = h.u.now();
    await beat(h.store);
    h.advance(60 * SEC);
    expect(await h.store.get("att-1")).toMatchObject({ online: true });
    h.advance(1);
    expect(await h.store.get("att-1")).toMatchObject({ online: false, lastSeenAt: new Date(t0) });
    expect(await h.rest.store.get(ON)).not.toBeNull();
    h.advance(30 * SEC - 2); // 89.999 s
    expect(await h.rest.store.get(ON)).not.toBeNull();
    h.advance(1); // 90 s: active presence expired
    expect(await h.rest.store.get(ON)).toBeNull();
    expect(await h.store.get("att-1")).toEqual({ online: false, lastSeenAt: new Date(t0), status: { camera: null, face: null, screen: null } });
    expect((await h.store.getMany(["att-1"])).get("att-1")).toMatchObject({ online: false, lastSeenAt: new Date(t0) });
    h.advance(30 * MIN - 30 * SEC); // now 60 s + 30 min after the heartbeat: the last moment of last seen
    expect(await h.store.get("att-1")).toMatchObject({ online: false });
    h.advance(1);
    expect(await h.store.get("att-1")).toBeNull();
  });

  it("an expired active key can never leave a learner online, even if the online threshold were longer", async () => {
    const u = upstashOverFakeRest();
    const bus = createMonitoringBus();
    const store = createRedisPresenceStore({ redis: u.client, transport: inProcessTransport(bus), clock: u.now, offlineAfterMs: 120 * SEC });
    await beat(store);
    u.advance(90 * SEC - 1);
    expect(await store.get("att-1")).toMatchObject({ online: true });
    u.advance(1);
    expect(await store.get("att-1")).toMatchObject({ online: false });
    expect((await store.getMany(["att-1"])).get("att-1")).toMatchObject({ online: false });
  });

  it("coming back after the threshold (key still there) or after expiry (key gone) publishes LEARNER_ONLINE again", async () => {
    const h = redisPresence();
    await beat(h.store);
    h.advance(70 * SEC);
    await beat(h.store);
    h.advance(100 * SEC);
    await beat(h.store);
    expect(types(h)).toEqual(["LEARNER_ONLINE", "LEARNER_ONLINE", "LEARNER_ONLINE"]);
  });

  it("multiple connections: only the current one can leave; leaving keeps last seen; the other page's heartbeat brings the learner back", async () => {
    const h = redisPresence();
    const t0 = h.u.now();
    await beat(h.store, "att-1", "exam-A", "lina", CONN);
    h.advance(5 * SEC);
    await beat(h.store, "att-1", "exam-A", "lina", CONN2); // second tab / reload: now current
    await h.store.leave("att-1", CONN); // stale page
    expect(await h.store.get("att-1")).toMatchObject({ online: true });
    await h.store.leave("att-1", CONN2);
    expect(await h.rest.store.get(ON)).toBeNull();
    expect(await h.store.get("att-1")).toMatchObject({ online: false, lastSeenAt: new Date(t0 + 5 * SEC) });
    await h.store.leave("att-1", CONN2); // no second OFFLINE
    await beat(h.store, "att-1", "exam-A", "lina", CONN); // the first tab is still open
    expect(await h.store.get("att-1")).toMatchObject({ online: true });
    expect(types(h)).toEqual(["LEARNER_ONLINE", "LEARNER_OFFLINE", "LEARNER_ONLINE"]);
  });

  it("the attempt's assessment and learner are checked against last seen too (after the active key expired)", async () => {
    const h = redisPresence();
    await beat(h.store, "att-1", "exam-A", "lina");
    h.advance(91 * SEC);
    expect(await beat(h.store, "att-1", "exam-B", "lina")).toBe(false);
    expect(await beat(h.store, "att-1", "exam-A", "mia")).toBe(false);
    expect(await h.store.get("att-1")).toMatchObject({ online: false });
  });

  it("status survives expiry of active presence: last seen keeps it, and a heartbeat without status keeps it", async () => {
    const h = redisPresence();
    await beat(h.store, "att-1", "exam-A", "lina", CONN, { camera: "off", face: null, screen: null });
    h.advance(91 * SEC);
    expect((await h.store.get("att-1"))!.status.camera).toBe("off");
    await beat(h.store);
    expect((await h.store.get("att-1"))!.status.camera).toBe("off");
  });

  it("forget removes both keys", async () => {
    const h = redisPresence();
    await beat(h.store);
    await h.store.forget("att-1");
    expect(await h.rest.store.get(ON)).toBeNull();
    expect(await h.rest.store.get(SEEN)).toBeNull();
    expect(await h.store.get("att-1")).toBeNull();
  });

  it("batched reads are one MGET for every attempt (active + last seen)", async () => {
    const h = redisPresence();
    await beat(h.store, "a1", "exam-A", "l1");
    await beat(h.store, "a2", "exam-B", "l2");
    h.advance(91 * SEC); // a1, a2: last seen only
    await beat(h.store, "a3", "exam-A", "l3");
    const before = h.rest.requests.length;
    const many = await h.store.getMany(["a1", "a2", "a3", "never"]);
    expect(h.rest.requests.length - before).toBe(1);
    expect(h.rest.requests.at(-1)!.body).toEqual(["mget", "pr:v1:on:a1", "pr:v1:seen:a1", "pr:v1:on:a2", "pr:v1:seen:a2", "pr:v1:on:a3", "pr:v1:seen:a3", "pr:v1:on:never", "pr:v1:seen:never"]);
    expect([...many.entries()].map(([id, p]) => [id, p.online])).toEqual([["a1", false], ["a2", false], ["a3", true]]);
  });

  it("Redis failing: a heartbeat isn't tracked (no error), reads show the learner as unknown, nothing is published", async () => {
    const h = redisPresence();
    h.rest.fail.always = "http500";
    await expect(beat(h.store)).resolves.toBe(false);
    await expect(h.store.get("att-1")).resolves.toBeNull();
    await expect(h.store.getMany(["att-1"])).resolves.toEqual(new Map());
    await expect(h.store.leave("att-1", CONN)).resolves.toBeUndefined();
    await expect(h.store.forget("att-1")).resolves.toBeUndefined();
    expect(h.events).toEqual([]);
    expect(logged().filter((l) => l.includes('"store":"presence"')).length).toBeGreaterThanOrEqual(5);
    expect(logged().join("\n")).not.toMatch(/att-1|lina|conn-0001/);
  });

  it("only the last-seen write failing: the learner is still tracked online", async () => {
    const u = upstashOverFakeRest();
    const flaky: RedisClient = { ...u.client, set: (key, value, o) => (key.startsWith("pr:v1:seen:") ? Promise.reject(new Error("boom")) : u.client.set(key, value, o)) };
    const store = createRedisPresenceStore({ redis: flaky, transport: inProcessTransport(createMonitoringBus()), clock: u.now });
    await expect(beat(store)).resolves.toBe(true);
    expect(await store.get("att-1")).toMatchObject({ online: true });
    expect(logged().some((l) => l.includes('"op":"heartbeat-seen"'))).toBe(true);
  });

  it("a Redis that never answers is abandoned at the timeout", async () => {
    const h = redisPresence(50);
    h.rest.fail.always = "hang";
    const started = Date.now();
    await expect(beat(h.store)).resolves.toBe(false);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("a corrupt or foreign record is ignored (treated as never seen)", async () => {
    const h = redisPresence();
    await h.rest.store.set(ON, "{not json");
    await h.rest.store.set(SEEN, JSON.stringify({ assessmentId: "exam-A" }));
    await h.rest.store.set("pr:v1:on:att-2", JSON.stringify({ assessmentId: "exam-A", learnerId: "x", lastSeenAt: 1, status: { camera: null, face: null, screen: null } })); // no connection id
    expect(await h.store.get("att-1")).toBeNull();
    expect((await h.store.getMany(["att-1", "att-2"])).size).toBe(0);
    expect(await beat(h.store, "att-1")).toBe(true); // a new heartbeat replaces it
    expect(parseActiveRecord(await h.rest.store.get(ON))).toMatchObject({ assessmentId: "exam-A", learnerId: "lina", connectionId: CONN });
    expect(parseSeenRecord(await h.rest.store.get(SEEN))).toMatchObject({ assessmentId: "exam-A", learnerId: "lina" });
  });
});


// =============================================================================================
// Cache
// =============================================================================================
type CacheHarness = { cache: AsyncCache<{ n: number }>; advance: (ms: number) => void };
function cacheContract(name: string, make: () => CacheHarness) {
  describe(`AsyncCache contract: ${name}`, () => {
    it("get / set / TTL / delete", async () => {
      const h = make();
      expect(await h.cache.get("k")).toBeUndefined();
      await h.cache.set("k", { n: 1 }, 1000);
      expect(await h.cache.get("k")).toEqual({ n: 1 });
      h.advance(999);
      expect(await h.cache.get("k")).toEqual({ n: 1 });
      h.advance(1);
      expect(await h.cache.get("k")).toBeUndefined();
      await h.cache.set("k", { n: 2 }, 1000);
      await h.cache.delete("k");
      expect(await h.cache.get("k")).toBeUndefined();
    });
  });
}
const decodeN = (v: unknown) => (typeof v === "object" && v !== null && "n" in v && typeof v.n === "number" ? { n: v.n } : undefined);
cacheContract("memory", () => {
  let t = 0;
  return { cache: createMemoryCache<{ n: number }>({ clock: () => t }), advance: (ms) => (t += ms) };
});
cacheContract("Redis (real SDK, fake REST)", () => {
  const u = upstashOverFakeRest();
  return { cache: createRedisCache({ redis: u.client, namespace: "cache:test", decode: decodeN, maxBytes: 1000 }), advance: u.advance };
});

describe("Redis cache specifics", () => {
  it("what is read back is validated: a wrong shape is a miss", async () => {
    const u = upstashOverFakeRest();
    const cache = createRedisCache({ redis: u.client, namespace: "cache:test", decode: decodeN, maxBytes: 1000 });
    await u.rest.store.set("cache:test:k", JSON.stringify({ n: "not a number" }));
    expect(await cache.get("k")).toBeUndefined();
  });

  it("values over the size limit aren't stored", async () => {
    const u = upstashOverFakeRest();
    const cache = createRedisCache({ redis: u.client, namespace: "cache:test", decode: (v) => (typeof v === "string" ? v : undefined), maxBytes: 10 });
    await cache.set("big", "x".repeat(50), 60_000);
    expect(await u.rest.store.get("cache:test:big")).toBeNull();
  });

  it("Redis failing: reads miss and writes are skipped (no error); cached() serves the loader", async () => {
    const u = upstashOverFakeRest();
    const cache = createRedisCache({ redis: u.client, namespace: "cache:test", decode: decodeN, maxBytes: 1000 });
    u.rest.fail.always = "http500";
    await expect(cache.get("k")).resolves.toBeUndefined();
    await expect(cache.set("k", { n: 1 }, 1000)).resolves.toBeUndefined();
    expect(await cached(cache, "k", 1000, async () => ({ n: 7 }))).toEqual({ n: 7 });
    expect(logged().some((l) => l.includes('"store":"cache"'))).toBe(true);
  });
});

// =============================================================================================
// Exam content: what may be cached, and how
// =============================================================================================
const SECTIONS: ExamSection[] = [
  {
    id: "s1",
    title: "Section A",
    instructions: null,
    isRequired: true,
    attemptRule: "ALL",
    attemptCount: null,
    items: [
      { kind: "question", assessmentQuestionId: "q1", number: "1", type: "MCQ_SINGLE", text: "Which?", marks: 2, negativeMarks: 0, options: [{ id: "o1", text: "A" }, { id: "o2", text: "B" }], response: null, materials: [] },
      {
        kind: "group",
        id: "g1",
        number: "2",
        groupType: "CASE_STUDY",
        text: "A case",
        passage: null,
        materials: [{ fileId: "f1", fileName: "x.pdf", extension: "pdf", sizeBytes: 10, description: null }],
        children: [
          { kind: "question", assessmentQuestionId: "q2", number: "2(a)", type: "LONG_ANSWER", text: "Explain", marks: 5, negativeMarks: 0, options: [], response: { type: "TEXT_FILE", allowedFileTypes: ["pdf"], maxFileSizeMb: 5, maxFiles: 1, fileRequired: false }, materials: [] },
        ],
      },
    ],
  },
];
const UPDATED = new Date("2026-12-04T10:00:00.000Z");

describe("exam content cache", () => {
  function setup() {
    const u = upstashOverFakeRest();
    const cache = createRedisCache({ redis: u.client, namespace: "cache:v1:exam-content", decode: decodeExamSections, maxBytes: 1_000_000 });
    const build = vi.fn(async () => structuredClone(SECTIONS));
    return { u, cache, build };
  }

  it("the schema accepts real exam content and rejects anything else", () => {
    expect(decodeExamSections(JSON.parse(JSON.stringify(SECTIONS)))).toEqual(SECTIONS);
    expect(decodeExamSections([{ ...SECTIONS[0], items: [{ kind: "question" }] }])).toBeUndefined();
    expect(decodeExamSections({})).toBeUndefined();
  });

  it("no cache (memory mode): always the database", async () => {
    const { build } = setup();
    await examSectionsFor(null, { id: "a1", status: "SCHEDULED", updatedAt: UPDATED, paperUpdatedAt: null }, build);
    await examSectionsFor(null, { id: "a1", status: "SCHEDULED", updatedAt: UPDATED, paperUpdatedAt: null }, build);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("DRAFT is never cached", async () => {
    const { u, cache, build } = setup();
    await examSectionsFor(cache, { id: "a1", status: "DRAFT", updatedAt: UPDATED, paperUpdatedAt: null }, build);
    await examSectionsFor(cache, { id: "a1", status: "DRAFT", updatedAt: UPDATED, paperUpdatedAt: null }, build);
    expect(build).toHaveBeenCalledTimes(2);
    expect(u.rest.requests).toHaveLength(0);
  });

  it("a scheduled / live assessment is built once, then served from Redis with a 6 h TTL", async () => {
    const { u, cache, build } = setup();
    const a = { id: "a1", status: "ACTIVE" as const, updatedAt: UPDATED, paperUpdatedAt: null };
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
    expect(build).toHaveBeenCalledOnce();
    expect(await u.rest.store.pttl(`cache:v1:exam-content:${examContentKey("a1", UPDATED, null)}`)).toBe(EXAM_CONTENT_TTL_MS);
  });

  it("every reader gets a private copy: per-attempt shuffling/tokenizing never reaches the cache", async () => {
    const { cache, build } = setup();
    const a = { id: "a1", status: "ACTIVE" as const, updatedAt: UPDATED, paperUpdatedAt: null };
    const first = await examSectionsFor(cache, a, build);
    first[0].items.reverse();
    const q = first[0].items[1];
    if (q.kind === "question") q.options = [{ id: "token-x", text: "A" }];
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
  });

  it("the private copy also holds for a cache that keeps values by reference (memory)", async () => {
    const cache = createMemoryCache<ExamSection[]>();
    const build = vi.fn(async () => structuredClone(SECTIONS));
    const a = { id: "a1", status: "ACTIVE" as const, updatedAt: UPDATED, paperUpdatedAt: null };
    (await examSectionsFor(cache, a, build))[0].items.reverse();
    (await examSectionsFor(cache, a, build))[0].title = "changed";
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
    expect(build).toHaveBeenCalledOnce();
  });

  it("any change to the assessment (updatedAt) uses a new entry", async () => {
    const { cache, build } = setup();
    await examSectionsFor(cache, { id: "a1", status: "ACTIVE", updatedAt: UPDATED, paperUpdatedAt: null }, build);
    await examSectionsFor(cache, { id: "a1", status: "ACTIVE", updatedAt: new Date(UPDATED.getTime() + 1), paperUpdatedAt: null }, build);
    expect(build).toHaveBeenCalledTimes(2);
  });

  it("any change to the paper (its updatedAt) uses a new entry; the key names both versions", async () => {
    const { cache, build } = setup();
    const paperAt = new Date(UPDATED.getTime() + 5000);
    await examSectionsFor(cache, { id: "a1", status: "ACTIVE", updatedAt: UPDATED, paperUpdatedAt: paperAt }, build);
    await examSectionsFor(cache, { id: "a1", status: "ACTIVE", updatedAt: UPDATED, paperUpdatedAt: paperAt }, build);
    await examSectionsFor(cache, { id: "a1", status: "ACTIVE", updatedAt: UPDATED, paperUpdatedAt: new Date(paperAt.getTime() + 1) }, build);
    expect(build).toHaveBeenCalledTimes(2);
    expect(examContentKey("a1", UPDATED, paperAt)).toBe(`a1:${UPDATED.getTime()}:${paperAt.getTime()}`);
    expect(examContentKey("a1", UPDATED, null)).toBe(`a1:${UPDATED.getTime()}:none`);
  });

  it("Redis failing or a corrupt entry: the database path", async () => {
    const { u, cache, build } = setup();
    const a = { id: "a1", status: "ACTIVE" as const, updatedAt: UPDATED, paperUpdatedAt: null };
    await u.rest.store.set(`cache:v1:exam-content:${examContentKey("a1", UPDATED, null)}`, JSON.stringify([{ broken: true }]));
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
    u.rest.fail.always = "http500";
    expect(await examSectionsFor(cache, a, build)).toEqual(SECTIONS);
    expect(build).toHaveBeenCalledTimes(2);
  });
});
