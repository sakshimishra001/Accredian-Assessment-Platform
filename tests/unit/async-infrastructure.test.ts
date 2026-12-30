/**
 * Task 3.1a: the asynchronous infrastructure interfaces with their in-memory implementations —
 * RealtimeTransport (in-process bus), the SSE stream's asynchronous subscription, PresenceStore's
 * batched read and the AsyncCache. No Redis, no database.
 */
import { describe, expect, it, vi } from "vitest";
import { STREAM_SNAPSHOT, type MonitoringEvent } from "@/lib/proctoring/monitoring-events";
import { cached, createMemoryCache, type AsyncCache } from "@/server/cache";
import { createMonitoringBus, SubscriberLimitError, type MonitoringListener } from "@/server/realtime/bus";
import { createPresenceStore } from "@/server/realtime/presence";
import { createMonitoringStream } from "@/server/realtime/sse";
import { inProcessTransport, type RealtimeTransport } from "@/server/realtime/transport";

const event = (type: MonitoringEvent["type"], assessmentId = "exam-A", attemptId: string | null = "att-1"): MonitoringEvent => ({ type, assessmentId, attemptId, at: "2026-12-03T10:00:00.000Z" });

describe("in-process RealtimeTransport", () => {
  it("delivers to the topic's listeners before publish() settles (same timing as the bus)", async () => {
    const t = inProcessTransport(createMonitoringBus());
    const got: string[] = [];
    await t.subscribe("exam-A", (e) => got.push(`A:${e.type}`));
    await t.subscribe("exam-B", (e) => got.push(`B:${e.type}`));
    const p = t.publish(event("LEARNER_ONLINE"));
    expect(got).toEqual(["A:LEARNER_ONLINE"]); // already delivered, before awaiting
    await p;
  });

  it("unsubscribe stops delivery and is idempotent; subscriberCount is per topic", async () => {
    const t = inProcessTransport(createMonitoringBus());
    const got: string[] = [];
    const off = await t.subscribe("exam-A", (e) => got.push(e.type));
    await t.subscribe("exam-A", () => {});
    expect(t.subscriberCount("exam-A")).toBe(2);
    expect(t.subscriberCount("exam-B")).toBe(0);
    off();
    off();
    expect(t.subscriberCount("exam-A")).toBe(1);
    await t.publish(event("LEARNER_ONLINE"));
    expect(got).toEqual([]);
  });

  it("the per-topic limit rejects the subscription (SubscriberLimitError)", async () => {
    const t = inProcessTransport(createMonitoringBus({ maxPerAssessment: 1 }));
    await t.subscribe("exam-A", () => {});
    await expect(t.subscribe("exam-A", () => {})).rejects.toBeInstanceOf(SubscriberLimitError);
  });

  it("a failing listener never affects the others or the publisher", async () => {
    const t = inProcessTransport(createMonitoringBus());
    const got: string[] = [];
    await t.subscribe("exam-A", () => {
      throw new Error("broken connection");
    });
    await t.subscribe("exam-A", (e) => got.push(e.type));
    await expect(t.publish(event("LEARNER_ONLINE"))).resolves.toBeUndefined();
    expect(got).toEqual(["LEARNER_ONLINE"]);
  });
});

// ---------------------------------------------------------------------------------------------
// SSE with an asynchronous subscription (a transport whose subscribe() resolves when we say so).
// ---------------------------------------------------------------------------------------------

function deferredTransport() {
  const listeners = new Set<MonitoringListener>();
  const pending: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  let released = 0;
  const transport: RealtimeTransport = {
    async publish(e) {
      for (const l of listeners) l(e);
    },
    subscribe(_topic, listener) {
      return new Promise((resolve, reject) => {
        pending.push({
          resolve: () => {
            listeners.add(listener);
            resolve(() => {
              if (listeners.delete(listener)) released++;
            });
          },
          reject,
        });
      });
    },
    subscriberCount: () => listeners.size,
  };
  return { transport, pending, listeners, released: () => released };
}

