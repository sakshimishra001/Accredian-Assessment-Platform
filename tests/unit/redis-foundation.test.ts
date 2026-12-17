/**
 * Task 3.1b: Redis client foundation. NO UPSTASH ACCOUNT, CREDENTIALS OR NETWORK:
 * - the in-memory driver and the test fake run locally;
 * - the Upstash adapter runs the REAL @upstash/redis 1.41.0 client against a stubbed `fetch` that
 *   answers like Upstash's REST API (POST <url>, body ["cmd", ...args], reply {"result": …}), backed
 *   by an in-memory store. The wire format was captured from the SDK itself, offline.
 * One contract suite runs against every implementation, so they behave the same.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryRedis, RedisCommandError } from "@/server/redis/memory";
import { REDIS_KEY_PREFIX_PATTERN, withKeyPrefix } from "@/server/redis/prefix";
import type { RedisClient } from "@/server/redis/types";
import { createUpstashRedis } from "@/server/redis/upstash";
import { parseEnv } from "@/server/env";
import { createFakeRedis } from "../support/fake-redis";
import { FAKE_UPSTASH_TOKEN, FAKE_UPSTASH_URL, fakeUpstashRest } from "../support/fake-upstash-rest";
import { testDatabaseEnv, testDatabaseUrl } from "../support/test-database-env";

/** A valid URL for the provider under test (process.env.DB_PROVIDER); nothing connects. */
const DB = testDatabaseUrl();
const URL_ = FAKE_UPSTASH_URL;
const TOKEN = FAKE_UPSTASH_TOKEN;

// ---------------------------------------------------------------------------------------------
// The contract: every RedisClient behaves like Redis for the commands in the interface.
// ---------------------------------------------------------------------------------------------
type Harness = { client: RedisClient; advance: (ms: number) => void };

function contract(name: string, make: () => Harness) {
  describe(`RedisClient contract: ${name}`, () => {
    let h: Harness;
    beforeEach(() => {
      h = make();
    });

    it("GET / SET: missing is null; SET overwrites", async () => {
      expect(await h.client.get("k")).toBeNull();
      expect(await h.client.set("k", "v1")).toBe(true);
      expect(await h.client.set("k", "v2")).toBe(true);
      expect(await h.client.get("k")).toBe("v2");
    });

    it("SET PX expires the key after exactly that many milliseconds", async () => {
      await h.client.set("k", "v", { pxMs: 1000 });
      h.advance(999);
      expect(await h.client.get("k")).toBe("v");
      expect(await h.client.pttl("k")).toBe(1);
      h.advance(1);
      expect(await h.client.get("k")).toBeNull();
      expect(await h.client.pttl("k")).toBe(-2);
    });

    it("SET NX writes only when the key doesn't exist", async () => {
      expect(await h.client.set("k", "first", { nx: true })).toBe(true);
      expect(await h.client.set("k", "second", { nx: true, pxMs: 1000 })).toBe(false);
      expect(await h.client.get("k")).toBe("first");
    });

    it("SET … GET returns the previous value and writes the new one (with PX)", async () => {
      expect(await h.client.setReturningPrevious("k", "a", { pxMs: 1000 })).toBeNull();
      expect(await h.client.setReturningPrevious("k", "b")).toBe("a");
      expect(await h.client.get("k")).toBe("b");
      expect(await h.client.pttl("k")).toBe(-1); // SET without PX clears the expiry
    });

    it("DEL counts existing keys; MGET keeps the order and returns null for missing", async () => {
      await h.client.set("a", "1");
      await h.client.set("b", "2");
      expect(await h.client.mget(["b", "missing", "a"])).toEqual(["2", null, "1"]);
      expect(await h.client.mget([])).toEqual([]);
      expect(await h.client.del("a", "missing")).toBe(1);
      expect(await h.client.del()).toBe(0);
      expect(await h.client.get("a")).toBeNull();
    });

    it("INCR counts from 0 and keeps an existing expiry", async () => {
      expect(await h.client.incr("n")).toBe(1);
      expect(await h.client.incr("n")).toBe(2);
      await h.client.pexpire("n", 5000);
      expect(await h.client.incr("n")).toBe(3);
      expect(await h.client.pttl("n")).toBe(5000);
    });

    it("PEXPIRE modes: NX only without expiry, XX only with one, GT only longer, LT only shorter", async () => {
      expect(await h.client.pexpire("missing", 1000)).toBe(false);
      await h.client.set("k", "v");
      expect(await h.client.pttl("k")).toBe(-1);
      expect(await h.client.pexpire("k", 1000, "XX")).toBe(false);
      expect(await h.client.pexpire("k", 5000, "GT")).toBe(false); // no expiry = infinite
      expect(await h.client.pexpire("k", 1000, "NX")).toBe(true);
      expect(await h.client.pexpire("k", 9000, "NX")).toBe(false);
      expect(await h.client.pexpire("k", 500, "GT")).toBe(false);
      expect(await h.client.pexpire("k", 3000, "GT")).toBe(true);
      expect(await h.client.pexpire("k", 4000, "LT")).toBe(false);
      expect(await h.client.pexpire("k", 2000, "LT")).toBe(true);
      expect(await h.client.pttl("k")).toBe(2000);
    });

    it("PING answers PONG", async () => {
      expect(await h.client.ping()).toBe("PONG");
    });
  });
}

