import { assertSameOrigin, errorResponse, readJson, requireApiUser } from "@/server/files/http";
import { createUploadTicket, DirectUploadsOffError } from "@/server/services/direct-uploads";
import { enforceRequestLimit } from "@/server/security/request-limits";

/**
 * Direct upload, step 1 (Task 3.2e): authorize an answer-file or material upload and return a
 * signed ticket plus a short-lived signed PUT URL for the browser (JSON: purpose, fileName, size,
 * and attemptId + assessmentQuestionId [+ replaceAttachmentId] or paperQuestionId). Same-origin
 * only. With direct uploads off, 409 { code: "DIRECT_UPLOADS_OFF" }: the client uses the proxied
 * upload route instead.
 */
export async function POST(request: Request) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  try {
    await enforceRequestLimit("upload", user.id);
    assertSameOrigin(request);
    const data = await createUploadTicket(user, await readJson(request));
    return Response.json({ ok: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof DirectUploadsOffError) return Response.json({ ok: false, code: err.code, error: err.message }, { status: 409 });
    return errorResponse(err);
  }
}
