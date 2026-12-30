/**
 * Task 3.1d: realtime fan-out over Redis pub/sub. NO UPSTASH ACCOUNT, NETWORK OR VERCEL: the REAL
 * adapter (and, for the wire format, the real @upstash/redis SDK) talks to the fake Upstash REST API
 * (tests/support/fake-upstash-rest.ts), whose subscribe endpoint streams like Upstash's. "Instances"
 * are separate transports (each with its own in-process bus) sharing that fake Redis.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { Redis } from "@upstash/redis";
import { MONITORING_EVENT_TYPES, type MonitoringEvent } from "@/lib/proctoring/monitoring-events";
import { createMonitoringBus, learnerNotificationTopic, monitoringTopic, SubscriberLimitError } from "@/server/realtime/bus";
import { createRedisTransport, parseEnvelope } from "@/server/realtime/redis-transport";
import { createMonitoringStream } from "@/server/realtime/sse";
import { createMemoryRedis } from "@/server/redis/memory";
import { withKeyPrefix } from "@/server/redis/prefix";
import type { RedisClient } from "@/server/redis/types";
import { createUpstashRedis, RedisSubscribeError } from "@/server/redis/upstash";
import { FAKE_UPSTASH_TOKEN, FAKE_UPSTASH_URL, upstashOverFakeRest } from "../support/fake-upstash-rest";
import { testDatabaseUrl } from "../support/test-database-env";

let warn: MockInstance<typeof console.warn>;
beforeEach(() => {
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
/** Every Redis-transport subscription a test makes is released after it (no timers leak into the next test). */
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanups.splice(0)) release();
  warn.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
const logged = () => warn.mock.calls.map((c) => String(c[0]));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, what = "condition", ms = 3000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

const ev = (over: Partial<MonitoringEvent> = {}): MonitoringEvent => ({ type: "PROCTORING_VIOLATION", assessmentId: "exam-1", attemptId: "att-1", at: "2026-12-04T10:00:00.000Z", eventId: "pe-1", ...over });

// =============================================================================================
// Driver contract: PUBLISH / SUBSCRIBE
// =============================================================================================
type Driver = { client: RedisClient; end?: () => void; brk?: () => void };
function driverContract(name: string, make: () => Driver) {
  describe(`RedisClient pub/sub contract: ${name}`, () => {
    it("delivers to every subscription of the channel only; publish reports how many", async () => {
      const { client } = make();
      const a: string[] = [];
      const b: string[] = [];
      const other: string[] = [];
      const sa = await client.subscribe("ch:one", (m) => a.push(m));
      const sb = await client.subscribe("ch:one", (m) => b.push(m));
      const so = await client.subscribe("ch:two", (m) => other.push(m));
      expect(await client.publish("ch:one", '{"x":1,"y":"a,b"}')).toBe(2);
      await waitFor(() => a.length === 1 && b.length === 1, "delivery");
      expect(a).toEqual(['{"x":1,"y":"a,b"}']); // commas in the payload survive
      expect(other).toEqual([]);
      sa.close();
      sa.close(); // idempotent
      await sa.ended;
      expect(await client.publish("ch:one", "2")).toBe(1);
      await waitFor(() => b.length === 2, "second delivery");
      expect(a).toHaveLength(1);
      sb.close();
      so.close();
      expect(await client.publish("ch:one", "3")).toBe(0);
    });

    it("no history: a message published before subscribing is never delivered", async () => {
      const { client } = make();
      await client.publish("ch:late", "early");
      const got: string[] = [];
      const s = await client.subscribe("ch:late", (m) => got.push(m));
      await client.publish("ch:late", "later");
      await waitFor(() => got.length === 1, "delivery");
      expect(got).toEqual(["later"]);
      s.close();
    });

    it("rejects invalid channel names", async () => {
      const { client } = make();
      await expect(client.subscribe("bad channel/../x", () => {})).rejects.toThrow();
    });
  });
}
driverContract("memory", () => ({ client: createMemoryRedis() }));
driverContract("memory, prefixed", () => ({ client: withKeyPrefix(createMemoryRedis(), "aap:test") }));
driverContract("Upstash adapter (fake REST)", () => ({ client: upstashOverFakeRest().client }));
driverContract("Upstash adapter (fake REST), prefixed", () => ({ client: withKeyPrefix(upstashOverFakeRest().client, "aap:test") }));