function memoryHarness(prefix: string | null = null): Harness {
  let now = 0;
  return { client: withKeyPrefix(createMemoryRedis({ clock: () => now }), prefix), advance: (ms) => (now += ms) };
}

let restore: (() => void) | null = null;
function upstashHarness(prefix: string | null = null): Harness {
  let now = 0;
  const rest = fakeUpstashRest(() => now);
  vi.stubGlobal("fetch", rest.fetchStub);
  restore = () => vi.unstubAllGlobals();
  return { client: withKeyPrefix(createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 }), prefix), advance: (ms) => (now += ms) };
}
afterEach(() => {
  restore?.();
  restore = null;
});

contract("memory driver", () => memoryHarness());
contract("memory driver with key prefix", () => memoryHarness("aap:test"));
contract("Upstash adapter (real SDK, fake REST)", () => upstashHarness());
contract("Upstash adapter with key prefix", () => upstashHarness("aap:test"));

// ---------------------------------------------------------------------------------------------

describe("Upstash adapter: requests, settings, failures (real SDK, fake REST)", () => {
  it("creating the client sends nothing; commands go to the REST URL with the token, no telemetry", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 });
    expect(rest.requests).toHaveLength(0);
    await client.set("k", "v", { pxMs: 1000, nx: true });
    expect(rest.requests).toHaveLength(1);
    expect(rest.requests[0]).toMatchObject({ url: URL_, auth: `Bearer ${TOKEN}`, body: ["set", "k", "v", "nx", "px", 1000] });
    expect(Object.keys(rest.requests[0].headers).filter((h) => h.startsWith("upstash-telemetry"))).toEqual([]);
  });

  it("commands issued together are separate requests (no automatic pipelining)", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 });
    await Promise.all([client.get("a"), client.get("b"), client.incr("n")]);
    expect(rest.requests.map((r) => r.url)).toEqual([URL_, URL_, URL_]);
    expect(rest.requests.map((r) => r.body[0])).toEqual(["get", "get", "incr"]);
  });

  it("values are returned as stored strings (no automatic JSON parsing)", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 });
    await client.set("json", '{"a":1}');
    await client.set("num", "42");
    expect(await client.get("json")).toBe('{"a":1}');
    expect(await client.get("num")).toBe("42");
  });

  it("a Redis error reply is raised (e.g. INCR on a non-integer)", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 });
    await client.set("k", "abc");
    await expect(client.incr("k")).rejects.toThrow(/not an integer/);
  });

  it("an unanswered request is aborted after the timeout (no hanging request)", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 50 });
    rest.fail.next = "hang";
    const started = Date.now();
    await expect(client.get("k")).rejects.toThrow();
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("a failed request is retried at most once", async () => {
    const rest = fakeUpstashRest(() => 0);
    vi.stubGlobal("fetch", rest.fetchStub);
    restore = () => vi.unstubAllGlobals();
    const client = createUpstashRedis({ url: URL_, token: TOKEN, timeoutMs: 500 });
    rest.fetchStub.mockImplementation(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(client.get("k")).rejects.toThrow();
    expect(rest.fetchStub).toHaveBeenCalledTimes(2);
  });
});

