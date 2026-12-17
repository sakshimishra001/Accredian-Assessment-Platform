import { randomUUID } from "node:crypto";
import { MONITORING_EVENT_TYPES, type MonitoringEvent } from "@/lib/proctoring/monitoring-events";
import { logRedisFailure } from "../redis/resilience";
import type { RedisClient, RedisSubscription } from "../redis/types";
import type { MonitoringBus } from "./bus";
import type { RealtimeTransport, SubscribeOptions } from "./transport";

/*
 * Realtime fan-out across server instances over Redis pub/sub (REDIS_DRIVER=upstash; Task 3.1d).
 * Built so an unreliable subscription can only ever degrade to today's single-server behaviour:
 *
 * - Local first. An event is delivered to this process's subscribers through the in-process bus at
 *   once (exactly as before), then PUBLISHed for the other instances. Its own echo from Redis is
 *   dropped by id. A Redis outage therefore never stops same-instance delivery, and never fails the
 *   publisher (best-effort; publish.ts only publishes after the transaction committed).
 * - One Redis subscription per topic per process, reference-counted: opened by the first SSE stream
 *   of a topic on this instance, closed when its last stream ends. Nothing is held while no stream
 *   is open, so on serverless nothing outlives the requests that need it.
 * - Pub/sub keeps no history, and a subscription can end at any time (Upstash REST: one long-lived
 *   HTTP request). Whenever events may have been missed — the subscription ended, failed, or could
 *   not be established and later was — every stream of that topic gets `onResync` (the SSE stream
 *   sends a fresh SNAPSHOT: the page reloads authoritative state from the database). Reconnects use
 *   backoff (0.5 s doubling to 30 s) while streams remain.
 * - Subscriptions are renewed before `maxSubscriptionMs` (make-before-break: the new one is confirmed
 *   before the old is closed, duplicates in the overlap are dropped by id), which bounds how long a
 *   silently broken connection could go unnoticed.
 * - Messages are an envelope {v, id, e}; `e` carries only the event's allow-listed fields and is
 *   validated on receipt (anything else is dropped). Events stay reload signals with identifiers —
 *   never answers, results or any learner data.
 */

export const REALTIME_MAX_SUBSCRIPTION_MS = 240_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 30_000;
const SEEN_IDS = 10_000;
const MAX_FIELD = 200;

type Envelope = { v: 1; id: string; e: MonitoringEvent };

const EVENT_TYPES: ReadonlySet<string> = new Set(MONITORING_EVENT_TYPES);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const shortString = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_FIELD;

/** The event as it goes over Redis: only the contract's fields, nothing else that might be attached. */
export function toWireEvent(e: MonitoringEvent): MonitoringEvent {
  const wire: MonitoringEvent = { type: e.type, assessmentId: e.assessmentId, attemptId: e.attemptId, at: e.at };
  if (e.evidenceId !== undefined) wire.evidenceId = e.evidenceId;
  if (e.evidenceType !== undefined) wire.evidenceType = e.evidenceType;
  if (e.notificationId !== undefined) wire.notificationId = e.notificationId;
  if (e.eventId !== undefined) wire.eventId = e.eventId;
  return wire;
}

/** A received message, validated and rebuilt from the allow-listed fields; null for anything else. */
export function parseEnvelope(raw: string): Envelope | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isObject(v) || v.v !== 1 || !shortString(v.id) || !isObject(v.e)) return null;
  const e = v.e;
  if (typeof e.type !== "string" || !EVENT_TYPES.has(e.type) || !shortString(e.assessmentId) || !shortString(e.at)) return null;
  if (e.attemptId !== null && !shortString(e.attemptId)) return null;
  const type = MONITORING_EVENT_TYPES.find((t) => t === e.type);
  if (!type) return null;
  const event: MonitoringEvent = { type, assessmentId: e.assessmentId, attemptId: e.attemptId, at: e.at };
  for (const field of ["evidenceId", "notificationId", "eventId"] as const) {
    const value = e[field];
    if (value === undefined) continue;
    if (!shortString(value)) return null;
    event[field] = value;
  }
  if (e.evidenceType !== undefined) {
    if (e.evidenceType !== "CAMERA" && e.evidenceType !== "SCREEN") return null;
    event.evidenceType = e.evidenceType;
  }
  return { v: 1, id: v.id, e: event };
}

