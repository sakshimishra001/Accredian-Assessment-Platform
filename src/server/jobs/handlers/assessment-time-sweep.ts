import { ASSESSMENT_TIME_SWEEP } from "../scheduler";
import type { JobLogEntry } from "../runner";
import type { JobContext, JobHandler } from "../types";

/*
 * assessment.time_sweep: the automatic, page-visit-independent run of the time rules the request paths
 * already apply. It adds no rule of its own — it calls the same two service functions, in the same
 * order as the request paths do (e.g. services/assessment-pause.ts):
 *
 *   1. syncTimeBasedStatuses(now) — SCHEDULED → ACTIVE → ENDED moves that are due (a PAUSED assessment
 *      reaching its end has the pause credited to running attempts first);
 *   2. closeExpiredAttempts(now)  — every in-progress attempt past its effective deadline (extensions,
 *      pauses, window caps included) becomes AUTO_SUBMITTED with its answers kept.
 *
 * `now` is the database time at which this job was claimed (ctx.now). Both functions decide each
 * change again under a row lock or a conditional update, so running the sweep twice, concurrently
 * with request paths, or after a crash changes nothing that was already changed: it is idempotent.
 * Neither function ever ends a running attempt early ("End now" stays an administrator action).
 *
 * Interruption: the only safe point is between the two steps (no transaction is open there). A
 * shutdown during a step lets it finish; the runner's grace period covers that.
 */

export interface TimeSweepServices {
  syncTimeBasedStatuses(now: Date): Promise<number>;
  closeExpiredAttempts(now: Date): Promise<number>;
}

/** The application services, loaded on first use (they load the database client). */
async function applicationServices(): Promise<TimeSweepServices> {
  const [{ syncTimeBasedStatuses }, { closeExpiredAttempts }] = await Promise.all([import("../../services/assessments"), import("../../services/attempts")]);
  return { syncTimeBasedStatuses: (now) => syncTimeBasedStatuses(now), closeExpiredAttempts: (now) => closeExpiredAttempts(now) };
}

export interface TimeSweepHandlerOptions {
  /** For tests; default: the application's own service functions. */
  services?: () => Promise<TimeSweepServices>;
  log?: (entry: JobLogEntry) => void;
}

export function assessmentTimeSweepHandler(options: TimeSweepHandlerOptions = {}): JobHandler {
  const load = options.services ?? applicationServices;
  const log = options.log ?? (() => {});
  return {
    type: ASSESSMENT_TIME_SWEEP.type,
    retry: { kind: "tick", periodMs: ASSESSMENT_TIME_SWEEP.periodMs },
    async run(ctx: JobContext) {
      ctx.throwIfInterrupted();
      const services = await load();
      const assessmentsDue = await services.syncTimeBasedStatuses(ctx.now);
      ctx.throwIfInterrupted();
      const attemptsClosed = await services.closeExpiredAttempts(ctx.now);
      log({ evt: "assessment.time_sweep", jobId: ctx.job.id, now: ctx.now.toISOString(), assessmentsDue, attemptsClosed });
    },
  };
}