describe("memory driver specifics", () => {
  it("INCR on a non-integer fails like Redis", async () => {
    const r = createMemoryRedis();
    await r.set("k", "abc");
    await expect(r.incr("k")).rejects.toBeInstanceOf(RedisCommandError);
  });

  it("is bounded: the least recently written keys are dropped first", async () => {
    const r = createMemoryRedis({ maxKeys: 2 });
    await r.set("a", "1");
    await r.set("b", "2");
    await r.set("c", "3");
    expect(r.size()).toBe(2);
    expect(await r.mget(["a", "b", "c"])).toEqual([null, "2", "3"]);
  });
});

describe("key prefix", () => {
  it("every key gets '<prefix>:' — the underlying store only sees prefixed keys", async () => {
    const fake = createFakeRedis();
    const c = withKeyPrefix(fake.client, "aap:staging");
    await c.set("presence:a1", "x");
    await c.mget(["k1", "k2"]);
    await c.del("k1", "k2");
    expect(fake.calls.map((x) => x.args[0])).toEqual(["aap:staging:presence:a1", ["aap:staging:k1", "aap:staging:k2"], "aap:staging:k1"]);
    expect(fake.calls[2].args).toEqual(["aap:staging:k1", "aap:staging:k2"]);
  });

  it("no prefix: keys unchanged", async () => {
    const fake = createFakeRedis();
    await withKeyPrefix(fake.client, null).set("k", "v");
    expect(fake.calls[0].args[0]).toBe("k");
  });

  it.each([
    ["aap", true],
    ["aap:staging", true],
    ["tenant_1-dev", true],
    ["", false],
    [":aap", false],
    ["aap staging", false],
    ["a".repeat(65), false],
  ])("prefix %j valid: %s", (prefix, ok) => {
    expect(REDIS_KEY_PREFIX_PATTERN.test(prefix)).toBe(ok);
  });
});