describe("Upstash subscribe specifics", () => {
  it("makes the same request as the SDK's own subscribe (URL, method, headers, body)", async () => {
    const u = upstashOverFakeRest();
    const sdk = new Redis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, automaticDeserialization: false, enableTelemetry: false });
    const sdkSub = sdk.subscribe(["ch:wire"]);
    await waitFor(() => u.rest.requests.length === 1, "SDK request");
    const mine = await u.client.subscribe("ch:wire", () => {});
    const [theirs, ours] = u.rest.requests;
    expect(ours.url).toBe(theirs.url);
    expect(ours.url).toBe(`${FAKE_UPSTASH_URL}/subscribe/ch:wire`);
    expect(ours.method).toBe(theirs.method);
    expect(ours.body).toEqual(theirs.body);
    expect(ours.auth).toBe(theirs.auth);
    expect(ours.headers.accept).toBe(theirs.headers.accept);
    expect(ours.headers.accept).toBe("text/event-stream");
    mine.close();
    await sdkSub.unsubscribe();
  });

  it("`ended` settles when the server ends the stream or the connection breaks", async () => {
    const u = upstashOverFakeRest();
    const s1 = await u.client.subscribe("ch:e", () => {});
    u.rest.endSubscriptions();
    await s1.ended;
    const s2 = await u.client.subscribe("ch:e", () => {});
    u.rest.breakSubscriptions();
    await s2.ended;
    const s3 = await u.client.subscribe("ch:e", () => {});
    s3.close();
    await s3.ended;
    expect(u.rest.openSubscriptions()).toBe(0);
  });

  it("refused, hanging or unconfirmed subscriptions reject within the timeout, without URL or token in the error", async () => {
    const u = upstashOverFakeRest();
    const fast = createUpstashRedis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, timeoutMs: 500, subscribeTimeoutMs: 60 });
    for (const mode of ["http500", "hang", "unconfirmed"] as const) {
      u.rest.subscribeFail.next = mode;
      const started = Date.now();
      const err = await fast.subscribe("ch:f", () => {}).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err, mode).toBeInstanceOf(RedisSubscribeError);
      expect(Date.now() - started, mode).toBeLessThan(2000);
      expect(String(err)).not.toMatch(/upstash\.io|AbCdEfSecretToken123/);
    }
    expect(u.rest.openSubscriptions()).toBe(0);
  });
});

// =============================================================================================
// The Redis transport
// =============================================================================================
/** Record every release the transport hands out, so afterEach can release them all. */
function tracked<T extends ReturnType<typeof createRedisTransport>>(transport: T): T {
  const subscribe = transport.subscribe.bind(transport);
  transport.subscribe = async (topic, listener, o) => {
    const release = await subscribe(topic, listener, o);
    cleanups.push(release);
    return release;
  };
  return transport;
}

function instances(opts: { maxSubscriptionMs?: number } = {}) {
  const u = upstashOverFakeRest();
  const make = (redis: RedisClient = createUpstashRedis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, timeoutMs: 500, subscribeTimeoutMs: 80 })) => {
    const bus = createMonitoringBus({ maxPerAssessment: 5 });
    const transport = tracked(createRedisTransport({ redis, bus, name: "mon", topicOf: monitoringTopic, backoffBaseMs: 10, backoffMaxMs: 40, maxSubscriptionMs: opts.maxSubscriptionMs }));
    return { bus, transport };
  };
  return { u, a: make(), b: make(), make };
}
const CHANNEL = "rt:v1:mon:exam-1";
const publishes = (u: ReturnType<typeof upstashOverFakeRest>) => u.rest.requests.filter((r) => r.body[0] === "publish");