type Channel = {
  topic: string;
  refs: number;
  resyncs: Set<() => void>;
  sub: RedisSubscription | null;
  connecting: Promise<boolean> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
  failures: number;
  /** Events may have been missed since the last confirmed subscription: resync once connected. */
  gap: boolean;
  closed: boolean;
};

export function createRedisTransport(opts: {
  redis: RedisClient;
  /** The local in-process bus (delivery to this server's subscribers, and their limits). */
  bus: MonitoringBus;
  /** Channel namespace, e.g. "mon" (proctor dashboards) or "note" (learner notifications). */
  name: string;
  /** The topic an event belongs to (must match the bus's own mapping); null: not fanned out. */
  topicOf: (event: MonitoringEvent) => string | null;
  maxSubscriptionMs?: number;
  backoffBaseMs?: number;
  backoffMaxMs?: number;
}) {
  const { redis, bus } = opts;
  const maxAge = opts.maxSubscriptionMs ?? REALTIME_MAX_SUBSCRIPTION_MS;
  const backoffBase = opts.backoffBaseMs ?? BACKOFF_BASE_MS;
  const backoffMax = opts.backoffMaxMs ?? BACKOFF_MAX_MS;
  const channels = new Map<string, Channel>();
  const seen = new Map<string, true>();

  const channelName = (topic: string) => `rt:v1:${opts.name}:${topic}`;
  const unref = (t: ReturnType<typeof setTimeout>) => {
    (t as { unref?: () => void }).unref?.();
    return t;
  };

  /** Remember an event id; false if it was already delivered here. */
  function firstTime(id: string) {
    if (seen.has(id)) return false;
    seen.set(id, true);
    if (seen.size > SEEN_IDS) {
      const oldest = seen.keys().next();
      if (!oldest.done) seen.delete(oldest.value);
    }
    return true;
  }

  function resync(ch: Channel) {
    for (const fn of [...ch.resyncs]) {
      try {
        fn();
      } catch {
        // A broken stream is cleaned up by its own disconnect handling.
      }
    }
  }

  function onMessage(ch: Channel, raw: string) {
    const envelope = parseEnvelope(raw);
    // Anything malformed, or for another topic, is ignored rather than trusted.
    if (!envelope || opts.topicOf(envelope.e) !== ch.topic) return;
    if (!firstTime(envelope.id)) return;
    bus.publish(envelope.e);
  }

  function scheduleRetry(ch: Channel) {
    if (ch.closed || ch.retryTimer) return;
    const delay = Math.min(backoffBase * 2 ** ch.failures, backoffMax);
    ch.failures++;
    ch.retryTimer = unref(
      setTimeout(() => {
        ch.retryTimer = null;
        void connect(ch);
      }, delay),
    );
  }

  function scheduleRenewal(ch: Channel, delay = maxAge) {
    if (ch.renewTimer) clearTimeout(ch.renewTimer);
    ch.renewTimer = unref(
      setTimeout(() => {
        ch.renewTimer = null;
        void connect(ch);
      }, delay),
    );
  }

  /** Make `sub` the channel's subscription (closing any previous one) and watch for its end. */
  function adopt(ch: Channel, sub: RedisSubscription) {
    const previous = ch.sub;
    ch.sub = sub;
    previous?.close();
    ch.failures = 0;
    scheduleRenewal(ch);
    void sub.ended.then(() => {
      if (ch.closed || ch.sub !== sub) return;
      ch.sub = null;
      ch.gap = true;
      logRedisFailure("realtime", "subscription-ended", new Error("ended"), "reconnect");
      scheduleRetry(ch);
    });
  }

  /**
   * Establish (or renew) the channel's subscription. Resolves to whether it is subscribed now; never
   * rejects. A failure with no subscription left means a gap (resync on recovery); a failed renewal
   * keeps the current subscription and tries again later.
   */
  function connect(ch: Channel): Promise<boolean> {
    if (ch.closed) return Promise.resolve(false);
    if (ch.connecting) return ch.connecting;
    const renewing = ch.sub !== null;
    ch.connecting = redis
      .subscribe(channelName(ch.topic), (raw) => onMessage(ch, raw))
      .then(
        (sub) => {
          if (ch.closed) {
            sub.close();
            return false;
          }
          adopt(ch, sub);
          if (ch.gap) {
            ch.gap = false;
            resync(ch);
          }
          return true;
        },
        (err: unknown) => {
          if (ch.closed) return false;
          if (renewing && ch.sub) {
            logRedisFailure("realtime", "renew", err, "keep-current");
            scheduleRenewal(ch, Math.min(backoffBase * 2 ** ch.failures++, backoffMax));
            return true;
          }
          ch.gap = true;
          logRedisFailure("realtime", "subscribe", err, "local-only");
          scheduleRetry(ch);
          return false;
        },
      )
      .finally(() => {
        ch.connecting = null;
      });
    return ch.connecting;
  }

  function teardown(ch: Channel) {
    ch.closed = true;
    if (ch.retryTimer) clearTimeout(ch.retryTimer);
    if (ch.renewTimer) clearTimeout(ch.renewTimer);
    ch.retryTimer = ch.renewTimer = null;
    ch.sub?.close();
    ch.sub = null;
    channels.delete(ch.topic);
  }

  const transport: RealtimeTransport = {
    async publish(event) {
      const topic = opts.topicOf(event);
      if (!topic) return;
      const id = randomUUID();
      firstTime(id);
      // This server's subscribers first, synchronously, exactly as the in-process transport does.
      bus.publish(event);
      try {
        await redis.publish(channelName(topic), JSON.stringify({ v: 1, id, e: toWireEvent(event) } satisfies Envelope));
      } catch (err) {
        // Other instances miss it; their dashboards' polling (and the next snapshot) cover it.
        logRedisFailure("realtime", "publish", err, "local-only");
      }
    },

    async subscribe(topic, listener, subOpts?: SubscribeOptions) {
      // Local delivery and the per-server limit, as before (throws SubscriberLimitError).
      const unsubscribeLocal = bus.subscribe(topic, listener);
      let ch = channels.get(topic);
      if (!ch) {
        ch = { topic, refs: 0, resyncs: new Set(), sub: null, connecting: null, retryTimer: null, renewTimer: null, failures: 0, gap: false, closed: false };
        channels.set(topic, ch);
      }
      const channel = ch;
      channel.refs++;
      const onResync = subOpts?.onResync;
      if (onResync) channel.resyncs.add(onResync);
      // Wait (bounded by the driver's subscribe timeout) so the caller's snapshot comes after the
      // subscription. If Redis is unavailable this resolves anyway: local delivery works, a retry
      // runs in the background, and the stream is resynced once it succeeds.
      if (!channel.sub) await connect(channel);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        unsubscribeLocal();
        if (onResync) channel.resyncs.delete(onResync);
        channel.refs--;
        if (channel.refs === 0) teardown(channel);
      };
    },

    subscriberCount: (topic) => bus.subscriberCount(topic),
  };

  return Object.assign(transport, {
    /** Topics with a Redis subscription (or one being established) on this process (tests, diagnostics). */
    channelCount: () => channels.size,
    isSubscribed: (topic: string) => channels.get(topic)?.sub != null,
  });
}