describe("test fake", () => {
  it("records commands, injects failures once, and has a controllable clock", async () => {
    const fake = createFakeRedis();
    fake.failNext(new Error("down"), "get");
    await expect(fake.client.get("k")).rejects.toThrow("down");
    expect(await fake.client.get("k")).toBeNull(); // only once
    await fake.client.set("t", "v", { pxMs: 100 });
    fake.advance(100);
    expect(await fake.client.get("t")).toBeNull();
    expect(fake.calls.map((c) => c.command)).toEqual(["get", "get", "set", "get"]);
    fake.failNext(); // any command
    await expect(fake.client.ping()).rejects.toThrow("fake redis: unavailable");
    fake.reset();
    expect(fake.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// Configuration (env.ts) and the client factory (redis/index.ts).
// ---------------------------------------------------------------------------------------------

describe("environment: REDIS_* settings", () => {
  const base = { NODE_ENV: "test", ...testDatabaseEnv() };
  const error = (extra: Record<string, string | undefined>) => {
    try {
      parseEnv({ ...base, ...extra });
    } catch (e) {
      return (e as Error).message;
    }
    return "";
  };

  it("defaults to the in-memory driver with no prefix and no credentials", () => {
    const e = parseEnv(base);
    expect(e.REDIS_DRIVER).toBe("memory");
    expect(e.REDIS_KEY_PREFIX).toBeUndefined();
    expect(e.UPSTASH_REDIS_REST_URL).toBeUndefined();
    expect(e.UPSTASH_REDIS_REST_TOKEN).toBeUndefined();
  });

  it("memory driver ignores Upstash settings if present", () => {
    expect(parseEnv({ ...base, REDIS_DRIVER: "memory", UPSTASH_REDIS_REST_URL: "not a url" }).REDIS_DRIVER).toBe("memory");
  });

  it("upstash with both settings is accepted", () => {
    expect(parseEnv({ ...base, REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: URL_, UPSTASH_REDIS_REST_TOKEN: TOKEN })).toMatchObject({ REDIS_DRIVER: "upstash" });
  });

  it("upstash without credentials fails with what to set", () => {
    const msg = error({ REDIS_DRIVER: "upstash" });
    expect(msg).toContain('UPSTASH_REDIS_REST_URL: required when REDIS_DRIVER is "upstash"');
    expect(msg).toContain('UPSTASH_REDIS_REST_TOKEN: required when REDIS_DRIVER is "upstash"');
    expect(msg).toContain("REDIS_DRIVER=memory");
    expect(error({ REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: URL_, UPSTASH_REDIS_REST_TOKEN: "  " })).toContain("UPSTASH_REDIS_REST_TOKEN: required");
  });

  it.each(["http://eu1-test-db.upstash.io", "eu1-test-db.upstash.io", "redis://default:pw@host:6379"])("upstash with a non-https URL (%s) fails", (url) => {
    const msg = error({ REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: url, UPSTASH_REDIS_REST_TOKEN: TOKEN });
    expect(msg).toContain("UPSTASH_REDIS_REST_URL: must be the database's https:// REST URL");
    expect(msg).not.toContain(url);
  });

  it("never echoes the token or URL in errors", () => {
    for (const msg of [
      error({ REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_TOKEN: TOKEN }),
      error({ REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: "http://x.upstash.io", UPSTASH_REDIS_REST_TOKEN: TOKEN }),
      error({ REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: URL_ }),
    ]) {
      expect(msg).not.toBe("");
      expect(msg).not.toContain(TOKEN);
    }
  });

  it("an unknown driver and an invalid prefix are refused", () => {
    expect(error({ REDIS_DRIVER: "ioredis" })).toMatch(/REDIS_DRIVER/);
    expect(error({ REDIS_KEY_PREFIX: "aap staging" })).toMatch(/REDIS_KEY_PREFIX must be 1–64/);
    expect(error({ REDIS_KEY_PREFIX: "aap:" })).toMatch(/must not end with ':'/);
    expect(parseEnv({ ...base, REDIS_KEY_PREFIX: "aap:staging" }).REDIS_KEY_PREFIX).toBe("aap:staging");
  });
});

describe("client factory", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  async function load(envVars: Record<string, string>) {
    vi.resetModules();
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries(envVars)) vi.stubEnv(k, v);
    const mod = await import("@/server/redis");
    mod.resetRedisForTests();
    return mod;
  }

  it("importing it needs no settings or credentials, and makes no request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    restore = () => vi.unstubAllGlobals();
    vi.resetModules();
    vi.unstubAllEnvs();
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("REDIS_DRIVER", "upstash"); // even when misconfigured: nothing is read at import
    await expect(import("@/server/redis")).resolves.toHaveProperty("getRedis");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("memory is the default; one client per process until reset", async () => {
    const mod = await load({ DATABASE_URL: DB });
    expect(mod.redisDriver()).toBe("memory");
    const a = mod.getRedis();
    expect(mod.getRedis()).toBe(a);
    await a.set("k", "v");
    expect(await mod.getRedis().get("k")).toBe("v");
    mod.resetRedisForTests();
    expect(mod.getRedis()).not.toBe(a);
  });

  it("upstash: selected by REDIS_DRIVER, created without any request", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    restore = () => vi.unstubAllGlobals();
    const mod = await load({ DATABASE_URL: DB, REDIS_DRIVER: "upstash", UPSTASH_REDIS_REST_URL: URL_, UPSTASH_REDIS_REST_TOKEN: TOKEN, REDIS_KEY_PREFIX: "aap:test" });
    expect(mod.redisDriver()).toBe("upstash");
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(mod.redisConfigFrom({ REDIS_DRIVER: "upstash", REDIS_KEY_PREFIX: "aap:test", UPSTASH_REDIS_REST_URL: URL_, UPSTASH_REDIS_REST_TOKEN: TOKEN })).toEqual({
      driver: "upstash",
      keyPrefix: "aap:test",
      url: URL_,
      token: TOKEN,
      timeoutMs: mod.UPSTASH_TIMEOUT_MS,
    });
  });

  it("upstash without credentials: getRedis() fails with the actionable message (not at import)", async () => {
    const mod = await load({ DATABASE_URL: DB, REDIS_DRIVER: "upstash" });
    expect(() => mod.getRedis()).toThrow(/UPSTASH_REDIS_REST_URL: required when REDIS_DRIVER is "upstash"/);
  });
});
