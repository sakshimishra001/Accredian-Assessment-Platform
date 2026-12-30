import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { attemptsExhausted, NORMAL_JOB_POLICY, retryDelayMs, tickJobPolicy, type BackoffPolicy } from "./policy";
import { JobInterruptedError, PermanentJobError, type ClaimedJob, type ExpiredJob, type InterruptReason, type JobHandler, type JobStore, type RecoveryPlan } from "./types";

/*
 * Durable job runner (Task 3.3F, phase 1). Runs registered handlers for jobs claimed from the store.
 *
 * - Time: every due / lease decision is made by the store in SQL with database time. The runner only
 *   measures local durations (poll interval, renewal interval, shutdown grace) and never compares an
 *   application timestamp with a database one.
 * - Transactions: the runner opens none. Each store call is one short statement or transaction;
 *   handlers run outside them and open their own short transactions.
 * - Ownership: completion, retry, failure, release and renewal are all ownership-checked by the store.
 *   Once a renewal reports the lease lost, the runner interrupts the handler and writes nothing more.
 * - Attempts: counted when claimed. A handler failure, a crash or a lost lease keeps the count; a
 *   graceful release (shutdown, handler stopped at a safe point) gives the attempt back.
 * - Logs: event names, ids, type, attempt numbers, durations and error class names — never payloads
 *   or error messages (messages go to the job's lastError, shortened).
 */

export const RUNNER_DEFAULTS = {
  concurrency: 2,
  leaseMs: 60_000,
  renewEveryMs: 20_000,
  pollMs: 2_000,
  shutdownGraceMs: 8_000,
  recoverLimit: 20,
  /** Longest wait between passes after repeated failures (database unreachable). */
  maxErrorBackoffMs: 30_000,
} as const;

export const LEASE_EXPIRED_ERROR = "Lease expired before the job finished (worker crashed, stopped, or lost its lease).";

export type JobLogEntry = { evt: string; level?: "info" | "warn" | "error" } & Record<string, unknown>;

