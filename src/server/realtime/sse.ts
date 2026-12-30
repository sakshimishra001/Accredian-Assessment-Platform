import { STREAM_REVOKED, STREAM_SNAPSHOT, type MonitoringEvent } from "@/lib/proctoring/monitoring-events";
import type { RealtimeTransport } from "./transport";

/*
 * A Server-Sent Events stream of one assessment's monitoring events for one proctor dashboard.
 *
 * - First a SNAPSHOT message: the client then reloads the authoritative state, which covers anything
 *   that changed between rendering its page and connecting.
 * - Then that assessment's events only (the subscription is keyed by the server-verified assessment).
 * - A comment line every `heartbeatMs`, so proxies and browsers don't drop an idle connection.
 * - Every `recheckMs` the viewer's access is checked again (session, role, assignment); when it no
 *   longer holds, a REVOKED message is sent and the stream ends.
 * - After `maxLifetimeMs` the stream ends on its own (before a hosting time limit would cut it); the
 *   browser's EventSource reconnects, which authorizes afresh.
 * Whatever ends it — the client leaving, revocation, the lifetime — the subscription and every timer
 * are released. Nothing about the request or session is kept beyond the `recheck` callback.
 * Subscribing is asynchronous (RealtimeTransport): the snapshot is sent only once the subscription is
 * in place, so nothing published between the two is missed; if the client leaves while subscribing,
 * the subscription is released as soon as it is made.
 * If the transport reports that events may have been missed (onResync: a shared transport lost and
 * regained its subscription), another SNAPSHOT is sent — the client reloads, as on connecting.
 */

export const SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream; charset=utf-8",
  // no-transform: proxies (and compression) must not buffer or alter the stream.
  "Cache-Control": "no-cache, no-store, no-transform",
  Connection: "keep-alive",
  // Nginx and similar proxies: don't buffer.
  "X-Accel-Buffering": "no",
};

export const SSE_DEFAULTS = { heartbeatMs: 25_000, recheckMs: 60_000, maxLifetimeMs: 270_000, retryMs: 5_000 };

export function createMonitoringStream(opts: {
  assessmentId: string;
  /** The topic to listen to (default: the assessment; a learner's notification stream: their attempt). */
  topic?: string;
  transport: RealtimeTransport;
  /** The request's abort signal: the client went away. */
  signal?: AbortSignal;
  /** Is the viewer still allowed to watch this assessment? */
  recheck: () => Promise<boolean>;
  heartbeatMs?: number;
  recheckMs?: number;
  maxLifetimeMs?: number;
  retryMs?: number;
  now?: () => Date;
}): ReadableStream<Uint8Array> {
  const o = { ...SSE_DEFAULTS, ...opts };
  const encoder = new TextEncoder();
  let cleanup: (() => void) | null = null;

  return new ReadableStream<Uint8Array>({
    async start(controller) {
      let closed = false;
      const timers: ReturnType<typeof setInterval>[] = [];
      let unsubscribe: (() => void) | null = null;

      const write = (text: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          close();
        }
      };
      const message = (event: string, data: unknown) => write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const snapshot = () => message(STREAM_SNAPSHOT, { assessmentId: o.assessmentId, at: (o.now?.() ?? new Date()).toISOString() });

      function close() {
        if (closed) return;
        closed = true;
        for (const t of timers) clearInterval(t);
        timers.length = 0;
        unsubscribe?.();
        unsubscribe = null;
        opts.signal?.removeEventListener("abort", close);
        try {
          controller.close();
        } catch {
          // Already closed by the client.
        }
      }
      cleanup = close;

      write(`retry: ${o.retryMs}\n\n`);
      // The client may leave while subscribing: close() then runs at once (no subscription yet).
      if (opts.signal?.aborted) {
        close();
        return;
      }
      opts.signal?.addEventListener("abort", close);
      try {
        const release = await o.transport.subscribe(
          o.topic ?? o.assessmentId,
          (e: MonitoringEvent) => {
            if (e.assessmentId === o.assessmentId) message(e.type, e);
          },
          { onResync: snapshot },
        );
        if (closed) {
          release();
          return;
        }
        unsubscribe = release;
      } catch {
        // Subscribing was refused (too many connections) or failed: end; the client falls back to polling.
        close();
        return;
      }
      snapshot();

      timers.push(setInterval(() => write(`: ping\n\n`), o.heartbeatMs));
      timers.push(
        setInterval(() => {
          o.recheck().then(
            (ok) => {
              if (ok) return;
              message(STREAM_REVOKED, {});
              close();
            },
            () => {
              // Can't confirm access (e.g. the database is unreachable): end; the client reconnects or polls.
              close();
            },
          );
        }, o.recheckMs),
      );
      // A one-off timer, kept with the others so close() clears it.
      timers.push(setTimeout(close, o.maxLifetimeMs) as unknown as ReturnType<typeof setInterval>);
    },
    cancel() {
      cleanup?.();
    },
  });
}
