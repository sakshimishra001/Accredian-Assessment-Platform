import type { KeyObject } from "node:crypto";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeGcs } from "../support/fake-gcs-server";

/*
 * Direct browser-to-GCS uploads (Task 3.2e), end to end against assessment_test (PostgreSQL) and a
 * fake GCS server on 127.0.0.1 driven by the REAL @google-cloud/storage client: ticket → signed
 * PUT (real HTTP, signature verified header by header) → completion → StoredFile. The signer is an
 * in-memory test key (the GCP auth module is replaced); no Google account, no network.
 */

const FILES = "test-assessment-files";
const EVIDENCE = "test-proctoring-evidence";

vi.mock("@/server/storage/gcp-auth", async () => {
  const { generateKeyPairSync } = await import("node:crypto");
  const { GoogleAuth } = await import("google-auth-library");
  const kp = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const key = kp.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  // In-memory credentials (never written anywhere) with a preset token: signing is local, no token is fetched.
  const auth = new GoogleAuth({ credentials: { client_email: "storage-signer@test-project-123.iam.gserviceaccount.com", private_key: key }, scopes: ["https://www.googleapis.com/auth/devstorage.read_write"], projectId: "test-project-123" });
  const client = await auth.getClient();
  client.credentials = { access_token: "ya29.FAKE-ACCESS-TOKEN", token_type: "Bearer", expiry_date: Date.now() + 3_600_000 };
  return { testPublicKey: kp.publicKey, gcpAuthSettings: () => ({}), createGcpAuth: () => auth };
});
const jar = new Map<string, string>();
vi.mock("next/headers", () => ({
  cookies: async () => ({
    get: (name: string) => (jar.has(name) ? { name, value: jar.get(name)! } : undefined),
    set: (name: string, value: string) => jar.set(name, value),
    delete: (name: string) => jar.delete(name),
  }),
  headers: async () => new Headers({ "user-agent": "vitest" }),
}));
vi.mock("next/navigation", () => ({ redirect: (url: string) => Promise.reject(new Error(`redirect:${url}`)) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

const { testPublicKey } = (await import("@/server/storage/gcp-auth")) as unknown as { testPublicKey: KeyObject };
const gcs = await startFakeGcs({ buckets: [FILES, EVIDENCE], publicKey: testPublicKey });
// This file's app modules see GCS + direct uploads (env-setup.ts set "memory" for the others).
Object.assign(process.env, {
  STORAGE_DRIVER: "gcs",
  GCS_BUCKET: FILES,
  GCS_EVIDENCE_BUCKET: EVIDENCE,
  GCS_PROJECT_ID: "test-project-123",
  GCS_AUTH_MODE: "adc",
  GCS_API_ENDPOINT: gcs.endpoint,
  UPLOAD_MODE: "direct",
  UPLOAD_TICKET_SECRET: "d1ec".repeat(16),
});

const { Role } = await import("@/generated/prisma/enums");
const { SESSION_COOKIE_NAME } = await import("@/lib/auth/constants");
const { authenticateExamCredential } = await import("@/server/auth/exam-login");
const { createSession, validateSessionToken } = await import("@/server/auth/session");
const { db } = await import("@/server/db");
const { createAssessment, publishAssessment } = await import("@/server/services/assessments");
const { startOrResumeAttempt } = await import("@/server/services/attempts");
const { assignBatchToAssessment } = await import("@/server/services/candidates");
const { issueExamCredentials } = await import("@/server/services/exam-credentials");
const { readFile, uploadAnswerFile } = await import("@/server/services/files");
const { addPaperQuestion, addSection, createQuestionPaper } = await import("@/server/services/question-papers");
const { completeDirectUpload, createUploadTicket } = await import("@/server/services/direct-uploads");
const { storage } = await import("@/server/storage");
const ticketRoute = await import("@/app/api/uploads/tickets/route");
const completeRoute = await import("@/app/api/uploads/complete/route");
const materialsRoute = await import("@/app/api/files/materials/route");
const { assessmentInput, createActor, createBatchWithLearners, createCourse, createReadyPaper, hoursFromNow, mcqSingle, resetDatabase, shortAnswer } = await import("./helpers");
type SessionUser = import("@/server/auth/session").SessionUser;

const store = () => gcs.objects.get(FILES)!;
beforeEach(async () => {
  jar.clear();
  gcs.requests.length = 0;
  gcs.failNext.status = null;
  gcs.failIf.match = null;
  store().clear();
  await resetDatabase();
});
afterAll(async () => {
  await db.$disconnect();
  await gcs.close();
});

const at = (start: Date, minutes: number) => new Date(start.getTime() + minutes * 60_000);
const MB = 1024 * 1024;
const CSV = Buffer.from("region,sales\nNorth,120\nSouth,95\n");
const CSV2 = Buffer.from("region,sales\nEast,80\n");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6300010000050001", "hex");
const EICAR = Buffer.from("X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*");

/** Q1 MCQ · Q2 text only · Q3 FILE (csv, 1 MB, one file) · Q4 TEXT_FILE (pdf/csv, 1 MB, two files). Two learners. */
async function scenario() {
  const admin = await createActor(Role.ADMIN);
  const course = await createCourse();
  const paper = await createReadyPaper(admin, course.id, {
    sections: [
      {
        questions: [
          mcqSingle({ text: "Pick one" }),
          shortAnswer({ text: "Explain." }),
          { ...shortAnswer({ text: "Upload your workbook." }), response: { type: "FILE", allowedFileTypes: ["csv"], maxFileSizeMb: 1, maxFiles: 1, fileRequired: true } },
          { ...shortAnswer({ text: "Attach your workings." }), response: { type: "TEXT_FILE", allowedFileTypes: ["pdf", "csv"], maxFileSizeMb: 1, maxFiles: 2, fileRequired: false } },
        ],
      },
    ],
  });
  const batch = await createBatchWithLearners(course.id, 2);
  const startAt = hoursFromNow(1);
  const assessment = await createAssessment(admin, assessmentInput(course.id, { type: "MIXED", paperId: paper.id, batchId: batch.id, startAt, endAt: at(startAt, 180), durationMinutes: 60, timingMode: "FULL_DURATION" }));
  await publishAssessment(admin, assessment.id);
  await assignBatchToAssessment(admin, assessment.id, batch.id);
  const issued = (await issueExamCredentials(admin, assessment.id)).sort((x, y) => x.learner.name.localeCompare(y.learner.name));
  const T = at(startAt, 5);
  async function learner(i: number) {
    const r = await authenticateExamCredential(issued[i].learner.email, issued[i].code, {}, T);
    if (!r.ok) throw new Error(r.reason);
    const user = (await validateSessionToken(r.token, T))!;
    const view = await startOrResumeAttempt(user, T);
    const [, text, file, both] = view.sections.flatMap((s) => s.items as { assessmentQuestionId: string }[]);
    return { user, attemptId: view.attempt.id, text: text.assessmentQuestionId, file: file.assessmentQuestionId, both: both.assessmentQuestionId };
  }
  return { admin, T, learner };
}
type L = Awaited<ReturnType<Awaited<ReturnType<typeof scenario>>["learner"]>>;

async function ticketFor(l: L, q: string, name: string, size: number, now: Date, replaceAttachmentId?: string) {
  return createUploadTicket(l.user, { purpose: "answer", attemptId: l.attemptId, assessmentQuestionId: q, fileName: name, size, ...(replaceAttachmentId ? { replaceAttachmentId } : {}) }, now);
}
/** What the browser does with the ticket: PUT the bytes with exactly the signed headers. */
const put = (t: { upload: { url: string; headers: Record<string, string> } }, data: Buffer) => fetch(t.upload.url, { method: "PUT", headers: t.upload.headers, body: new Uint8Array(data) });
const complete = (l: L, ticket: string, now: Date) => completeDirectUpload(l.user, { purpose: "answer", attemptId: l.attemptId, ticket }, now);
const pendingKeyOf = (ticket: string) => (JSON.parse(Buffer.from(ticket.split(".")[1], "base64url").toString()) as { pendingKey: string; finalKey: string });
const rows = () => db.storedFile.findMany({ select: { id: true, storageKey: true, storageDriver: true, uploadedById: true, fileName: true, sizeBytes: true, sha256: true, scanStatus: true } });

// ===========================================================================
describe("answer files: ticket → PUT → complete", () => {
  it("records the file only after checking it; the final object is private, create-only and server-typed; the pending object is gone", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.file, "workbook.csv", CSV.length, T);
    expect(t.upload.headers).toEqual({ "content-type": "text/csv", "x-goog-if-generation-match": "0", "x-goog-content-length-range": `1,${MB}` });
    expect(JSON.stringify(t)).not.toMatch(/ya29|private_key|BEGIN/);
    const { pendingKey, finalKey } = pendingKeyOf(t.ticket);
    expect(pendingKey).toBe(`pending/${finalKey}`);
    // Nothing recorded yet.
    expect(await rows()).toHaveLength(0);

    expect((await put(t, CSV)).status).toBe(200);
    const r = (await complete(l, t.ticket, at(T, 1))) as { attachmentId: string; file: { id: string; fileName: string; sizeBytes: number } };
    expect(r.file).toMatchObject({ fileName: "workbook.csv", sizeBytes: CSV.length });
    const [row] = await rows();
    expect(row).toMatchObject({ storageKey: finalKey, storageDriver: "gcs", uploadedById: l.user.id, sizeBytes: CSV.length, scanStatus: "CLEAN" });
    expect(store().has(pendingKey)).toBe(false);
    expect(store().get(finalKey)).toMatchObject({ contentType: "text/csv", contentDisposition: "attachment", cacheControl: "private, no-store" });
    const a = await db.answerAttachment.findFirstOrThrow({ where: { fileId: row.id }, select: { id: true, response: { select: { attemptId: true, assessmentQuestionId: true } } } });
    expect(a).toEqual({ id: r.attachmentId, response: { attemptId: l.attemptId, assessmentQuestionId: l.file } });
    expect(await db.auditLog.count({ where: { action: "file.answer_uploaded", entityId: l.attemptId } })).toBe(1);
    // Downloads are unchanged: through the app, authorised, from the recorded driver.
    expect((await readFile(l.user, row.id)).data).toEqual(CSV);
  });

  it("replace: the old file and its object go", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t1 = await ticketFor(l, l.file, "v1.csv", CSV.length, T);
    await put(t1, CSV);
    const first = (await complete(l, t1.ticket, T)) as { attachmentId: string };
    const t2 = await ticketFor(l, l.file, "v2.csv", CSV2.length, T, first.attachmentId);
    await put(t2, CSV2);
    await complete(l, t2.ticket, T);
    const now = await rows();
    expect(now.map((f) => f.fileName)).toEqual(["v2.csv"]);
    expect(store().has(pendingKeyOf(t1.ticket).finalKey)).toBe(false);
  });

  it("ticket creation enforces type, declared size, file count, question type, ownership and role", async () => {
    const { admin, T, learner } = await scenario();
    const l = await learner(0);
    const other = await learner(1);
    await expect(ticketFor(l, l.file, "report.pdf", 100, T)).rejects.toThrow(/isn’t accepted here/);
    await expect(ticketFor(l, l.file, "big.csv", 2 * MB, T)).rejects.toThrow(/too large/);
    await expect(ticketFor(l, l.file, "empty.csv", 0, T)).rejects.toThrow(/empty/);
    await expect(ticketFor(l, l.file, "old.doc", 100, T)).rejects.toThrow(/no longer accepted/);
    await expect(ticketFor(l, l.text, "x.csv", 100, T)).rejects.toThrow(/doesn’t accept file uploads/);
    await expect(createUploadTicket(other.user, { purpose: "answer", attemptId: l.attemptId, assessmentQuestionId: l.file, fileName: "x.csv", size: 10 }, T)).rejects.toThrow(/Attempt not found/);
    await expect(createUploadTicket(admin, { purpose: "answer", attemptId: l.attemptId, assessmentQuestionId: l.file, fileName: "x.csv", size: 10 }, T)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createUploadTicket(l.user, { purpose: "material", paperQuestionId: "pq_1", fileName: "x.png", size: 10 }, T)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(createUploadTicket(l.user, { purpose: "answer", attemptId: "../x", assessmentQuestionId: l.file, fileName: "x.csv", size: 10 }, T)).rejects.toThrow(/not valid/);
    // Count: one file already there → no ticket for a second.
    const t = await ticketFor(l, l.file, "one.csv", CSV.length, T);
    await put(t, CSV);
    await complete(l, t.ticket, T);
    await expect(ticketFor(l, l.file, "two.csv", CSV2.length, T)).rejects.toThrow(/takes one file/);
    expect(gcs.requests.filter((r) => r.method === "PUT")).toHaveLength(1);
  });
});

describe("ticket security", () => {
  it("another user, another purpose, another attempt, a tampered or expired ticket: refused alike, nothing recorded or deleted", async () => {
    const { admin, T, learner } = await scenario();
    const l = await learner(0);
    const other = await learner(1);
    const t = await ticketFor(l, l.file, "workbook.csv", CSV.length, T);
    await put(t, CSV);
    const invalid = /expired or is not valid/;
    await expect(completeDirectUpload(other.user, { purpose: "answer", attemptId: l.attemptId, ticket: t.ticket }, T)).rejects.toThrow(invalid);
    await expect(completeDirectUpload(other.user, { purpose: "answer", attemptId: other.attemptId, ticket: t.ticket }, T)).rejects.toThrow(invalid);
    await expect(completeDirectUpload(l.user, { purpose: "material", ticket: t.ticket }, T)).rejects.toThrow(invalid);
    await expect(completeDirectUpload(admin, { purpose: "answer", attemptId: l.attemptId, ticket: t.ticket }, T)).rejects.toThrow(invalid);
    await expect(complete(l, t.ticket.slice(0, -3) + "AAA", T)).rejects.toThrow(invalid);
    const [v, body, sig] = t.ticket.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), maxBytes: 10 ** 9 })).toString("base64url");
    await expect(complete(l, `${v}.${forged}.${sig}`, T)).rejects.toThrow(invalid);
    await expect(complete(l, t.ticket, at(T, 31))).rejects.toThrow(invalid);
    expect(await rows()).toHaveLength(0);
    expect(store().has(pendingKeyOf(t.ticket).pendingKey)).toBe(true); // a refused ticket touches nothing
    // The rightful owner, in time, still completes it.
    await complete(l, t.ticket, at(T, 2));
    expect(await rows()).toHaveLength(1);
  });

  it("replay and duplicate completion: one file per ticket, the same result every time — even after re-PUTting through the same URL", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.both, "notes.csv", CSV.length, T);
    await put(t, CSV);
    const first = await complete(l, t.ticket, T);
    expect(await complete(l, t.ticket, at(T, 1))).toEqual(first);
    // The pending object is gone, so the still-valid URL accepts a new body — completing again changes nothing.
    expect((await put(t, CSV2)).status).toBe(200);
    expect(await complete(l, t.ticket, at(T, 2))).toEqual(first);
    const all = await rows();
    expect(all).toHaveLength(1);
    expect((await readFile(l.user, all[0].id)).data).toEqual(CSV);
  });

  it("concurrent completions: exactly one file; the others get the same result or 'already being completed'", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.both, "notes.csv", CSV.length, T);
    await put(t, CSV);
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => complete(l, t.ticket, T)));
    const ok = results.filter((r) => r.status === "fulfilled") as PromiseFulfilledResult<{ attachmentId: string }>[];
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.value.attachmentId)).size).toBe(1);
    for (const r of results) if (r.status === "rejected") expect(String(r.reason)).toMatch(/already being completed|wasn’t found/);
    expect(await rows()).toHaveLength(1);
    expect(await db.answerAttachment.count()).toBe(1);
    expect([...store().keys()]).toEqual([pendingKeyOf(t.ticket).finalKey]);
  });
});