describe("Redis transport", () => {
  it("an event published on one instance reaches every subscriber on the others, and the publisher's own, exactly once", async () => {
    const { a, b } = instances();
    const onA: MonitoringEvent[] = [];
    const onB1: MonitoringEvent[] = [];
    const onB2: MonitoringEvent[] = [];
    await a.transport.subscribe("exam-1", (e) => onA.push(e));
    await b.transport.subscribe("exam-1", (e) => onB1.push(e));
    await b.transport.subscribe("exam-1", (e) => onB2.push(e));
    await a.transport.publish(ev());
    expect(onA).toEqual([ev()]); // local delivery: synchronous, before publish resolves
    await waitFor(() => onB1.length === 1 && onB2.length === 1, "fan-out");
    await sleep(30);
    expect(onA).toHaveLength(1); // its own echo from Redis is dropped
    expect(onB1).toEqual([ev()]);
    expect(onB2).toEqual([ev()]);
  });

  it("one Redis subscription per topic per instance, reference-counted and released with the last subscriber", async () => {
    const { u, b } = instances();
    const releases = await Promise.all([1, 2, 3].map(() => b.transport.subscribe("exam-1", () => {})));
    const other = await b.transport.subscribe("exam-2", () => {});
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
    expect(u.rest.openSubscriptions("rt:v1:mon:exam-2")).toBe(1);
    expect(b.transport.subscriberCount("exam-1")).toBe(3);
    releases[0]();
    releases[0](); // idempotent
    releases[1]();
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
    releases[2]();
    await waitFor(() => u.rest.openSubscriptions(CHANNEL) === 0, "release");
    expect(b.transport.channelCount()).toBe(1);
    other();
    await waitFor(() => u.rest.openSubscriptions() === 0, "release all");
    expect(b.transport.channelCount()).toBe(0);
    expect(b.transport.subscriberCount()).toBe(0);
  });

  it("the per-server subscriber limit is kept (SubscriberLimitError), and a refused subscriber holds nothing", async () => {
    const { u, b } = instances();
    for (let i = 0; i < 5; i++) await b.transport.subscribe("exam-1", () => {});
    await expect(b.transport.subscribe("exam-1", () => {})).rejects.toBeInstanceOf(SubscriberLimitError);
    expect(b.transport.subscriberCount("exam-1")).toBe(5);
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
  });

  it("duplicates are dropped: the same message delivered twice reaches subscribers once", async () => {
    const { u, b } = instances();
    const got: MonitoringEvent[] = [];
    await b.transport.subscribe("exam-1", (e) => got.push(e));
    const message = JSON.stringify({ v: 1, id: "dup-1", e: ev() });
    await u.client.publish(CHANNEL, message);
    await u.client.publish(CHANNEL, message);
    await u.client.publish(CHANNEL, JSON.stringify({ v: 1, id: "dup-2", e: ev({ eventId: "pe-2" }) }));
    await waitFor(() => got.length === 2, "delivery");
    await sleep(30);
    expect(got.map((e) => e.eventId)).toEqual(["pe-1", "pe-2"]);
  });

  it("subscription lost (connection breaks): events in the gap are missed, then it reconnects and resyncs every stream once", async () => {
    const { u, a, b } = instances();
    const got: MonitoringEvent[] = [];
    const resyncs: string[] = [];
    await b.transport.subscribe("exam-1", (e) => got.push(e), { onResync: () => resyncs.push("s1") });
    await b.transport.subscribe("exam-1", () => {}, { onResync: () => resyncs.push("s2") });
    u.rest.subscribeFail.next = "http500"; // the first reconnect attempt fails too
    u.rest.breakSubscriptions(CHANNEL);
    await a.transport.publish(ev({ eventId: "in-gap" }));
    await waitFor(() => resyncs.length === 2, "resync");
    expect(resyncs.sort()).toEqual(["s1", "s2"]);
    expect(got).toEqual([]); // pub/sub has no history: the snapshot reload covers it
    await a.transport.publish(ev({ eventId: "after" }));
    await waitFor(() => got.length === 1, "delivery after reconnect");
    expect(got[0].eventId).toBe("after");
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
    expect(logged().some((l) => l.includes('"store":"realtime"') && l.includes('"op":"subscription-ended"'))).toBe(true);
  });

  it("the server ending the stream is handled the same way (reconnect + resync)", async () => {
    const { u, b } = instances();
    let resyncs = 0;
    await b.transport.subscribe("exam-1", () => {}, { onResync: () => resyncs++ });
    u.rest.endSubscriptions(CHANNEL);
    await waitFor(() => resyncs === 1, "resync");
    expect(b.transport.isSubscribed("exam-1")).toBe(true);
  });

  it("Redis outage: subscribing still succeeds (local delivery works), publishing never throws; on recovery the streams resync", async () => {
    const { u, a, b } = instances();
    u.rest.subscribeFail.always = "http500";
    u.rest.fail.always = "http500"; // PUBLISH fails too
    const local: MonitoringEvent[] = [];
    let resyncs = 0;
    await a.transport.subscribe("exam-1", (e) => local.push(e), { onResync: () => resyncs++ });
    expect(a.transport.isSubscribed("exam-1")).toBe(false);
    await expect(a.transport.publish(ev())).resolves.toBeUndefined();
    expect(local).toHaveLength(1); // same instance: delivered as before Redis
    expect(logged().some((l) => l.includes('"op":"publish"') && l.includes('"fallback":"local-only"'))).toBe(true);
    await sleep(60); // several retries fail meanwhile (backoff)
    expect(resyncs).toBe(0);
    u.rest.subscribeFail.always = null;
    u.rest.fail.always = null;
    await waitFor(() => resyncs === 1, "resync after recovery");
    const remote: MonitoringEvent[] = [];
    await b.transport.subscribe("exam-1", (e) => remote.push(e));
    await a.transport.publish(ev({ eventId: "pe-9" }));
    await waitFor(() => remote.length === 1, "cross-instance delivery after recovery");
  });

  it("a subscription that never answers is abandoned at the subscribe timeout (the stream isn't held)", async () => {
    const { u, b } = instances();
    u.rest.subscribeFail.next = "hang";
    let resyncs = 0;
    const started = Date.now();
    await b.transport.subscribe("exam-1", () => {}, { onResync: () => resyncs++ });
    expect(Date.now() - started).toBeLessThan(2000);
    await waitFor(() => resyncs === 1, "resync after the retry succeeded");
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
  });

  it("subscriptions are renewed before their maximum age without a gap: one open subscription, no resync, nothing lost or doubled", async () => {
    const { u, a, b } = instances({ maxSubscriptionMs: 40 });
    const got: MonitoringEvent[] = [];
    let resyncs = 0;
    await b.transport.subscribe("exam-1", (e) => got.push(e), { onResync: () => resyncs++ });
    const subscribeRequests = () => u.rest.requests.filter((r) => r.url.includes("/subscribe/")).length;
    for (let i = 0; i < 6; i++) {
      await a.transport.publish(ev({ eventId: `pe-${i}` }));
      await sleep(25);
    }
    await waitFor(() => got.length === 6, "all events");
    await sleep(30);
    expect(subscribeRequests()).toBeGreaterThanOrEqual(3); // renewed several times
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1);
    expect(resyncs).toBe(0);
    expect(got.map((e) => e.eventId)).toEqual(["pe-0", "pe-1", "pe-2", "pe-3", "pe-4", "pe-5"]);
  });

  it("a failed renewal keeps the current subscription", async () => {
    const { u, a, b } = instances({ maxSubscriptionMs: 30 });
    const got: MonitoringEvent[] = [];
    let resyncs = 0;
    await b.transport.subscribe("exam-1", (e) => got.push(e), { onResync: () => resyncs++ });
    u.rest.subscribeFail.always = "http500";
    await sleep(80);
    await a.transport.publish(ev());
    await waitFor(() => got.length === 1, "delivery on the kept subscription");
    expect(resyncs).toBe(0);
    expect(logged().some((l) => l.includes('"op":"renew"') && l.includes('"fallback":"keep-current"'))).toBe(true);
  });

  it("malformed, foreign or other-topic messages are ignored", async () => {
    const { u, b } = instances();
    const got: MonitoringEvent[] = [];
    const otherTopic: MonitoringEvent[] = [];
    await b.transport.subscribe("exam-1", (e) => got.push(e));
    // A message on exam-1's channel claiming another assessment must not reach that assessment's streams.
    await b.transport.subscribe("exam-OTHER", (e) => otherTopic.push(e));
    for (const m of [
      "not json",
      JSON.stringify({ v: 2, id: "x1", e: ev() }),
      JSON.stringify({ v: 1, id: "x2", e: { ...ev(), type: "DROP_TABLES" } }),
      JSON.stringify({ v: 1, id: "x3", e: { ...ev(), attemptId: 42 } }),
      JSON.stringify({ v: 1, id: "x4", e: ev({ assessmentId: "exam-OTHER" }) }),
      JSON.stringify({ v: 1, id: "x5", e: { ...ev(), evidenceType: "MICROPHONE" } }),
    ])
      await u.client.publish(CHANNEL, m);
    await u.client.publish(CHANNEL, JSON.stringify({ v: 1, id: "ok", e: ev() }));
    await waitFor(() => got.length === 1, "the valid message");
    await sleep(30);
    expect(got).toEqual([ev()]);
    expect(otherTopic).toEqual([]);
  });

  it("only the event contract's fields travel or arrive: anything else attached is stripped both ways", async () => {
    const { u, a, b } = instances();
    const got: MonitoringEvent[] = [];
    await b.transport.subscribe("exam-1", (e) => got.push(e));
    const leaky = { ...ev(), answer: "B", email: "lina@example.com", token: "secret" };
    await a.transport.publish(leaky);
    const body = publishes(u).at(-1)!.body;
    const envelope = JSON.parse(String(body[2])) as Record<string, unknown>;
    expect(Object.keys(envelope).sort()).toEqual(["e", "id", "v"]);
    expect(String(body[2])).not.toMatch(/answer|lina|example\.com|secret/);
    await u.client.publish(CHANNEL, JSON.stringify({ v: 1, id: "inj", e: { ...ev({ eventId: "pe-x" }), answer: "C" } }));
    await waitFor(() => got.length === 2, "deliveries");
    for (const e of got) expect(Object.keys(e).every((k) => ["type", "assessmentId", "attemptId", "at", "evidenceId", "evidenceType", "notificationId", "eventId"].includes(k))).toBe(true);
    // Every event type round-trips.
    for (const type of MONITORING_EVENT_TYPES) expect(parseEnvelope(JSON.stringify({ v: 1, id: "t", e: ev({ type }) }))?.e.type).toBe(type);
  });

  it("learner notifications: only PROCTOR_NOTIFICATION is fanned out, on the attempt's channel", async () => {
    const u = upstashOverFakeRest();
    const make = () => tracked(createRedisTransport({ redis: createUpstashRedis({ url: FAKE_UPSTASH_URL, token: FAKE_UPSTASH_TOKEN, timeoutMs: 500 }), bus: createMonitoringBus({ topicOf: learnerNotificationTopic }), name: "note", topicOf: learnerNotificationTopic }));
    const a = make();
    const b = make();
    const got: MonitoringEvent[] = [];
    await b.subscribe("att-1", (e) => got.push(e));
    await a.publish(ev({ type: "PROCTORING_VIOLATION" }));
    expect(publishes(u)).toHaveLength(0);
    await a.publish(ev({ type: "PROCTOR_NOTIFICATION", eventId: undefined, notificationId: "n-1" }));
    expect(publishes(u).at(-1)!.body[1]).toBe("rt:v1:note:att-1");
    await waitFor(() => got.length === 1, "notification");
    expect(got[0]).toMatchObject({ type: "PROCTOR_NOTIFICATION", notificationId: "n-1" });
  });
});

