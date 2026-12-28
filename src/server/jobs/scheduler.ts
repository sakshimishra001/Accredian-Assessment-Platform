import { tickJobPolicy } from "./policy";
import type { JobLogEntry } from "./runner";
import type { JobStore } from "./types";

/*
 * Recurring job scheduler (Task 3.3 phase 2). Records one job per period "slot" for each recurring
 * job type; the JobRunner runs them. No handler code runs here.
 *
 * - Time: the slot comes from the database clock (store.now()), never from this process's clock, so
 *   every scheduler instance agrees on the slot whatever its own clock says.
 * - One job per slot: the dedupe key names the type and the slot's start (UTC). Several schedulers —
 *   several worker processes, or one checking more often than the period — record it once
 *   (store.ensureScheduled).
 * - No backlog: while a job of the type is unfinished (PENDING or RUNNING, including one waiting for
 *   a retry) nothing new is recorded. Finished jobs (SUCCEEDED or DEAD) never block. Slots missed
 *   while no scheduler ran are not made up: the next job covers everything due, so each recurring
 *   handler must be idempotent and work from the state it reads.
 * - Failures: a database error in one pass is logged (error class only) and the pass reports
 *   "failed"; the next pass tries again. Nothing is reported as scheduled unless the store said so.
 *
 * Known, accepted race: the unfinished check and the insert are separate statements. Two schedulers
 * whose passes straddle a slot boundary can both find nothing unfinished and record the two
 * neighbouring slots' jobs — at most one extra job, which the idempotent handler absorbs. Within one
 * slot the dedupe key prevents duplicates entirely.
 */

/** The automatic assessment-time job (handler: jobs/handlers/assessment-time-sweep.ts). */
export const ASSESSMENT_TIME_SWEEP_TYPE = "assessment.time_sweep";

/** How often the time sweep is scheduled. A named constant: no environment setting (yet). */
export const ASSESSMENT_TIME_SWEEP_PERIOD_MS = 30_000;

/** A job type recorded once per period. */
export interface RecurringJob {
  type: string;
  /** Slot length: whole milliseconds, 1 s to 1 h. */
  periodMs: number;
  /** Stored on each recorded job (the runner obeys the row's value). */
  maxAttempts: number;
}

export const ASSESSMENT_TIME_SWEEP: Readonly<RecurringJob> = {
  type: ASSESSMENT_TIME_SWEEP_TYPE,
  periodMs: ASSESSMENT_TIME_SWEEP_PERIOD_MS,
  maxAttempts: tickJobPolicy(ASSESSMENT_TIME_SWEEP_PERIOD_MS).maxAttempts,
};

/** Proctoring snapshot retention (handler: jobs/handlers/proctoring-evidence-purge.ts), every 15 minutes. */
export const PROCTORING_EVIDENCE_PURGE_TYPE = "proctoring.evidence_purge";
export const PROCTORING_EVIDENCE_PURGE_PERIOD_MS = 15 * 60_000;

export const PROCTORING_EVIDENCE_PURGE: Readonly<RecurringJob> = {
  type: PROCTORING_EVIDENCE_PURGE_TYPE,
  periodMs: PROCTORING_EVIDENCE_PURGE_PERIOD_MS,
  maxAttempts: tickJobPolicy(PROCTORING_EVIDENCE_PURGE_PERIOD_MS).maxAttempts,
};

const MIN_PERIOD_MS = 1_000;
const MAX_PERIOD_MS = 3_600_000;

function checkedPeriod(periodMs: number): number {
  if (!Number.isInteger(periodMs) || periodMs < MIN_PERIOD_MS || periodMs > MAX_PERIOD_MS) {
    throw new RangeError(`A recurring job period must be a whole number of milliseconds from ${MIN_PERIOD_MS} to ${MAX_PERIOD_MS}.`);
  }
  return periodMs;
}

/**
 * The start of the slot containing `dbNow`: slots are aligned to the Unix epoch (UTC), so a 30 s
 * period gives :00 and :30 of every minute. A time exactly on a boundary starts the new slot.
 */
export function slotStart(dbNow: Date, periodMs: number): Date {
  const ms = dbNow.getTime();
  if (!Number.isFinite(ms)) throw new RangeError("slotStart needs a valid time.");
  const period = checkedPeriod(periodMs);
  return new Date(Math.floor(ms / period) * period);
}

/** The dedupe key of a type's slot, e.g. `assessment.time_sweep:2026-12-09T10:00:30.000Z`. */
export function slotDedupeKey(type: string, slot: Date): string {
  return `${type}:${slot.toISOString()}`;
}

