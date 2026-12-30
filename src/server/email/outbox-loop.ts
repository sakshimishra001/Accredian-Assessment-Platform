import type { JobLogEntry, StopResult } from "../jobs/runner";
import type { DeliveryRun } from "./outbox";

/**
 * The outbox worker's processing loop (scripts/outbox-worker.ts), stoppable for a graceful shutdown.
 * Mirrors the jobs runner's stop(): the first stop request claims nothing more, wakes the loop out
 * of its sleep and tells the running pass (through its AbortSignal) to start no further email. The
 * email already being sent is never interrupted: the pass may take up to `graceMs` to finish it and
 * hand the rest back. stop() reports { settled, abandoned } like JobRunner.stop(), so the jobs
 * worker's installShutdownSignals() drives it unchanged.
 */

export const OUTBOX_SHUTDOWN_GRACE_MS = 8_000;

export interface OutboxLoopOptions {
  /** One delivery pass; must check `signal` before starting each email (deliverPendingEmails does). */
  pass: (signal: AbortSignal) => Promise<DeliveryRun>;
  pollMs: number;
  graceMs?: number;
  log?: (entry: JobLogEntry) => void;
  /** Injectable for tests; must resolve early when `signal` aborts. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

function errorName(err: unknown): string {
  return err instanceof Error ? err.name : typeof err;
}

export class OutboxLoop {
  private readonly graceMs: number;
  private readonly log: (entry: JobLogEntry) => void;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private stopping = false;
  /** The running pass (settles, never rejects) and the controller that asks it to stop. */
  private current: { done: Promise<void>; abort: AbortController } | null = null;
  private readonly wake = new AbortController();
  private loop: Promise<void> | null = null;

  constructor(private readonly options: OutboxLoopOptions) {
    this.graceMs = options.graceMs ?? OUTBOX_SHUTDOWN_GRACE_MS;
    this.log = options.log ?? (() => {});
    this.sleep = options.sleep ?? abortableSleep;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /** Run one pass (unless stopping); a pass error is thrown to the caller. */
  runOnce(): Promise<DeliveryRun | null> {
    if (this.stopping) return Promise.resolve(null);
    return this.track();
  }

  /** Poll until stop(): a pass, then `pollMs` of (interruptible) sleep. Pass errors are logged. */
  start(): Promise<void> {
    this.loop ??= (async () => {
      while (!this.stopping) {
        try {
          await this.track();
        } catch (err) {
          this.log({ evt: "outbox.pass_failed", level: "error", errorName: errorName(err), message: err instanceof Error ? err.message : String(err) });
        }
        if (this.stopping) break;
        await this.sleep(this.options.pollMs, this.wake.signal);
      }
    })();
    return this.loop;
  }

  private track(): Promise<DeliveryRun> {
    const abort = new AbortController();
    const run = this.options.pass(abort.signal);
    const current = {
      abort,
      done: run.then(
        (r) => {
          if (r.claimed) this.log({ evt: "outbox.pass", ...r });
        },
        () => {},
      ),
    };
    this.current = current;
    void current.done.then(() => {
      if (this.current === current) this.current = null;
    });
    return run;
  }

  /**
   * Stop claiming at once, let the running pass finish its current email within the grace period,
   * then report. Safe to call more than once (later calls report the state without waiting).
   */
  async stop(): Promise<StopResult> {
    if (this.stopping) return { settled: 0, abandoned: this.current ? 1 : 0 };
    this.stopping = true;
    this.wake.abort();
    const running = this.current;
    this.log({ evt: "worker.stopping", worker: "outbox", active: running ? 1 : 0 });
    if (!running) {
      this.log({ evt: "worker.stopped", worker: "outbox", settled: 0, abandoned: 0 });
      return { settled: 0, abandoned: 0 };
    }
    running.abort.abort();
    const grace = new AbortController();
    const outcome = await Promise.race([running.done.then(() => "settled" as const), this.sleep(this.graceMs, grace.signal).then(() => "timeout" as const)]);
    grace.abort();
    const result = outcome === "settled" ? { settled: 1, abandoned: 0 } : { settled: 0, abandoned: 1 };
    if (result.abandoned) {
      // The email in flight was not recorded; its row (and any not yet handed back) stays SENDING
      // until the lease passes, then is claimed again — possibly sent twice (at-least-once).
      this.log({ evt: "outbox.pass_abandoned", level: "warn", cause: "shutdown_grace_exceeded", graceMs: this.graceMs });
    }
    this.log({ evt: "worker.stopped", worker: "outbox", ...result });
    return result;
  }
}
