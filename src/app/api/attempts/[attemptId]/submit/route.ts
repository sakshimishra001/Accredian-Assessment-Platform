import { revalidatePath } from "next/cache";
import { learnerRoute, readJson } from "@/server/attempt-api/http";
import { submitAttempt } from "@/server/services/attempts";

/*
 * Submit the learner's attempt with any last unsaved answers, in one transaction. Idempotent: a
 * repeated submit (a retry after a lost response, a manual and an automatic submit together) returns
 * the attempt's existing outcome with alreadySubmitted, and never changes it.
 */

export const dynamic = "force-dynamic";

export async function POST(request: Request, ctx: RouteContext<"/api/attempts/[attemptId]/submit">) {
  // When the request reached the server: the deadline is judged by this (see the responses route).
  const receivedAt = new Date();
  return learnerRoute(
    request,
    ctx.params,
    async (user, attemptId) => {
      const body = (await readJson(request)) as { responses?: unknown };
      const r = await submitAttempt(user, attemptId, { responses: body?.responses ?? [] }, receivedAt);
      revalidatePath("/learner", "layout");
      return { status: r.status, savedResponses: r.savedResponses, alreadySubmitted: r.alreadySubmitted, lateAnswersIgnored: r.lateAnswersIgnored };
    },
    { write: true, limit: "submit" },
  );
}