// =============================================================================================
// SSE over the Redis transport
// =============================================================================================
function reader(stream: ReadableStream<Uint8Array>) {
  const r = stream.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let done = false;
  void (async () => {
    for (;;) {
      const chunk = await r.read().catch(() => ({ done: true as const, value: undefined }));
      if (chunk.done) break;
      text += decoder.decode(chunk.value);
    }
    done = true;
  })();
  return { text: () => text, done: () => done, count: (needle: string) => text.split(needle).length - 1 };
}

describe("SSE stream over the Redis transport", () => {
  it("snapshot after subscribing; cross-instance events; a lost subscription sends a fresh SNAPSHOT; the client leaving releases the Redis subscription", async () => {
    const { u, a, b } = instances();
    const abort = new AbortController();
    const stream = createMonitoringStream({ assessmentId: "exam-1", transport: b.transport, signal: abort.signal, recheck: async () => true, heartbeatMs: 60_000, recheckMs: 60_000, maxLifetimeMs: 60_000 });
    const out = reader(stream);
    await waitFor(() => out.count("event: SNAPSHOT") === 1, "first snapshot");
    expect(u.rest.openSubscriptions(CHANNEL)).toBe(1); // subscribed before the snapshot was sent
    await a.transport.publish(ev());
    await waitFor(() => out.text().includes("event: PROCTORING_VIOLATION"), "event");
    u.rest.breakSubscriptions(CHANNEL);
    await waitFor(() => out.count("event: SNAPSHOT") === 2, "resync snapshot");
    abort.abort();
    await waitFor(() => out.done(), "stream closed");
    await waitFor(() => u.rest.openSubscriptions() === 0, "subscription released");
    expect(b.transport.channelCount()).toBe(0);
  });

  it("the maximum lifetime ends the stream and releases the subscription", async () => {
    const { u, b } = instances();
    const out = reader(createMonitoringStream({ assessmentId: "exam-1", transport: b.transport, recheck: async () => true, heartbeatMs: 60_000, recheckMs: 60_000, maxLifetimeMs: 60 }));
    await waitFor(() => out.done(), "lifetime");
    expect(out.count("event: SNAPSHOT")).toBe(1);
    await waitFor(() => u.rest.openSubscriptions() === 0, "subscription released");
  });

  it("revoked access ends the stream (REVOKED) and releases the subscription", async () => {
    const { u, b } = instances();
    const out = reader(createMonitoringStream({ assessmentId: "exam-1", transport: b.transport, recheck: async () => false, heartbeatMs: 60_000, recheckMs: 30, maxLifetimeMs: 60_000 }));
    await waitFor(() => out.done(), "revocation");
    expect(out.text()).toContain("event: REVOKED");
    await waitFor(() => u.rest.openSubscriptions() === 0, "subscription released");
  });

  it("the client leaving while the subscription is still being established releases it as soon as it is made", async () => {
    const { u, b } = instances();
    u.rest.subscribeFail.next = "unconfirmed"; // hangs until the 80 ms timeout, then retries succeed
    const abort = new AbortController();
    const out = reader(createMonitoringStream({ assessmentId: "exam-1", transport: b.transport, signal: abort.signal, recheck: async () => true, heartbeatMs: 60_000, recheckMs: 60_000, maxLifetimeMs: 60_000 }));
    await sleep(10);
    abort.abort();
    await waitFor(() => out.done(), "closed");
    await sleep(150);
    expect(u.rest.openSubscriptions()).toBe(0);
    expect(b.transport.channelCount()).toBe(0);
    expect(out.count("event: SNAPSHOT")).toBe(0);
  });

  it("Redis down: the stream still opens (snapshot, same-instance events); the page's polling covers other instances", async () => {
    const { u, b } = instances();
    u.rest.subscribeFail.always = "http500";
    const abort = new AbortController();
    const out = reader(createMonitoringStream({ assessmentId: "exam-1", transport: b.transport, signal: abort.signal, recheck: async () => true, heartbeatMs: 60_000, recheckMs: 60_000, maxLifetimeMs: 60_000 }));
    await waitFor(() => out.count("event: SNAPSHOT") === 1, "snapshot");
    await b.transport.publish(ev());
    await waitFor(() => out.text().includes("event: PROCTORING_VIOLATION"), "local event");
    abort.abort();
    await waitFor(() => out.done(), "closed");
  });
});

