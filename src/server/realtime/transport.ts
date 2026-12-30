import { getRedis } from "../redis";
import { logRedisFailure, redisEnabled } from "../redis/resilience";
import { learnerNotificationBus, learnerNotificationTopic, monitoringBus, monitoringTopic, type MonitoringBus, type MonitoringEvent, type MonitoringListener } from "./bus";
import { createRedisTransport } from "./redis-transport";

/*
 * How monitoring events travel between the code that publishes them (after a commit, publish.ts) and
 * the SSE streams that forward them (sse.ts). Asynchronous so a shared transport (Redis pub/sub,
 * Task 3.1d) can implement the same interface. Default: the in-process bus; with REDIS_DRIVER=upstash,
 * Redis pub/sub across instances (redis-transport.ts), local delivery included.
 *
 * - publish: best-effort — events only say "something changed" (ids, never learner data); a missed
 *   one is covered by the stream's snapshot and the dashboards' polling.
 * - subscribe: resolves to an idempotent `unsubscribe`, or rejects with SubscriberLimitError when the
 *   topic already has its maximum number of listeners on this server.
 * - subscriberCount: listeners on this server (the limits are per server in every implementation).
 * - onResync: called when events may have been missed (a shared transport lost its subscription and
 *   got it back); the subscriber reloads authoritative state. The in-process bus never misses any.
 */
export interface SubscribeOptions {
  onResync?: () => void;
}

export interface RealtimeTransport {
  publish(event: MonitoringEvent): Promise<void>;
  subscribe(topic: string, listener: MonitoringListener, opts?: SubscribeOptions): Promise<() => void>;
  subscriberCount(topic?: string): number;
}

/**
 * The in-process transport: the existing bus, unchanged. Publishing runs the listeners before the
 * returned promise settles (synchronously, as before), so delivery order and timing don't change.
 */
export function inProcessTransport(bus: MonitoringBus): RealtimeTransport {
  return {
    async publish(event) {
      bus.publish(event);
    },
    async subscribe(topic, listener) {
      return bus.subscribe(topic, listener);
    },
    subscriberCount: (topic) => bus.subscriberCount(topic),
  };
}

const g = globalThis as typeof globalThis & { __realtimeTransports?: Map<string, RealtimeTransport> };

/**
 * The transport for one bus: in-process (default), or Redis pub/sub when REDIS_DRIVER=upstash —
 * chosen on first use, so importing reads no configuration. If the Redis client can't be created,
 * the in-process transport is used (and logged): never worse than single-server.
 */
function selectedTransport(name: string, bus: MonitoringBus, topicOf: (e: MonitoringEvent) => string | null): RealtimeTransport {
  const local = inProcessTransport(bus);
  const active = (): RealtimeTransport => {
    if (!redisEnabled()) return local;
    const chosen = (g.__realtimeTransports ??= new Map());
    let t = chosen.get(name);
    if (!t) {
      try {
        t = createRedisTransport({ redis: getRedis(), bus, name, topicOf });
      } catch (err) {
        logRedisFailure("realtime", "connect", err, "in-process");
        t = local;
      }
      chosen.set(name, t);
    }
    return t;
  };
  return {
    publish: (event) => active().publish(event),
    subscribe: (topic, listener, opts) => active().subscribe(topic, listener, opts),
    subscriberCount: (topic) => active().subscriberCount(topic),
  };
}

/** Tests: choose again on next use. */
export function resetRealtimeTransportsForTests() {
  g.__realtimeTransports?.clear();
}

/** Proctor dashboards: one topic per assessment. */
export const monitoringTransport: RealtimeTransport = selectedTransport("mon", monitoringBus, monitoringTopic);
/** Learner exam pages: one topic per attempt, PROCTOR_NOTIFICATION events only. */
export const learnerNotificationTransport: RealtimeTransport = selectedTransport("note", learnerNotificationBus, learnerNotificationTopic);