export interface JobRunnerOptions {
  store: JobStore;
  handlers: readonly JobHandler[];
  /** Identifies this process in leases and logs (default `<hostname>:<pid>`). */
  workerId?: string;
  concurrency?: number;
  leaseMs?: number;
  renewEveryMs?: number;
  pollMs?: number;
  shutdownGraceMs?: number;
  recoverLimit?: number;
  log?: (entry: JobLogEntry) => void;
  random?: () => number;
  /** A random token for each claim batch's lease owner. */
  token?: () => string;
  /** A monotonic clock in ms (local durations only). */
  monotonicNow?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type ActiveState = "running" | InterruptReason;

interface ActiveJob {
  job: ClaimedJob;
  /** Undefined only if the claim returned a type with no handler (never expected: claims filter by type). */
  handler: JobHandler | undefined;
  controller: AbortController;
  /** "running" until the runner interrupts it; after a lease problem the runner writes nothing more. */
  state: ActiveState;
  /** Monotonic time of the claim or the last successful renewal. */
  confirmedAt: number;
  done: Promise<void>;
}

export interface StopResult {
  /** Jobs that finished (any outcome) during the grace period. */
  settled: number;
  /** Jobs still running when the grace period ended: not written; their leases will expire. */
  abandoned: number;
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** One JSON line per event on stdout/stderr (the runner's default log; the worker uses it too). */
export function logJobEvent(entry: JobLogEntry) {
  const { level = "info", ...rest } = entry;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...rest });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/** An error's class name only — safe for logs. */
const errorName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

/** lastError text for a handler failure: class and message; the store shortens it. */
const failureText = (err: unknown) => (err instanceof Error ? `${err.name}: ${err.message}` : `Non-error thrown: ${typeof err}`);

export class JobRunner {
  readonly workerId: string;
  private readonly store: JobStore;
  private readonly handlers: ReadonlyMap<string, JobHandler>;
  private readonly types: readonly string[];
  private readonly concurrency: number;
  private readonly leaseMs: number;
  private readonly renewEveryMs: number;
  private readonly pollMs: number;
  private readonly shutdownGraceMs: number;
  private readonly recoverLimit: number;
  private readonly log: (entry: JobLogEntry) => void;
  private readonly random: () => number;
  private readonly token: () => string;
  private readonly mono: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  private readonly active = new Map<string, ActiveJob>();
  private pass: Promise<number> | null = null;
  private stopping = false;
  /** After stop() returns, late-settling handlers write nothing (the process is shutting down). */
  private closed = false;
  private loop: Promise<void> | null = null;
  private readonly loopWake = new AbortController();
  private renewTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options: JobRunnerOptions) {
    this.store = options.store;
    const map = new Map<string, JobHandler>();
    for (const h of options.handlers) {
      if (map.has(h.type)) throw new Error(`Two handlers for job type ${h.type}.`);
      if (h.retry.kind === "tick") tickJobPolicy(h.retry.periodMs); // validates the period
      map.set(h.type, h);
    }
    this.handlers = map;
    this.types = [...map.keys()];
    this.workerId = (options.workerId ?? `${hostname()}:${process.pid}`).slice(0, 120);
    this.concurrency = options.concurrency ?? RUNNER_DEFAULTS.concurrency;
    this.leaseMs = options.leaseMs ?? RUNNER_DEFAULTS.leaseMs;
    this.renewEveryMs = options.renewEveryMs ?? RUNNER_DEFAULTS.renewEveryMs;
    this.pollMs = options.pollMs ?? RUNNER_DEFAULTS.pollMs;
    this.shutdownGraceMs = options.shutdownGraceMs ?? RUNNER_DEFAULTS.shutdownGraceMs;
    this.recoverLimit = options.recoverLimit ?? RUNNER_DEFAULTS.recoverLimit;
    this.log = options.log ?? logJobEvent;
    this.random = options.random ?? Math.random;
    this.token = options.token ?? (() => randomBytes(12).toString("hex"));
    this.mono = options.monotonicNow ?? (() => performance.now());
    this.sleep = options.sleep ?? defaultSleep;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 100) throw new RangeError("concurrency must be 1–100.");
    if (!(this.renewEveryMs > 0 && this.renewEveryMs * 2 <= this.leaseMs)) throw new RangeError("renewEveryMs must be positive and at most half of leaseMs.");
    if (!(this.shutdownGraceMs >= 0 && this.shutdownGraceMs < this.leaseMs)) throw new RangeError("shutdownGraceMs must be shorter than leaseMs.");
  }

  /** Jobs this runner is executing now. */
  get activeCount(): number {
    return this.active.size;
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  /** The backoff policy for a job type (unknown types — e.g. recovered by this worker — use the normal one). */
  policyFor(type: string): BackoffPolicy {
    const handler = this.handlers.get(type);
    return handler?.retry.kind === "tick" ? tickJobPolicy(handler.retry.periodMs) : NORMAL_JOB_POLICY;
  }

  /** Start polling and renewing until stop(). */
  start(): void {
    if (this.loop || this.stopping) return;
    this.renewTimer = setInterval(() => void this.renewLeases(), this.renewEveryMs);
    this.loop = this.runLoop();
    this.log({ evt: "worker.started", workerId: this.workerId, types: this.types, concurrency: this.concurrency, leaseMs: this.leaseMs });
  }

  private async runLoop(): Promise<void> {
    let failures = 0;
    while (!this.stopping) {
      let wait: number;
      try {
        const free = this.concurrency - this.active.size;
        const claimed = await this.runOnce();
        failures = 0;
        // A full batch: there may be more due work — look again as soon as a slot frees up.
        wait = claimed > 0 && claimed === free ? 0 : this.pollMs * (0.8 + 0.4 * this.random());
      } catch (err) {
        failures++;
        wait = Math.min(RUNNER_DEFAULTS.maxErrorBackoffMs, this.pollMs * 2 ** failures);
        this.log({ evt: "worker.pass_failed", level: "error", workerId: this.workerId, errorName: errorName(err), failures });
      }
      if (wait === 0 && this.active.size >= this.concurrency) await Promise.race([...this.active.values()].map((a) => a.done));
      else if (wait > 0) await this.sleep(wait, this.loopWake.signal);
    }
  }

  /**
   * One pass: recover expired leases, then claim due jobs up to the free slots and start them.
   * Returns how many jobs were claimed. Concurrent calls share the pass in flight.
   */
  runOnce(): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    this.pass ??= this.doPass().finally(() => {
      this.pass = null;
    });
    return this.pass;
  }