// =============================================================================================
// Publishing after commit, through the real publish.ts with REDIS_DRIVER=upstash
// =============================================================================================
vi.mock("@/server/db", () => ({ db: { $transaction: async (fn: (tx: object) => Promise<unknown>) => fn({}) } }));

describe("events are published to Redis only after the transaction commits", () => {
  async function setup() {
    vi.resetModules();
    vi.stubEnv("DATABASE_URL", testDatabaseUrl());
    vi.stubEnv("REDIS_DRIVER", "upstash");
    vi.stubEnv("UPSTASH_REDIS_REST_URL", FAKE_UPSTASH_URL);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", FAKE_UPSTASH_TOKEN);
    const u = upstashOverFakeRest();
    const publish = await import("@/server/realtime/publish");
    return { u, publish };
  }

  it("nothing is published while the transaction runs; once committed, it is", async () => {
    const { u, publish } = await setup();
    let duringWork = -1;
    await publish.transaction(async () => {
      publish.emitMonitoringEvent("ATTEMPT_LOCKED", "exam-1", "att-1");
      await sleep(20);
      duringWork = publishes(u).length;
    });
    expect(duringWork).toBe(0);
    await waitFor(() => publishes(u).length === 1, "publish after commit");
    const [, channel, message] = publishes(u)[0].body;
    expect(channel).toBe("rt:v1:mon:exam-1");
    expect(parseEnvelope(String(message))?.e).toMatchObject({ type: "ATTEMPT_LOCKED", assessmentId: "exam-1", attemptId: "att-1" });
  });

  it("a rolled-back transaction publishes nothing", async () => {
    const { u, publish } = await setup();
    await expect(
      publish.transaction(async () => {
        publish.emitMonitoringEvent("ATTEMPT_LOCKED", "exam-1", "att-1");
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    await sleep(30);
    expect(publishes(u)).toHaveLength(0);
  });

  it("a Redis outage never fails the committed work", async () => {
    const { u, publish } = await setup();
    u.rest.fail.always = "http500";
    await expect(publish.transaction(async () => (publish.emitMonitoringEvent("ATTEMPT_LOCKED", "exam-1", "att-1"), "done"))).resolves.toBe("done");
    await sleep(30);
  });
});
