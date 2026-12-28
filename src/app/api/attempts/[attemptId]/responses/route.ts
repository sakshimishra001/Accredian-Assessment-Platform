import { learnerRoute, readJson } from "@/server/attempt-api/http";
import { saveResponses } from "@/server/services/attempts";

/*
 * Autosave the learner's changed answers (exam screen). Body: { responses: [...] } with a clientSeq
 * per answer, so a repeated or delayed save never overwrites a newer answer. The answers are stored
 * when this returns ok — the screen shows "Saved" only then.
 */

export const dynamic = "force-dynamic";

export async function POST(request: Request, ctx: RouteContext<"/api/attempts/[attemptId]/responses">) {
  // When the request reached the server. The deadline is judged by this, not by when processing
  // starts (that can wait for the session lookup or a database connection).
  const receivedAt = new Date();
  return learnerRoute(
    request,
    ctx.params,
    async (user, attemptId) => {
      const body = (await readJson(request)) as { responses?: unknown };
      const r = await saveResponses(user, attemptId, { responses: body?.responses }, receivedAt);
      return { saved: r.saved, ignored: r.ignored, remainingSeconds: r.remainingSeconds, savedAt: r.savedAt };
    },
    { write: true, limit: "autosave" },
  );
}
