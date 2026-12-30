/*
 * Health checks for load balancers and orchestrators (src/app/api/health/*).
 *
 * - Liveness (/api/health/live): the web process is running and answering. No dependency is checked,
 *   so a database outage never makes an orchestrator restart healthy web processes.
 * - Readiness (/api/health/ready): the app can serve requests — its required dependency, the
 *   database, answers a trivial query within a short timeout.
 *
 * Responses carry a status word only: never connection details, error messages, stack traces or
 * versions. A failure is logged server-side with the error's class name only. Neither check covers
 * the background job worker (a separate process with its own exit codes and logs).
 */

export const READINESS_TIMEOUT_MS = 3_000;

export type ReadinessResult = { ready: true } | { ready: false; reason: "database_unavailable" | "database_timeout" };

const NO_STORE = { "Cache-Control": "no-store, max-age=0" } as const;

export function livenessResponse(): Response {
  return Response.json({ status: "ok" }, { headers: NO_STORE });
}

/** Run `probe` (the database round trip) with a timeout. Never throws. */
export async function checkReadiness(
  probe: () => Promise<unknown>,
  options: { timeoutMs?: number; log?: (line: string) => void } = {},
): Promise<ReadinessResult> {
  const timeoutMs = options.timeoutMs ?? READINESS_TIMEOUT_MS;
  const log = options.log ?? ((line: string) => console.warn(line));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const outcome = await Promise.race([probe().then(() => "ok" as const), timeout]);
    if (outcome === "ok") return { ready: true };
    log(JSON.stringify({ evt: "health.not_ready", reason: "database_timeout", timeoutMs }));
    return { ready: false, reason: "database_timeout" };
  } catch (err) {
    log(JSON.stringify({ evt: "health.not_ready", reason: "database_unavailable", errorName: err instanceof Error ? err.name : typeof err }));
    return { ready: false, reason: "database_unavailable" };
  } finally {
    clearTimeout(timer);
  }
}

export function readinessResponse(result: ReadinessResult): Response {
  return result.ready
    ? Response.json({ status: "ready" }, { headers: NO_STORE })
    : Response.json({ status: "not_ready", checks: { database: result.reason === "database_timeout" ? "timeout" : "unavailable" } }, { status: 503, headers: NO_STORE });
}
