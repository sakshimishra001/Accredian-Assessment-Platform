import { revalidatePath } from "next/cache";
import { assertSameOrigin, errorResponse, readJson, requireApiUser } from "@/server/files/http";
import { completeDirectUpload, DirectUploadsOffError } from "@/server/services/direct-uploads";
import { enforceRequestLimit } from "@/server/security/request-limits";

/**
 * Direct upload, step 3 (Task 3.2e): after the browser's PUT, check the uploaded object and record
 * the file (JSON: purpose, ticket, and attemptId for answers or description for materials).
 * Same-origin only. Repeating it returns the same result.
 */
export async function POST(request: Request) {
  const user = await requireApiUser();
  if (user instanceof Response) return user;
  try {
    await enforceRequestLimit("upload", user.id);
    assertSameOrigin(request);
    const body = await readJson(request);
    const data = await completeDirectUpload(user, body);
    // As the proxied materials route does: the paper editor shows the new material.
    if ((body as { purpose?: unknown } | null)?.purpose === "material") revalidatePath("/admin/import-questions", "layout");
    return Response.json({ ok: true, data }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    if (err instanceof DirectUploadsOffError) return Response.json({ ok: false, code: err.code, error: err.message }, { status: 409 });
    return errorResponse(err);
  }
}