const decoder = new TextDecoder();
async function readSome(reader: ReadableStreamDefaultReader<Uint8Array>, until: (text: string) => boolean) {
  let text = "";
  while (!until(text)) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  return text;
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("SSE stream with an asynchronous subscription", () => {
  it("sends retry first, the snapshot only once subscribed, then events", async () => {
    const d = deferredTransport();
    const reader = createMonitoringStream({ assessmentId: "exam-A", transport: d.transport, recheck: async () => true, now: () => new Date("2026-12-03T10:00:00Z") }).getReader();
    expect(await readSome(reader, (t) => t.includes("retry:"))).toBe("retry: 5000\n\n");
    await flush();
    expect(d.pending).toHaveLength(1); // subscribing, no snapshot yet
    d.pending[0].resolve();
    const snapshot = await readSome(reader, (t) => t.includes(STREAM_SNAPSHOT));
    expect(snapshot).toContain(`event: ${STREAM_SNAPSHOT}`);
    await d.transport.publish(event("LEARNER_ONLINE"));
    expect(await readSome(reader, (t) => t.includes("LEARNER_ONLINE"))).toContain("event: LEARNER_ONLINE");
    await reader.cancel();
    expect(d.listeners.size).toBe(0);
  });

  it("the client leaving while subscribing: the late subscription is released at once, nothing is sent", async () => {
    const d = deferredTransport();
    const abort = new AbortController();
    const reader = createMonitoringStream({ assessmentId: "exam-A", transport: d.transport, signal: abort.signal, recheck: async () => true }).getReader();
    await readSome(reader, (t) => t.includes("retry:"));
    await flush();
    abort.abort();
    d.pending[0].resolve();
    await flush();
    expect(d.listeners.size).toBe(0);
    expect(d.released()).toBe(1);
    expect(await reader.read()).toEqual({ done: true, value: undefined });
  });

  it("an already-aborted request never subscribes", async () => {
    const d = deferredTransport();
    const abort = new AbortController();
    abort.abort();
    const reader = createMonitoringStream({ assessmentId: "exam-A", transport: d.transport, signal: abort.signal, recheck: async () => true }).getReader();
    expect(await readSome(reader, () => false)).toBe("retry: 5000\n\n");
    expect(d.pending).toHaveLength(0);
  });

  it("a refused or failed subscription ends the stream (the client falls back to polling)", async () => {
    for (const err of [new SubscriberLimitError(), new Error("redis unavailable")]) {
      const d = deferredTransport();
      const reader = createMonitoringStream({ assessmentId: "exam-A", transport: d.transport, recheck: async () => true }).getReader();
      await readSome(reader, (t) => t.includes("retry:"));
      await flush();
      d.pending[0].reject(err);
      expect(await readSome(reader, () => false)).toBe(""); // ended, no snapshot
    }
  });
});

// ---------------------------------------------------------------------------------------------

describe("PresenceStore.getMany (batched read)", () => {
  it("returns the same presence as get() for each attempt seen; unseen attempts are absent", async () => {
    let t = 1_000_000;
    const store = createPresenceStore({ transport: inProcessTransport(createMonitoringBus()), clock: () => t });
    await store.heartbeat({ attemptId: "a1", assessmentId: "exam-A", learnerId: "l1", connectionId: "conn-0001" });
    t += 70_000; // a1 is now offline (60 s threshold)
    await store.heartbeat({ attemptId: "a2", assessmentId: "exam-A", learnerId: "l2", connectionId: "conn-0002" });
    const many = await store.getMany(["a1", "a2", "never"]);
    expect([...many.keys()]).toEqual(["a1", "a2"]);
    expect(many.get("a1")).toEqual(await store.get("a1"));
    expect(many.get("a2")).toEqual(await store.get("a2"));
    expect(many.get("a1")!.online).toBe(false);
    expect(many.get("a2")!.online).toBe(true);
    store.clear();
  });
});

describe("AsyncCache (in-memory)", () => {
  it("returns values until their TTL, then misses", async () => {
    let now = 0;
    const cache = createMemoryCache<{ n: number }>({ clock: () => now });
    await cache.set("k", { n: 1 }, 1000);
    expect(await cache.get("k")).toEqual({ n: 1 });
    now = 999;
    expect(await cache.get("k")).toEqual({ n: 1 });
    now = 1000;
    expect(await cache.get("k")).toBeUndefined();
    expect(cache.size()).toBe(0);
  });

  it("is bounded: the least recently written entries are evicted first", async () => {
    const cache = createMemoryCache<number>({ maxEntries: 2 });
    await cache.set("a", 1, 60_000);
    await cache.set("b", 2, 60_000);
    await cache.set("a", 3, 60_000); // rewritten: now the newest
    await cache.set("c", 4, 60_000);
    expect(await cache.get("b")).toBeUndefined();
    expect(await cache.get("a")).toBe(3);
    expect(await cache.get("c")).toBe(4);
  });

  it("cached(): a hit skips the loader; a miss loads once and stores", async () => {
    const cache = createMemoryCache<string>();
    const load = vi.fn(async () => "from-db");
    expect(await cached(cache, "k", 60_000, load)).toBe("from-db");
    expect(await cached(cache, "k", 60_000, load)).toBe("from-db");
    expect(load).toHaveBeenCalledOnce();
  });

  it("cached(): a failing cache never fails the request (falls back to the loader); loader errors pass through", async () => {
    const broken: AsyncCache<string> = {
      get: async () => Promise.reject(new Error("cache down")),
      set: async () => Promise.reject(new Error("cache down")),
      delete: async () => {},
    };
    expect(await cached(broken, "k", 60_000, async () => "from-db")).toBe("from-db");
    await expect(cached(createMemoryCache<string>(), "k", 60_000, async () => Promise.reject(new Error("db down")))).rejects.toThrow("db down");
  });
});