  private async doPass(): Promise<number> {
    await this.recover();
    const free = this.concurrency - this.active.size;
    if (free <= 0 || this.stopping) return 0;
    const leaseOwner = `${this.workerId}#${this.token()}`;
    const jobs = await this.store.claimDue({ leaseOwner, types: this.types, limit: free, leaseMs: this.leaseMs });
    for (const job of jobs) {
      if (this.stopping) {
        // stop() began while the claim was in flight: nothing has run, so give the jobs straight back.
        await this.releaseUnstarted(job);
        continue;
      }
      this.begin(job);
    }
    return jobs.length;
  }

  /** Recover expired leases (any type, any worker). Failures are logged; claiming still proceeds. */
  async recover(): Promise<void> {
    const plan = (job: ExpiredJob): RecoveryPlan =>
      attemptsExhausted(job) ? { kind: "dead" } : { kind: "retry", delayMs: retryDelayMs(this.policyFor(job.type), job.attempts, this.random) };
    try {
      const recovered = await this.store.recoverExpired({ limit: this.recoverLimit, error: LEASE_EXPIRED_ERROR, plan });
      for (const job of recovered) {
        this.log({
          evt: job.outcome === "dead" ? "job.dead" : "job.recovered",
          level: job.outcome === "dead" ? "error" : "warn",
          workerId: this.workerId,
          jobId: job.id,
          type: job.type,
          attempt: job.attempts,
          maxAttempts: job.maxAttempts,
          cause: "lease_expired",
        });
      }
    } catch (err) {
      this.log({ evt: "worker.recover_failed", level: "error", workerId: this.workerId, errorName: errorName(err) });
    }
  }

  private async releaseUnstarted(job: ClaimedJob): Promise<void> {
    try {
      const ok = await this.store.release(job);
      this.log({ evt: ok ? "job.released" : "job.lease_lost", level: ok ? "info" : "warn", workerId: this.workerId, jobId: job.id, type: job.type, attempt: job.attempts, started: false });
    } catch (err) {
      this.log({ evt: "job.write_failed", level: "error", workerId: this.workerId, jobId: job.id, type: job.type, op: "release", errorName: errorName(err) });
    }
  }

  private begin(job: ClaimedJob): void {
    const handler = this.handlers.get(job.type);
    const controller = new AbortController();
    const active: ActiveJob = { job, handler, controller, state: "running", confirmedAt: this.mono(), done: Promise.resolve() };
    this.active.set(job.id, active);
    active.done = this.execute(active).finally(() => {
      this.active.delete(job.id);
    });
  }

  private interrupt(active: ActiveJob, reason: InterruptReason): void {
    if (active.state !== "running") return;
    // A shutdown keeps the job "running" (the runner may still record its outcome or release it);
    // a lease problem means this runner no longer owns it and must write nothing more.
    if (reason !== "shutdown") active.state = reason;
    if (!active.controller.signal.aborted) active.controller.abort(reason);
  }