describe("refused uploads leave nothing behind", () => {
  it("no PUT yet: 'not found', nothing recorded", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.file, "workbook.csv", CSV.length, T);
    await expect(complete(l, t.ticket, T)).rejects.toThrow(/wasn’t found/);
    expect(await rows()).toHaveLength(0);
  });

  it("content that doesn't match the type (the browser's content type proves nothing): refused, pending object deleted", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.file, "fake.csv", PNG.length, T);
    expect((await put(t, PNG)).status).toBe(200); // GCS accepts it: the signed content type is only a header
    await expect(complete(l, t.ticket, T)).rejects.toThrow(/doesn’t match a \.csv file/);
    expect(await rows()).toHaveLength(0);
    expect(store().size).toBe(0);
  });

  it("an object larger than the limit (whatever the browser declared): refused, deleted, never downloaded", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.file, "big.csv", 100, T);
    expect((await put(t, Buffer.alloc(MB + 1, 0x41))).status).toBe(400); // GCS enforces the signed range
    // Were the range not enforced, completion still checks the real size first.
    store().set(pendingKeyOf(t.ticket).pendingKey, { data: Buffer.alloc(MB + 1, 0x41), generation: 1, contentType: "text/csv" });
    await expect(complete(l, t.ticket, T)).rejects.toThrow(/too large/);
    expect(gcs.requests.some((r) => r.query.alt === "media")).toBe(false);
    expect(store().size).toBe(0);
    expect(await rows()).toHaveLength(0);
  });

  it("an infected file: refused and audited, pending object deleted", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.file, "eicar.csv", EICAR.length, T);
    await put(t, EICAR);
    await expect(complete(l, t.ticket, T)).rejects.toThrow(/malware scanner/);
    expect(await db.auditLog.count({ where: { action: "file.rejected_malware" } })).toBe(1);
    expect(store().size).toBe(0);
    expect(await rows()).toHaveLength(0);
  });
});

