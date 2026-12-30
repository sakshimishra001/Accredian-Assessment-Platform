import "server-only";
import { Role } from "@/generated/prisma/enums";
import { assertSameOrigin, errorResponse, HttpError, requireApiUser } from "../files/http";
import type { SessionUser } from "../auth/session";
import { enforceRequestLimit, type RequestKind } from "../security/request-limits";

/*
 * Plumbing for the exam's own route handlers (autosave, submit, clock). The exam screen calls these
 * with fetch, not as Server Actions: Next.js runs a client's Server Actions one at a time, so one slow
 * call (a proctoring report, a clock poll, a save waiting on the database) used to hold every later
 * save and the submit behind it, with no way to time it out. A fetch runs on its own and can be
 * aborted and retried by the client. Same session, same learner check (in the services), same rules.
 */

/** Far above any real save (500 answers of 20,000 characters is the schema's limit); Vercel caps bodies at 4.5 MB. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export async function readJson(request: Request): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, "Too much to save at once. Please try again.");
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) throw new HttpError(413, "Too much to save at once. Please try again.");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new HttpError(400, "The request couldn’t be read.");
  }
}

/** A learner's request about one of their attempts: signed in, a learner, same-origin (for writes). */
export async function learnerRoute(
  request: Request,
  params: Promise<{ attemptId: string }>,
  handle: (user: SessionUser, attemptId: string) => Promise<unknown>,
  options: { write: boolean; limit?: RequestKind },
): Promise<Response> {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  try {
    if (options.write) assertSameOrigin(request);
    if (user.role !== Role.LEARNER) throw new HttpError(403, "Only learners can do this.");
    if (options.limit) await enforceRequestLimit(options.limit, user.id);
    const { attemptId } = await params;
    const data = await handle(user, attemptId);
    return Response.json({ ok: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return errorResponse(err);
  }
}
