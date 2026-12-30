import { PROCTORING_EVIDENCE_PURGE } from "../scheduler";
import type { JobLogEntry } from "../runner";
import type { JobContext, JobHandler } from "../types";

/*
 * proctoring.evidence_purge (WP7): every 15 minutes, delete proctoring snapshots of attempts that
 * ended at least EVIDENCE_RETENTION_HOURS (default 24) ago — image first, then row — through
 * services/proctoring-evidence.ts. Idempotent: a second run, a concurrent run or a run after a crash
 * finds only what is still there. `now` is the database time of the claim (ctx.now), so every worker
 * agrees on the cut-off. A shutdown stops it between snapshots; the next run continues.
 */

export interface EvidencePurgeServices {
  purge(now: Date, shouldStop: () => boolean): Promise<{ deleted: number; failed: number; stoppedEarly: boolean }>;
}

async function applicationServices(): Promise<EvidencePurgeServices> {
  const [{ purgeExpiredEvidence }, { env }] = await Promise.all([import("../../services/proctoring-evidence"), import("../../env")]);
  const hours = env().EVIDENCE_RETENTION_HOURS;
  return { purge: (now, shouldStop) => purgeExpiredEvidence(now, hours, { shouldStop }) };
}

export interface EvidencePurgeHandlerOptions {
  services?: () => Promise<EvidencePurgeServices>;
  log?: (entry: JobLogEntry) => void;
}

export function proctoringEvidencePurgeHandler(options: EvidencePurgeHandlerOptions = {}): JobHandler {
  const load = options.services ?? applicationServices;
  const log = options.log ?? (() => {});
  return {
    type: PROCTORING_EVIDENCE_PURGE.type,
    retry: { kind: "tick", periodMs: PROCTORING_EVIDENCE_PURGE.periodMs },
    async run(ctx: JobContext) {
      ctx.throwIfInterrupted();
      const services = await load();
      const r = await services.purge(ctx.now, () => ctx.signal.aborted);
      // Stopped early (shutdown): record what was done; the next run continues from the remaining snapshots.
      log({ evt: "proctoring.evidence_purge", jobId: ctx.job.id, now: ctx.now.toISOString(), deleted: r.deleted, failed: r.failed, stoppedEarly: r.stoppedEarly });
    },
  };
}