  private async execute(active: ActiveJob): Promise<void> {
    const { job, handler, controller } = active;
    const base = { workerId: this.workerId, jobId: job.id, type: job.type, attempt: job.attempts, maxAttempts: job.maxAttempts };
    this.log({ evt: "job.claimed", ...base });
    const started = this.mono();

    // A job already over its limit (e.g. edited by hand) is never run.
    if (!handler || job.attempts > job.maxAttempts) {
      const reason = handler ? "Attempt limit already reached before this run." : `No handler for job type ${job.type}.`;
      await this.write(active, "fail", () => this.store.fail(job, { error: reason }), { evt: "job.dead", level: "error", ...base, cause: handler ? "attempt_limit" : "no_handler" });
      return;
    }

    let error: unknown = null;
    let failed = false;
    try {
      await handler.run({
        job,
        now: job.claimedAt,
        signal: controller.signal,
        throwIfInterrupted: () => {
          if (controller.signal.aborted) throw new JobInterruptedError(controller.signal.reason as InterruptReason);
        },
      });
    } catch (err) {
      failed = true;
      error = err;
    }
    const durationMs = Math.round(this.mono() - started);

    if (active.state !== "running") {
      // Lease lost or unconfirmed: another worker may own the job now. Record nothing.
      this.log({ evt: "job.result_discarded", level: "warn", ...base, durationMs, cause: active.state });
      return;
    }
    if (this.closed) {
      this.log({ evt: "job.abandoned", level: "warn", ...base, durationMs, cause: "settled_after_shutdown" });
      return;
    }

    if (!failed) {
      await this.write(active, "complete", () => this.store.complete(job), { evt: "job.succeeded", ...base, durationMs });
      return;
    }
    if (error instanceof JobInterruptedError && error.reason === "shutdown" && this.stopping) {
      // Stopped at a safe point during a controlled shutdown: give the attempt back.
      await this.write(active, "release", () => this.store.release(job), { evt: "job.released", ...base, durationMs, started: true });
      return;
    }
    const permanent = error instanceof PermanentJobError;
    if (permanent || attemptsExhausted(job)) {
      await this.write(active, "fail", () => this.store.fail(job, { error: failureText(error) }), {
        evt: "job.dead",
        level: "error",
        ...base,
        durationMs,
        errorName: errorName(error),
        cause: permanent ? "permanent_error" : "attempts_exhausted",
      });
      return;
    }
    const delayMs = retryDelayMs(this.policyFor(job.type), job.attempts, this.random);
    await this.write(active, "retry", () => this.store.retry(job, { delayMs, error: failureText(error) }), {
      evt: "job.retry",
      level: "warn",
      ...base,
      durationMs,
      delayMs,
      errorName: errorName(error),
    });
  }

  /** One ownership-checked write; false from the store means the lease was lost and nothing was written. */
  private async write(active: ActiveJob, op: string, run: () => Promise<boolean>, success: JobLogEntry): Promise<void> {
    const { job } = active;
    try {
      if (await run()) this.log(success);
      else this.log({ evt: "job.lease_lost", level: "warn", workerId: this.workerId, jobId: job.id, type: job.type, attempt: job.attempts, op });
    } catch (err) {
      // The database is unreachable or the write failed: the lease will expire and recovery retries
      // the job (the attempt stays counted).
      this.log({ evt: "job.write_failed", level: "error", workerId: this.workerId, jobId: job.id, type: job.type, attempt: job.attempts, op, errorName: errorName(err) });
    }
  }