export type ScheduleOutcome =
  /** This call recorded the slot's job. */
  | { status: "created"; type: string; dedupeKey: string }
  /** The slot's job already existed (another scheduler, or an earlier pass, recorded it). */
  | { status: "exists"; type: string; dedupeKey: string }
  /** A job of the type is still PENDING or RUNNING: nothing recorded (no backlog). */
  | { status: "skipped_unfinished"; type: string; dedupeKey: string };

/**
 * One scheduling decision for one recurring job, from database time. Throws on any database error —
 * the caller decides what a failure means (the RecurringScheduler logs it and tries next pass).
 */
export async function scheduleRecurringJob(store: JobStore, job: RecurringJob): Promise<ScheduleOutcome> {
  const dedupeKey = slotDedupeKey(job.type, slotStart(await store.now(), job.periodMs));
  if (await store.hasUnfinished(job.type)) return { status: "skipped_unfinished", type: job.type, dedupeKey };
  const { created } = await store.ensureScheduled({ type: job.type, dedupeKey, maxAttempts: job.maxAttempts });
  return { status: created ? "created" : "exists", type: job.type, dedupeKey };
}

export type PassResult = ScheduleOutcome | { status: "failed"; type: string; error: string };

export const SCHEDULER_DEFAULTS = {
  /**
   * How often a pass runs. Shorter than the period so a new slot is picked up within a few seconds
   * of its start (each pass costs two or three short reads/writes; repeats within a slot are no-ops).
   */
  checkEveryMs: 5_000,
} as const;

export interface RecurringSchedulerOptions {
  store: JobStore;
  jobs: readonly RecurringJob[];
  checkEveryMs?: number;
  log?: (entry: JobLogEntry) => void;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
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

function defaultLog(entry: JobLogEntry) {
  const { level = "info", ...rest } = entry;
  const line = JSON.stringify({ ts: new Date().toISOString(), level, ...rest });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.log(line);
}

/** An error's class name only — safe for logs (messages can carry SQL, values or connection details). */
const errorName = (err: unknown) => (err instanceof Error ? err.name : typeof err);

/** Runs a scheduling pass every `checkEveryMs` until stop(). Started by the job worker (jobs/worker.ts). */
export class RecurringScheduler {
  private readonly store: JobStore;
  private readonly jobs: readonly RecurringJob[];
  private readonly checkEveryMs: number;
  private readonly log: (entry: JobLogEntry) => void;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private loop: Promise<void> | null = null;
  private readonly wake = new AbortController();

  constructor(options: RecurringSchedulerOptions) {
    const seen = new Set<string>();
    for (const job of options.jobs) {
      checkedPeriod(job.periodMs);
      if (seen.has(job.type)) throw new Error(`Recurring job type ${job.type} is listed twice.`);
      seen.add(job.type);
    }
    this.store = options.store;
    this.jobs = options.jobs;
    this.checkEveryMs = options.checkEveryMs ?? SCHEDULER_DEFAULTS.checkEveryMs;
    if (!Number.isInteger(this.checkEveryMs) || this.checkEveryMs < 100) throw new RangeError("checkEveryMs must be a whole number of at least 100 ms.");
    this.log = options.log ?? defaultLog;
    this.sleep = options.sleep ?? defaultSleep;
  }

  /**
   * One pass over every recurring job. A failure for one job is logged and reported as "failed" for
   * it; the other jobs are still scheduled, and the next pass retries the failed one.
   */
  async runOnce(): Promise<PassResult[]> {
    const results: PassResult[] = [];
    for (const job of this.jobs) {
      try {
        const outcome = await scheduleRecurringJob(this.store, job);
        if (outcome.status === "created") this.log({ evt: "job_scheduled", type: outcome.type, dedupeKey: outcome.dedupeKey });
        results.push(outcome);
      } catch (err) {
        const error = errorName(err);
        this.log({ evt: "job_schedule_failed", level: "warn", type: job.type, error });
        results.push({ status: "failed", type: job.type, error });
      }
    }
    return results;
  }

  /** Pass now, then every checkEveryMs until stop(). */
  start(): void {
    if (this.loop || this.wake.signal.aborted) return;
    this.loop = (async () => {
      while (!this.wake.signal.aborted) {
        await this.runOnce();
        await this.sleep(this.checkEveryMs, this.wake.signal);
      }
    })();
  }

  /** Stop after the pass in progress (if any). Idempotent. */
  async stop(): Promise<void> {
    this.wake.abort();
    await this.loop;
  }
}
