import { NO_MONITORING, parseMonitoringStatus, sameStatus, type MonitoringStatus } from "@/lib/proctoring/monitoring-status";
import { PRESENCE_OFFLINE_AFTER_MS } from "@/lib/proctoring/presence";
import { logRedisFailure } from "../redis/resilience";
import type { RedisClient } from "../redis/types";
import type { Presence, PresenceStore } from "./presence";
import type { RealtimeTransport } from "./transport";

/*
 * Learner presence in Redis (REDIS_DRIVER=upstash), shared by every server instance. Same rules as
 * the in-memory store (presence.ts), with active presence and last-seen kept apart:
 *
 *   pr:v1:on:<attemptId>    ACTIVE presence: the current connection, last heartbeat, camera / face /
 *                           screen status. TTL 90 s from each heartbeat (heartbeats come every 20 s).
 *   pr:v1:seen:<attemptId>  LAST SEEN: last heartbeat and status. Kept 30 min after the learner goes
 *                           offline by timeout, i.e. 60 s + 30 min from the last heartbeat (as in memory).
 *
 * - Online = the active key exists AND its last heartbeat is within 60 s. Once the active key has
 *   expired nothing can show the learner online; between 60 and 90 s the key still exists but the
 *   learner is already offline (the threshold is computed when read).
 * - LEARNER_ONLINE when a learner comes (back) online: decided by the active key's previous value,
 *   replaced atomically (SET … GET), so concurrent heartbeats (two tabs, two instances) publish it once.
 * - PROCTORING_STATUS_CHANGED for a new status while online; LEARNER_OFFLINE when the CURRENT
 *   connection leaves (its active key is removed; a stale page's leave changes nothing).
 * - A heartbeat claiming another assessment or learner for an attempt changes nothing.
 * - No timer: going offline by timeout isn't pushed (no process sweeps Redis); it shows on the next
 *   read (dashboards refresh). Expiry is Redis TTL.
 *
 * Redis failures never fail a request: a heartbeat that can't be stored reports "not tracked"
 * (false), and reads report the learner as unknown (absent → shown offline, no last-seen time).
 */

/** Active presence lives this long after each heartbeat. */
export const PRESENCE_ACTIVE_TTL_MS = 90_000;
/** Last seen is kept this long after going offline (matches the in-memory PRESENCE_FORGET_AFTER_MS). */
const FORGET_AFTER_MS = 30 * 60_000;

type ActiveRecord = { assessmentId: string; learnerId: string; connectionId: string; lastSeenAt: number; status: MonitoringStatus };
type SeenRecord = { assessmentId: string; learnerId: string; lastSeenAt: number; status: MonitoringStatus };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (raw === null) return null;
  try {
    const v: unknown = JSON.parse(raw);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
}

/** A stored last-seen record, validated; null for anything else (missing, corrupt, another shape). */
export function parseSeenRecord(raw: string | null): SeenRecord | null {
  const v = parseJson(raw);
  if (!v) return null;
  const { assessmentId, learnerId, lastSeenAt } = v;
  const status = parseMonitoringStatus(v.status);
  if (typeof assessmentId !== "string" || typeof learnerId !== "string" || !status) return null;
  if (typeof lastSeenAt !== "number" || !Number.isFinite(lastSeenAt)) return null;
  return { assessmentId, learnerId, lastSeenAt, status };
}

/** A stored active-presence record, validated; null for anything else. */
export function parseActiveRecord(raw: string | null): ActiveRecord | null {
  const seen = parseSeenRecord(raw);
  const connectionId = parseJson(raw)?.connectionId;
  if (!seen || typeof connectionId !== "string") return null;
  return { ...seen, connectionId };
}