  /**
   * Renew every running job's lease (database now + leaseMs). A renewal that matches nothing means the
   * lease is lost: the handler is interrupted and its result discarded. If no renewal has succeeded
   * for a whole lease length (database unreachable), the handler is interrupted too — the lease may
   * have expired, so the job may already be someone else's.
   */
  async renewLeases(): Promise<void> {
    await Promise.all(
      [...this.active.values()].map(async (active) => {
        if (active.state !== "running") return;
        try {
          if (await this.store.renewLease(active.job, this.leaseMs)) {
            active.confirmedAt = this.mono();
            return;
          }
          this.interrupt(active, "lease_lost");
          this.log({ evt: "job.lease_lost", level: "warn", workerId: this.workerId, jobId: active.job.id, type: active.job.type, attempt: active.job.attempts, op: "renew" });
          return;
        } catch (err) {
          this.log({ evt: "job.renew_failed", level: "warn", workerId: this.workerId, jobId: active.job.id, type: active.job.type, errorName: errorName(err) });
        }
        if (this.mono() - active.confirmedAt >= this.leaseMs) {
          this.interrupt(active, "lease_unconfirmed");
          this.log({ evt: "job.lease_unconfirmed", level: "warn", workerId: this.workerId, jobId: active.job.id, type: active.job.type, attempt: active.job.attempts });
        }
      }),
    );
  }

  /**
   * Graceful stop: claim nothing more, ask running handlers to stop at their next safe point, and wait
   * up to shutdownGraceMs. Leases keep being renewed meanwhile. Handlers that stopped at a safe point
   * are released (attempt given back); finished ones are recorded as usual; any still running when the
   * grace period ends are abandoned without a write — their leases expire and recovery counts the attempt.
   */
  async stop(): Promise<StopResult> {
    if (this.stopping) return { settled: 0, abandoned: this.active.size };
    this.stopping = true;
    this.loopWake.abort();
    this.log({ evt: "worker.stopping", workerId: this.workerId, active: this.active.size });
    const grace = new AbortController();
    const deadline = this.sleep(this.shutdownGraceMs, grace.signal);
    // A claim in flight finishes first (its jobs are released unstarted).
    await Promise.race([this.pass ?? Promise.resolve(0), deadline]).catch(() => 0);
    const running = [...this.active.values()];
    for (const a of running) this.interrupt(a, "shutdown");
    let settled = 0;
    await Promise.race([Promise.all(running.map((a) => a.done.then(() => settled++))), deadline]);
    const abandoned = this.active.size;
    this.closed = true;
    for (const a of this.active.values()) {
      this.log({ evt: "job.abandoned", level: "warn", workerId: this.workerId, jobId: a.job.id, type: a.job.type, attempt: a.job.attempts, cause: "shutdown_grace_exceeded" });
    }
    grace.abort();
    if (this.renewTimer) clearInterval(this.renewTimer);
    this.renewTimer = null;
    await Promise.race([this.loop ?? Promise.resolve(), this.sleep(0)]);
    this.log({ evt: "worker.stopped", workerId: this.workerId, settled, abandoned });
    return { settled, abandoned };
  }
}

/**
 * Stop the runner gracefully on the first SIGTERM or SIGINT, then call `onStopped` (disconnect the
 * database, exit). A second signal exits at once: leases then expire and recovery counts the attempt.
 * Returns a function that removes the listeners.
 */
export function installShutdownSignals(
  runner: Pick<JobRunner, "stop">,
  options: {
    onStopped: (result: StopResult) => void | Promise<void>;
    exit?: (code: number) => void;
    target?: Pick<NodeJS.Process, "on" | "off">;
    log?: (entry: JobLogEntry) => void;
  },
): () => void {
  const target = options.target ?? process;
  const exit = options.exit ?? ((code: number) => process.exit(code));
  const log = options.log ?? logJobEvent;
  let received = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (received) {
      log({ evt: "worker.forced_exit", level: "warn", signal });
      exit(1);
      return;
    }
    received = true;
    log({ evt: "worker.signal", signal });
    runner
      .stop()
      .then((result) => options.onStopped(result))
      .catch((err) => {
        log({ evt: "worker.stop_failed", level: "error", errorName: errorName(err) });
        exit(1);
      });
  };
  target.on("SIGTERM", onSignal);
  target.on("SIGINT", onSignal);
  return () => {
    target.off("SIGTERM", onSignal);
    target.off("SIGINT", onSignal);
  };
}