describe("attempt state, deadline and record failures", () => {
  it("no ticket after the deadline; a completion after the deadline is refused and both objects are deleted", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    // Issued 50 minutes in (valid for 30), completed after the 60-minute attempt ended.
    const t = await ticketFor(l, l.file, "workbook.csv", CSV.length, at(T, 50));
    await put(t, CSV);
    const late = at(T, 61); // the 60-minute attempt started at T
    await expect(complete(l, t.ticket, late)).rejects.toThrow(/Time is up|already been submitted/);
    expect(store().size).toBe(0);
    expect(await rows()).toHaveLength(0);
    await expect(ticketFor(l, l.both, "late.csv", 10, late)).rejects.toThrow(/Time is up|submitted/);
  });

  it("a rule that fails when recording (count reached meanwhile): the promoted final object is deleted, nothing recorded", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    // Two tickets for a one-file question, both issued while it was empty.
    const a = await ticketFor(l, l.file, "a.csv", CSV.length, T);
    const b = await ticketFor(l, l.file, "b.csv", CSV2.length, T);
    await put(a, CSV);
    await put(b, CSV2);
    await complete(l, a.ticket, T);
    await expect(complete(l, b.ticket, T)).rejects.toThrow(/takes one file/);
    expect([...store().keys()]).toEqual([pendingKeyOf(a.ticket).finalKey]);
    expect((await rows()).map((r) => r.fileName)).toEqual(["a.csv"]);
  });

  it("if deleting the orphaned final object fails too, it is logged for clean-up (key only, no ticket or URL)", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const a = await ticketFor(l, l.file, "a.csv", CSV.length, T);
    const b = await ticketFor(l, l.file, "b.csv", CSV2.length, T);
    await put(a, CSV);
    await put(b, CSV2);
    await complete(l, a.ticket, T);
    const orphan = pendingKeyOf(b.ticket).finalKey;
    gcs.failIf.match = (r) => (r.method === "DELETE" && decodeURIComponent(r.path).endsWith(orphan) ? 503 : null);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(complete(l, b.ticket, T)).rejects.toThrow(/takes one file/);
      const lines = log.mock.calls.map((c) => String(c[0]));
      const line = lines.find((s) => s.includes("storage.object_not_deleted"))!;
      expect(JSON.parse(line)).toMatchObject({ evt: "storage.object_not_deleted", storageKey: orphan, reason: "record-failed", purpose: "answer" });
      expect(lines.join("\n")).not.toMatch(/ut1\.|X-Goog-Signature|ya29/);
    } finally {
      log.mockRestore();
    }
    expect(store().has(orphan)).toBe(true); // left for the logged clean-up
    expect(await rows()).toHaveLength(1);
  });

  it("a storage failure while completing: a generic error, nothing leaked or recorded", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const t = await ticketFor(l, l.both, "notes.csv", CSV.length, T);
    await put(t, CSV);
    gcs.failIf.match = (r) => (r.method === "GET" ? 403 : null);
    const err = await complete(l, t.ticket, T).catch((e: unknown) => e);
    expect((err as Error).message).toBe("Storage stat failed (HTTP 403).");
    expect(`${String(err)} ${(err as Error).stack}`).not.toMatch(/ya29|127\.0\.0\.1|Internal failure|ut1\./);
    expect(await rows()).toHaveLength(0);
  });
});

