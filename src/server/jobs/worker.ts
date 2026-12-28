import { assessmentTimeSweepHandler } from "./handlers/assessment-time-sweep";
import { proctoringEvidencePurgeHandler } from "./handlers/proctoring-evidence-purge";
import { JobRunner, RUNNER_DEFAULTS, logJobEvent, type JobLogEntry, type JobRunnerOptions, type StopResult } from "./runner";
import { ASSESSMENT_TIME_SWEEP, PROCTORING_EVIDENCE_PURGE, RecurringScheduler, type RecurringJob } from "./scheduler";
import type { JobHandler, JobStore } from "./types";

/*
 * The background job worker: the recurring scheduler and the job runner in one process, separate from
 * the web server (scripts/job-worker.ts starts it). Only implemented handlers are registered, and only
 * recurring jobs that have a handler are scheduled.
 *
 * Shutdown (stop()): scheduling stops and nothing more is claimed at once; running handlers are asked
 * to stop at their next safe point and get the runner's grace period (RUNNER_DEFAULTS.shutdownGraceMs)
 * to finish. Finished jobs are recorded, jobs stopped at a safe point are released (attempt given
 * back), and anything still running after the grace period is left alone: its lease expires and any
 * worker's recovery retries it. Every write is checked against the claim, so a worker that lost its
 * lease never overwrites a newer claim's result.
 */

/** Recurring jobs the worker knows how to schedule (each needs a registered handler). */
export const RECURRING_JOBS: readonly Readonly<RecurringJob>[] = [ASSESSMENT_TIME_SWEEP, PROCTORING_EVIDENCE_PURGE];

/** Every implemented handler. Nothing else is registered: unknown types are never claimed. */
export function implementedHandlers(log: (entry: JobLogEntry) => void = logJobEvent): JobHandler[] {
  return [assessmentTimeSweepHandler({ log }), proctoringEvidencePurgeHandler({ log })];
}

/** The recurring jobs that have a handler (scheduling a type nobody runs would only pile up jobs). */
export function recurringJobsFor(handlers: readonly JobHandler[], recurring: readonly Readonly<RecurringJob>[] = RECURRING_JOBS): RecurringJob[] {
  const byType = new Map(handlers.map((h) => [h.type, h]));
  return recurring
    .filter((job) => byType.has(job.type))
    .map((job) => {
      const retry = byType.get(job.type)!.retry;
      if (retry.kind !== "tick" || retry.periodMs !== job.periodMs) throw new Error(`Handler for recurring job ${job.type} must be a tick with the same period.`);
      return { ...job };
    });
}

export interface JobWorkerOptions extends Omit<JobRunnerOptions, "store" | "handlers" | "log" | "sleep"> {
  store: JobStore;
  handlers?: readonly JobHandler[];
  recurring?: readonly Readonly<RecurringJob>[];
  checkEveryMs?: number;
  log?: (entry: JobLogEntry) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface IdleResult {
  /** Jobs claimed (and run) by this until-idle run. */
  claimed: number;
  /** Claim passes made. */
  passes: number;
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class JobWorker {
  readonly runner: JobRunner;
  readonly scheduler: RecurringScheduler;
  readonly types: readonly string[];
  private readonly log: (entry: JobLogEntry) => void;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly renewEveryMs: number;
  private stopped: Promise<StopResult> | null = null;

  constructor(options: JobWorkerOptions) {
    this.log = options.log ?? logJobEvent;
    this.sleep = options.sleep ?? realSleep;
    const handlers = options.handlers ?? implementedHandlers(this.log);
    if (handlers.length === 0) throw new Error("The job worker needs at least one handler.");
    // The runner ignores the worker-only options (recurring, checkEveryMs).
    this.runner = new JobRunner({ ...options, handlers, log: this.log });
    this.scheduler = new RecurringScheduler({
      store: options.store,
      jobs: recurringJobsFor(handlers, options.recurring),
      checkEveryMs: options.checkEveryMs,
      log: this.log,
      sleep: options.sleep,
    });
    this.types = handlers.map((h) => h.type);
    this.renewEveryMs = options.renewEveryMs ?? RUNNER_DEFAULTS.renewEveryMs;
  }

  get isStopping(): boolean {
    return this.stopped !== null;
  }

  /** Continuous operation: schedule and run until stop(). */
  start(): void {
    if (this.stopped) return;
    this.scheduler.start();
    this.runner.start();
  }

  /**
   * Controlled run for cron-style use and checks: one scheduling pass, then claim and run due jobs
   * until a pass claims nothing and nothing is running (or stop() is called). Leases are renewed
   * meanwhile. `maxPasses` bounds the run.
   */
  async runUntilIdle(options: { maxPasses?: number } = {}): Promise<IdleResult> {
    const maxPasses = options.maxPasses ?? 100;
    await this.scheduler.runOnce();
    const renew = setInterval(() => void this.runner.renewLeases(), this.renewEveryMs);
    let claimed = 0;
    let passes = 0;
    try {
      while (!this.stopped && passes < maxPasses) {
        passes++;
        const n = await this.runner.runOnce();
        claimed += n;
        while (this.runner.activeCount > 0 && !this.stopped) await this.sleep(50);
        if (n === 0) break;
      }
    } finally {
      clearInterval(renew);
    }
    this.log({ evt: "worker.idle", workerId: this.runner.workerId, claimed, passes });
    return { claimed, passes };
  }

  /** Stop scheduling and claiming now; let running jobs finish within the grace period. Idempotent. */
  stop(): Promise<StopResult> {
    this.stopped ??= (async () => {
      const scheduling = this.scheduler.stop();
      const running = this.runner.stop();
      await scheduling;
      return running;
    })();
    return this.stopped;
  }
}