export function createRedisPresenceStore(opts: {
  redis: RedisClient;
  transport: RealtimeTransport;
  offlineAfterMs?: number;
  forgetAfterMs?: number;
  activeTtlMs?: number;
  clock?: () => number;
}): PresenceStore {
  const offlineAfter = opts.offlineAfterMs ?? PRESENCE_OFFLINE_AFTER_MS;
  const forgetAfter = opts.forgetAfterMs ?? FORGET_AFTER_MS;
  const activeTtl = opts.activeTtlMs ?? PRESENCE_ACTIVE_TTL_MS;
  const clock = opts.clock ?? Date.now;
  const { redis } = opts;

  const activeKey = (attemptId: string) => `pr:v1:on:${attemptId}`;
  const seenKey = (attemptId: string) => `pr:v1:seen:${attemptId}`;
  /** Last seen is kept while now − lastSeen ≤ offline + forget, as in memory (Redis expires at the TTL, hence + 1). */
  const seenTtl = offlineAfter + forgetAfter + 1;
  const fresh = (r: { lastSeenAt: number }, now: number) => now - r.lastSeenAt <= offlineAfter;

  /** What a reader sees: online only from a live active key; otherwise last seen (offline). */
  function shown(active: ActiveRecord | null, seen: SeenRecord | null, now: number): Presence | null {
    if (active) return { online: fresh(active, now), lastSeenAt: new Date(active.lastSeenAt), status: active.status };
    if (seen) return { online: false, lastSeenAt: new Date(seen.lastSeenAt), status: seen.status };
    return null;
  }

  function publish(type: "LEARNER_ONLINE" | "LEARNER_OFFLINE" | "PROCTORING_STATUS_CHANGED", attemptId: string, assessmentId: string, now: number) {
    // Best-effort, as in memory: dashboards also poll.
    opts.transport.publish({ type, assessmentId, attemptId, at: new Date(now).toISOString() }).catch(() => {});
  }

  return {
    async heartbeat(r, status) {
      const now = clock();
      try {
        const [activeRaw, seenRaw] = await redis.mget([activeKey(r.attemptId), seenKey(r.attemptId)]);
        const known = parseActiveRecord(activeRaw ?? null) ?? parseSeenRecord(seenRaw ?? null);
        // An attempt never changes assessment or learner; a mismatch is ignored rather than trusted.
        if (known && (known.assessmentId !== r.assessmentId || known.learnerId !== r.learnerId)) return false;
        const next: ActiveRecord = {
          assessmentId: r.assessmentId,
          learnerId: r.learnerId,
          connectionId: r.connectionId,
          lastSeenAt: now,
          status: status ?? known?.status ?? NO_MONITORING,
        };
        // The active value this write replaced decides the event — atomic across concurrent heartbeats.
        const before = parseActiveRecord(await redis.setReturningPrevious(activeKey(r.attemptId), JSON.stringify(next), { pxMs: activeTtl }));
        const wasOnline = !!before && fresh(before, now);
        if (!wasOnline) publish("LEARNER_ONLINE", r.attemptId, r.assessmentId, now);
        // Coming online already makes dashboards reload; otherwise say the state changed.
        else if (status && !sameStatus(status, before.status)) publish("PROCTORING_STATUS_CHANGED", r.attemptId, r.assessmentId, now);
        const seen: SeenRecord = { assessmentId: next.assessmentId, learnerId: next.learnerId, lastSeenAt: now, status: next.status };
        try {
          await redis.set(seenKey(r.attemptId), JSON.stringify(seen), { pxMs: seenTtl });
        } catch (err) {
          // The learner is tracked as online; only the 30-min last-seen copy is older.
          logRedisFailure("presence", "heartbeat-seen", err, "last-seen-older");
        }
        return true;
      } catch (err) {
        logRedisFailure("presence", "heartbeat", err, "not-tracked");
        return false;
      }
    },

    async leave(attemptId, connectionId) {
      const now = clock();
      try {
        const active = parseActiveRecord(await redis.get(activeKey(attemptId)));
        // Only the current connection may say the learner left; last seen stays as it is.
        if (!active || active.connectionId !== connectionId) return;
        await redis.del(activeKey(attemptId));
        publish("LEARNER_OFFLINE", attemptId, active.assessmentId, now);
      } catch (err) {
        logRedisFailure("presence", "leave", err, "offline-by-timeout");
      }
    },

    async forget(attemptId) {
      try {
        await redis.del(activeKey(attemptId), seenKey(attemptId));
      } catch (err) {
        // Both keys expire on their own; an ended attempt is never shown online (services/presence.ts).
        logRedisFailure("presence", "forget", err, "expires-by-ttl");
      }
    },

    async get(attemptId) {
      try {
        const [activeRaw, seenRaw] = await redis.mget([activeKey(attemptId), seenKey(attemptId)]);
        return shown(parseActiveRecord(activeRaw ?? null), parseSeenRecord(seenRaw ?? null), clock());
      } catch (err) {
        logRedisFailure("presence", "get", err, "unknown");
        return null;
      }
    },

    async getMany(attemptIds) {
      const found = new Map<string, Presence>();
      if (attemptIds.length === 0) return found;
      try {
        const now = clock();
        // One request for every attempt: [on₁, seen₁, on₂, seen₂, …].
        const values = await redis.mget(attemptIds.flatMap((id) => [activeKey(id), seenKey(id)]));
        attemptIds.forEach((id, i) => {
          const p = shown(parseActiveRecord(values[2 * i] ?? null), parseSeenRecord(values[2 * i + 1] ?? null), now);
          if (p) found.set(id, p);
        });
      } catch (err) {
        logRedisFailure("presence", "getMany", err, "unknown");
      }
      return found;
    },
  };
}