describe("routes, materials and the proxied fallback", () => {
  async function draftItem(admin: SessionUser) {
    const course = await createCourse();
    const paper = await createQuestionPaper(admin, { name: "Draft", courseId: course.id });
    const s = await addSection(admin, paper.id, { title: "A" });
    return (await addPaperQuestion(admin, s.id, shortAnswer({ text: "Describe the chart." }))).id;
  }
  const req = (url: string, body: unknown, headers: Record<string, string> = { origin: "http://localhost", "sec-fetch-site": "same-origin" }) =>
    new Request(`http://localhost${url}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

  it("an admin adds a material through the routes; cross-site requests and learners are refused", async () => {
    const admin = await createActor(Role.ADMIN);
    const item = await draftItem(admin);
    jar.set(SESSION_COOKIE_NAME, (await createSession(admin.id)).token);
    expect((await ticketRoute.POST(req("/api/uploads/tickets", { purpose: "material", paperQuestionId: item, fileName: "chart.png", size: PNG.length }, { origin: "https://evil.example", "sec-fetch-site": "cross-site" }))).status).toBe(403);
    const res = await ticketRoute.POST(req("/api/uploads/tickets", { purpose: "material", paperQuestionId: item, fileName: "chart.png", size: PNG.length }));
    expect(res.headers.get("cache-control")).toBe("no-store");
    const t = ((await res.json()) as { data: { ticket: string; upload: { url: string; headers: Record<string, string> } } }).data;
    expect((await put(t, PNG)).status).toBe(200);
    const done = await completeRoute.POST(req("/api/uploads/complete", { purpose: "material", ticket: t.ticket, description: "Market chart" }));
    expect(done.status).toBe(200);
    const body = (await done.json()) as { data: { description: string; file: { fileName: string } } };
    expect(body.data).toMatchObject({ description: "Market chart", file: { fileName: "chart.png" } });
    expect(await db.paperQuestionMaterial.count({ where: { paperQuestionId: item } })).toBe(1);
    // Not JSON / a learner.
    expect((await ticketRoute.POST(new Request("http://localhost/api/uploads/tickets", { method: "POST", headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" }, body: "x" }))).status).toBe(415);
    const learnerUser = await createActor(Role.LEARNER);
    jar.set(SESSION_COOKIE_NAME, (await createSession(learnerUser.id)).token);
    expect((await ticketRoute.POST(req("/api/uploads/tickets", { purpose: "material", paperQuestionId: item, fileName: "x.png", size: 10 }))).status).toBe(403);
  });

  it("without a session the routes answer 401; a bad ticket is a 400 with the generic message", async () => {
    expect((await ticketRoute.POST(req("/api/uploads/tickets", {}))).status).toBe(401);
    const admin = await createActor(Role.ADMIN);
    jar.set(SESSION_COOKIE_NAME, (await createSession(admin.id)).token);
    const r = await completeRoute.POST(req("/api/uploads/complete", { purpose: "material", ticket: "ut1.e30.AAAA" }));
    expect(r.status).toBe(400);
    expect(((await r.json()) as { error: string }).error).toMatch(/expired or is not valid/);
  });

  it("the proxied uploads keep working in direct mode (the fallback) and store to GCS as before", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    const r = await uploadAnswerFile(l.user, l.attemptId, l.both, { name: "proxied.pdf", data: PDF }, {}, T);
    const row = await db.storedFile.findUniqueOrThrow({ where: { id: r.file.id }, select: { storageKey: true, storageDriver: true } });
    expect(row).toMatchObject({ storageDriver: "gcs" });
    expect(row.storageKey).toMatch(/^answer\//);
    expect(store().has(row.storageKey)).toBe(true);

    const admin = await createActor(Role.ADMIN);
    const item = await draftItem(admin);
    jar.set(SESSION_COOKIE_NAME, (await createSession(admin.id)).token);
    const fd = new FormData();
    fd.set("paperQuestionId", item);
    fd.set("file", new File([new Uint8Array(PNG)], "figure.png", { type: "image/png" }));
    const res = await materialsRoute.POST(new Request("http://localhost/api/files/materials", { method: "POST", body: fd, headers: { origin: "http://localhost", "sec-fetch-site": "same-origin" } }));
    expect(res.status).toBe(200);
    expect(storage().name).toBe("gcs");
  });

  it("no StoredFile ever points at a pending object (so no app route can serve one)", async () => {
    const { T, learner } = await scenario();
    const l = await learner(0);
    for (const [q, name, data] of [[l.file, "a.csv", CSV], [l.both, "b.pdf", PDF]] as const) {
      const t = await ticketFor(l, q, name, data.length, T);
      await put(t, data);
      await complete(l, t.ticket, T);
    }
    const keys = (await rows()).map((r) => r.storageKey);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k.startsWith("pending/")).toBe(false);
  });
});
