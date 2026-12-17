import { learnerRoute } from "@/server/attempt-api/http";
import { getMyAttemptClock } from "@/server/services/attempts";

/*
 * The attempt's clock as the server sees it (status, pause, lock, time left) — polled by the exam
 * screen, and asked after a submit whose response was lost, to learn whether it went through.
 * POST, same-origin: reading the clock may close an attempt whose time is up.
 */

export const dynamic = "force-dynamic";

export async function POST(request: Request, ctx: RouteContext<"/api/attempts/[attemptId]/clock">) {
  return learnerRoute(request, ctx.params, (user, attemptId) => getMyAttemptClock(user, attemptId), { write: true });
}
