"use client";

import { uploadFile } from "./file-preview";

/*
 * Browser side of direct-to-GCS uploads (Task 3.2e), with the proxied upload as the fallback:
 *
 *   1. POST /api/uploads/tickets  → { ticket, upload: { url, method, headers } }
 *      (409 DIRECT_UPLOADS_OFF → the existing multipart route is used instead, unchanged)
 *   2. PUT the file to upload.url with exactly upload.headers (signed: content type, create-only,
 *      size range). The browser never sees a credential; the URL expires in minutes.
 *   3. POST /api/uploads/complete → the same JSON result as the proxied route.
 *
 * A failed PUT is reported, not retried through the proxy: a file over the proxy's limit would
 * fail there anyway, and the server's mode is "direct".
 */

type Result<T> = { ok: true; data: T } | { ok: false; error: string };

export type DirectTarget =
  | { purpose: "answer"; attemptId: string; assessmentQuestionId: string; replaceAttachmentId?: string }
  | { purpose: "material"; paperQuestionId: string; description?: string };

const NO_CONNECTION = "No connection — the file wasn’t uploaded. Try again.";

async function postJson(url: string, body: unknown): Promise<{ status: number; body: { ok?: boolean; data?: unknown; error?: string; code?: string } | null }> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json().catch(() => null) };
}

function failure(status: number, body: { error?: string } | null): { ok: false; error: string } {
  if (status === 401) return { ok: false, error: "Your session has ended. Please sign in again." };
  return { ok: false, error: body?.error ?? `Upload failed (${status}).` };
}

/** Upload `file` directly to storage when the server allows it, otherwise through `proxied`. */
export async function uploadDirectOrProxied<T>(target: DirectTarget, proxied: { url: string; fields: Record<string, string | undefined> }, file: File): Promise<Result<T>> {
  const { description, ...ticketFields } = target as DirectTarget & { description?: string };
  let ticket: { ticket: string; upload: { url: string; method: string; headers: Record<string, string> } };
  try {
    const r = await postJson("/api/uploads/tickets", { ...ticketFields, fileName: file.name, size: file.size });
    if (r.status === 409 && r.body?.code === "DIRECT_UPLOADS_OFF") return uploadFile<T>(proxied.url, proxied.fields, file);
    if (!(r.status === 200 && r.body?.ok)) return failure(r.status, r.body);
    ticket = r.body.data as typeof ticket;
  } catch {
    return { ok: false, error: NO_CONNECTION };
  }

  try {
    const put = await fetch(ticket.upload.url, { method: ticket.upload.method, headers: ticket.upload.headers, body: file });
    if (!put.ok) return { ok: false, error: put.status === 400 || put.status === 413 ? "The file is too large or not accepted." : "The upload didn’t reach storage. Try again." };
  } catch {
    return { ok: false, error: NO_CONNECTION };
  }

  try {
    const done = await postJson("/api/uploads/complete", {
      purpose: target.purpose,
      ticket: ticket.ticket,
      ...(target.purpose === "answer" ? { attemptId: target.attemptId } : { description }),
    });
    if (done.status === 200 && done.body?.ok) return { ok: true, data: done.body.data as T };
    return failure(done.status, done.body);
  } catch {
    return { ok: false, error: NO_CONNECTION };
  }
}
