import { generateKeyPairSync } from "node:crypto";
import { GoogleAuth, type JWT } from "google-auth-library";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { contentSecurityPolicy, directUploadOrigin } from "@/lib/security/csp";
import { parseEnv } from "@/server/env";
import { InvalidTicketError, signTicket, verifyTicket, type UploadTicket } from "@/server/files/upload-ticket";
import { assertKey, finalKeyFor, newDirectUploadKeys, supportsDirectUpload } from "@/server/storage";
import { GcsStorage } from "@/server/storage/gcs";
import { startFakeGcs } from "../support/fake-gcs-server";
import { testDatabaseEnv } from "../support/test-database-env";

/*
 * Direct uploads (Task 3.2e), unit level: the ticket format, the GCS driver's upload methods over
 * the REAL @google-cloud/storage client against the fake GCS server (signed PUT verified header by
 * header, create-only, size range, metadata, generation-pinned reads, create-only promotion), and
 * the configuration and CSP rules. No Google account or network.
 */

const SECRET = "5ec7".repeat(16);
const OTHER_SECRET = "0th3".replace(/[^0-9a-f]/g, "a").repeat(16);
const FILES = "test-assessment-files";
const PROJECT = "test-project-123";
const SIGNER = "storage-signer@test-project-123.iam.gserviceaccount.com";
const TOKEN = "ya29.FAKE-ACCESS-TOKEN-must-never-leak";

const NOW = Date.UTC(2026, 11, 7, 10, 0, 0);
function ticket(over: Partial<UploadTicket> = {}): UploadTicket {
  const { pendingKey, finalKey } = newDirectUploadKeys("answer", "pdf", new Date(NOW));
  return {
    purpose: "answer",
    attemptId: "att_1",
    assessmentQuestionId: "aq_1",
    id: "tkt_abcdefghijklmnop",
    userId: "user_1",
    pendingKey,
    finalKey,
    fileName: "workings.pdf",
    extension: "pdf",
    contentType: "application/pdf",
    maxBytes: 1024 * 1024,
    issuedAt: NOW / 1000,
    expiresAt: NOW / 1000 + 1800,
    ...over,
  } as UploadTicket;
}

describe("upload tickets", () => {
  it("round-trip: a signed ticket verifies to exactly what was signed", () => {
    const t = ticket();
    const token = signTicket(t, SECRET);
    expect(token).toMatch(/^ut1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(verifyTicket(token, SECRET, NOW)).toEqual(t);
  });

  it("expires", () => {
    const token = signTicket(ticket(), SECRET);
    expect(() => verifyTicket(token, SECRET, NOW + 1799_000)).not.toThrow();
    expect(() => verifyTicket(token, SECRET, NOW + 1800_000)).toThrow(InvalidTicketError);
  });

  it("any change is refused: payload (other user, other key, bigger limit), signature, version, secret", () => {
    const token = signTicket(ticket(), SECRET);
    const [v, body, sig] = token.split(".");
    const forge = (o: Partial<UploadTicket>) => Buffer.from(JSON.stringify({ ...ticket(), ...o })).toString("base64url");
    const bad = [
      `${v}.${forge({ userId: "user_2" })}.${sig}`,
      `${v}.${forge({ maxBytes: 10 ** 9 })}.${sig}`,
      `${v}.${forge({ finalKey: "answer/2026/12/00000000-0000-0000-0000-000000000000.pdf" })}.${sig}`,
      `${v}.${body}.${Buffer.from("x".repeat(32)).toString("base64url")}`,
      `${v}.${body}.${sig.slice(0, -2)}`,
      `ut0.${body}.${sig}`,
      `${v}.${body}`,
      signTicket(ticket(), OTHER_SECRET),
      "",
      "x".repeat(5000),
      null,
      42,
    ];
    for (const t of bad) expect(() => verifyTicket(t, SECRET, NOW)).toThrow(InvalidTicketError);
  });

  it("a validly signed payload of the wrong shape is still refused", () => {
    for (const o of [{ purpose: "evidence" }, { maxBytes: -1 }, { extension: "../x" }, { attemptId: "a/b" }, { userId: "" }] as Partial<UploadTicket>[]) {
      expect(() => verifyTicket(signTicket(ticket(o), SECRET), SECRET, NOW)).toThrow(InvalidTicketError);
    }
    const material = { ...ticket(), purpose: "material", paperQuestionId: "pq_1" } as unknown as UploadTicket;
    expect(verifyTicket(signTicket(material, SECRET), SECRET, NOW)).toMatchObject({ purpose: "material", paperQuestionId: "pq_1" });
  });

  it("errors say nothing specific (one message for every failure)", () => {
    const e1 = (() => { try { verifyTicket("ut1.a.b", SECRET, NOW); } catch (e) { return e as Error; } })();
    const e2 = (() => { try { verifyTicket(signTicket(ticket(), SECRET), SECRET, NOW + 10 ** 9); } catch (e) { return e as Error; } })();
    expect(e1?.message).toBe(e2?.message);
    expect(e1?.message).toMatch(/expired or is not valid/);
  });
});

describe("pending and final keys", () => {
  it("share one random id; the pending key is under pending/ and maps to exactly one final key", () => {
    const { pendingKey, finalKey } = newDirectUploadKeys("material", "png");
    expect(pendingKey).toBe(`pending/${finalKey}`);
    expect(finalKey).toMatch(/^material\/\d{4}\/\d{2}\/[0-9a-f-]{36}\.png$/);
    expect(finalKeyFor(pendingKey)).toBe(finalKey);
    expect(() => finalKeyFor(finalKey)).toThrow("Invalid storage key.");
    expect(() => assertKey("pending/proctoring/assessment/a/attempt/b/camera/00000000-0000-0000-0000-000000000000.jpg")).toThrow();
    expect(() => assertKey("pending/../answer/2026/12/x.pdf")).toThrow();
  });
});

describe("GcsStorage direct-upload methods over the real SDK", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  let gcs: Awaited<ReturnType<typeof startFakeGcs>>;
  let auth: GoogleAuth;
  async function testAuth(key = privateKey.export({ type: "pkcs8", format: "pem" }).toString()) {
    const a = new GoogleAuth({ credentials: { client_email: SIGNER, private_key: key }, scopes: ["https://www.googleapis.com/auth/devstorage.read_write"], projectId: PROJECT });
    const client = (await a.getClient()) as JWT;
    client.credentials = { access_token: TOKEN, token_type: "Bearer", expiry_date: Date.now() + 3_600_000 };
    return a;
  }
  const driver = (a = auth) => new GcsStorage({ bucket: FILES, projectId: PROJECT, apiEndpoint: gcs.endpoint, assertKey, storageOptions: { authClient: a, retryOptions: { autoRetry: false } } });
  const PDF = Buffer.from("%PDF-1.7 direct upload");

  beforeAll(async () => {
    gcs = await startFakeGcs({ buckets: [FILES], publicKey });
    auth = await testAuth();
  });
  afterAll(() => gcs.close());
  beforeEach(() => {
    gcs.requests.length = 0;
    gcs.failNext.status = null;
    gcs.objects.get(FILES)!.clear();
  });

  async function target(maxBytes = 1024, contentType = "application/pdf") {
    const keys = newDirectUploadKeys("answer", "pdf");
    const t = await driver().signedUploadUrl(keys.pendingKey, { contentType, maxBytes, seconds: 900 });
    return { ...keys, t };
  }
  const put = (t: { url: string; headers: Record<string, string> }, body: Buffer, headers: Record<string, string> = t.headers) => fetch(t.url, { method: "PUT", headers, body: new Uint8Array(body) });

  it("is a provider that supports direct uploads", () => {
    expect(supportsDirectUpload(driver())).toBe(true);
  });

  it("signs a V4 PUT for the pending key with the content type, create-only and size range as signed headers — no credential in it", async () => {
    const { pendingKey, t } = await target(1024);
    const url = new URL(t.url);
    expect(t.method).toBe("PUT");
    expect(url.pathname).toBe(`/${FILES}/${pendingKey}`);
    expect(url.searchParams.get("X-Goog-Expires")).toBe("900");
    expect(url.searchParams.get("X-Goog-SignedHeaders")).toBe("content-type;host;x-goog-content-length-range;x-goog-if-generation-match");
    expect(t.headers).toEqual({ "content-type": "application/pdf", "x-goog-if-generation-match": "0", "x-goog-content-length-range": "1,1024" });
    expect(t.url).not.toContain(TOKEN);
    expect(gcs.requests).toHaveLength(0); // signing is local to the signer: nothing sent to storage
  });

  it("the browser's PUT works once; a second PUT to the same URL can't replace it (create-only)", async () => {
    const { pendingKey, t } = await target();
    expect((await put(t, PDF)).status).toBe(200);
    expect((await put(t, Buffer.from("%PDF-1.7 replaced"))).status).toBe(412);
    expect(gcs.objects.get(FILES)!.get(pendingKey)!.data).toEqual(PDF);
  });

  it("a body outside the signed size range, a different content type or a dropped header is refused", async () => {
    const { pendingKey, t } = await target(16);
    expect((await put(t, Buffer.alloc(17, 0x41))).status).toBe(400);
    expect((await put(t, PDF, { ...t.headers, "content-type": "text/html" })).status).toBe(403);
    expect((await put(t, PDF, { ...t.headers, "x-goog-content-length-range": "1,999999999" })).status).toBe(403);
    const { "x-goog-if-generation-match": _dropped, ...rest } = t.headers;
    void _dropped;
    expect((await put(t, PDF, rest)).status).toBe(403);
    expect(gcs.objects.get(FILES)!.has(pendingKey)).toBe(false);
  });

  it("refuses non-pending keys, bad lifetimes, limits and content types before signing", async () => {
    const { finalKey, pendingKey } = newDirectUploadKeys("answer", "pdf");
    await expect(driver().signedUploadUrl(finalKey, { contentType: "application/pdf", maxBytes: 10, seconds: 60 })).rejects.toThrow("Invalid storage key.");
    await expect(driver().signedUploadUrl(pendingKey, { contentType: "application/pdf", maxBytes: 10, seconds: 3601 })).rejects.toThrow("Invalid signed URL lifetime.");
    await expect(driver().signedUploadUrl(pendingKey, { contentType: "application/pdf", maxBytes: 0, seconds: 60 })).rejects.toThrow("Invalid upload size limit.");
    await expect(driver().signedUploadUrl(pendingKey, { contentType: "text/html\r\nx: y", maxBytes: 10, seconds: 60 })).rejects.toThrow("Invalid content type.");
  });

  it("stat, generation-pinned read, and create-only promotion with the server's metadata", async () => {
    const { pendingKey, finalKey, t } = await target();
    expect(await driver().statPending(pendingKey)).toBeNull();
    await put(t, PDF);
    const st = (await driver().statPending(pendingKey))!;
    expect(st.size).toBe(PDF.length);
    expect(await driver().getPending(pendingKey, st.generation)).toEqual(PDF);
    await expect(driver().getPending(pendingKey, String(Number(st.generation) + 1))).rejects.toMatchObject({ code: "ENOENT" });

    await driver().promote(pendingKey, st.generation, finalKey, "application/pdf");
    const final = gcs.objects.get(FILES)!.get(finalKey)!;
    expect(final.data).toEqual(PDF);
    expect(final).toMatchObject({ contentType: "application/pdf", contentDisposition: "attachment", cacheControl: "private, no-store" });
    expect(final.acl).toBeUndefined();
    const rewrite = gcs.requests.find((r) => r.path.includes("/rewriteTo/"))!;
    expect(rewrite.query).toMatchObject({ ifGenerationMatch: "0", sourceGeneration: st.generation });
    // Never over an existing final object.
    await expect(driver().promote(pendingKey, st.generation, finalKey, "application/pdf")).rejects.toMatchObject({ code: "EEXIST" });
    // Only to its own final key.
    const other = newDirectUploadKeys("answer", "pdf").finalKey;
    await expect(driver().promote(pendingKey, st.generation, other, "application/pdf")).rejects.toThrow("Invalid storage key.");
    await expect(driver().promote(pendingKey, "1; drop", finalKey, "application/pdf")).rejects.toThrow("Invalid object generation.");
  });

  it("a promotion of a generation that no longer exists fails (the checked bytes are the promoted bytes)", async () => {
    const { pendingKey, finalKey, t } = await target();
    await put(t, PDF);
    const st = (await driver().statPending(pendingKey))!;
    await expect(driver().promote(pendingKey, String(Number(st.generation) + 5), finalKey, "application/pdf")).rejects.toMatchObject({ code: "ENOENT" });
    expect(gcs.objects.get(FILES)!.has(finalKey)).toBe(false);
  });

  it("signing and storage failures are redacted", async () => {
    const broken = await testAuth("-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n");
    const err = await driver(broken).signedUploadUrl(newDirectUploadKeys("answer", "pdf").pendingKey, { contentType: "application/pdf", maxBytes: 10, seconds: 60 }).catch((e: unknown) => e);
    expect((err as Error).message).toBe("Storage signed URL failed.");
    gcs.failNext.status = 500;
    const err2 = await driver().statPending(newDirectUploadKeys("answer", "pdf").pendingKey).catch((e: unknown) => e);
    expect((err2 as Error).message).toBe("Storage stat failed (HTTP 500).");
    for (const e of [err, err2]) expect(`${String(e)} ${(e as Error).stack}`).not.toMatch(/ya29|127\.0\.0\.1|Internal failure|PRIVATE KEY/);
  });
});

describe("configuration and CSP", () => {
  const BASE = { NODE_ENV: "test", ...testDatabaseEnv(), EXAM_OPTION_TOKEN_SECRET: "7e57".repeat(16) };
  const GCS = { STORAGE_DRIVER: "gcs", GCS_BUCKET: FILES, GCS_EVIDENCE_BUCKET: "test-proctoring-evidence", GCS_PROJECT_ID: PROJECT, GCS_AUTH_MODE: "adc" };

  it("proxy is the default; direct needs the gcs write driver and a strong ticket secret", () => {
    expect(parseEnv(BASE).UPLOAD_MODE).toBe("proxy");
    expect(parseEnv({ ...BASE, ...GCS, UPLOAD_MODE: "direct", UPLOAD_TICKET_SECRET: SECRET }).UPLOAD_MODE).toBe("direct");
    expect(() => parseEnv({ ...BASE, UPLOAD_MODE: "direct", UPLOAD_TICKET_SECRET: SECRET })).toThrow(/needs STORAGE_DRIVER "gcs"/);
    expect(() => parseEnv({ ...BASE, ...GCS, UPLOAD_MODE: "direct" })).toThrow(/UPLOAD_TICKET_SECRET is required/);
    expect(() => parseEnv({ ...BASE, ...GCS, UPLOAD_MODE: "direct", UPLOAD_TICKET_SECRET: "short" })).toThrow(/at least 32 random bytes/);
    expect(() => parseEnv({ ...BASE, UPLOAD_MODE: "browser" })).toThrow(/UPLOAD_MODE must be/);
    try {
      parseEnv({ ...BASE, ...GCS, UPLOAD_MODE: "direct", UPLOAD_TICKET_SECRET: "leakyleaky" });
    } catch (e) {
      expect(String(e)).not.toContain("leakyleaky");
    }
  });

  it("connect-src gains the GCS origin only in direct mode with gcs", () => {
    expect(directUploadOrigin({ UPLOAD_MODE: "direct", STORAGE_DRIVER: "gcs" })).toBe("https://storage.googleapis.com");
    expect(directUploadOrigin({ UPLOAD_MODE: "direct", STORAGE_DRIVER: "gcs", GCS_API_ENDPOINT: "http://127.0.0.1:4443/x" })).toBe("http://127.0.0.1:4443");
    expect(directUploadOrigin({ UPLOAD_MODE: "proxy", STORAGE_DRIVER: "gcs" })).toBeNull();
    expect(directUploadOrigin({ UPLOAD_MODE: "direct", STORAGE_DRIVER: "supabase" })).toBeNull();
    const csp = (connectOrigin: string | null) => contentSecurityPolicy({ nonce: "n", dev: false, upgradeInsecure: true, connectOrigin }).split("; ").find((d) => d.startsWith("connect-src"));
    expect(csp(null)).toBe("connect-src 'self'");
    expect(csp("https://storage.googleapis.com")).toBe("connect-src 'self' https://storage.googleapis.com");
  });
});

describe("direct uploads off (UPLOAD_MODE proxy, the default)", () => {
  it("ticket creation and completion refuse with DIRECT_UPLOADS_OFF before touching anything", async () => {
    vi.resetModules();
    vi.unstubAllEnvs();
    for (const [k, v] of Object.entries({ NODE_ENV: "test", ...testDatabaseEnv(), EXAM_OPTION_TOKEN_SECRET: "7e57".repeat(16), STORAGE_DRIVER: "memory" })) vi.stubEnv(k, v);
    try {
      const { createUploadTicket, completeDirectUpload } = await import("@/server/services/direct-uploads");
      const learner = { id: "u1", role: "LEARNER" } as never;
      await expect(createUploadTicket(learner, { purpose: "answer" })).rejects.toMatchObject({ code: "DIRECT_UPLOADS_OFF" });
      await expect(completeDirectUpload(learner, { purpose: "answer" })).rejects.toMatchObject({ code: "DIRECT_UPLOADS_OFF" });
    } finally {
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});

describe("browser helper: direct when allowed, otherwise the proxied route", () => {
  const file = new File([new Uint8Array(Buffer.from("a,b\n1,2\n"))], "w.csv", { type: "text/csv" });
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  // The client module pulls in React components: load it once, with time to spare on a busy machine.
  let uploadDirectOrProxied: typeof import("@/components/files/direct-upload").uploadDirectOrProxied;
  beforeAll(async () => {
    ({ uploadDirectOrProxied } = await import("@/components/files/direct-upload"));
  }, 60_000);

  it("falls back to the proxied multipart upload when the server says direct uploads are off", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const fetchMock = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(url), init });
      if (String(url) === "/api/uploads/tickets") return reply(409, { ok: false, code: "DIRECT_UPLOADS_OFF", error: "Direct uploads are not enabled." });
      return reply(200, { ok: true, data: { attachmentId: "a1" } });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const r = await uploadDirectOrProxied({ purpose: "answer", attemptId: "att", assessmentQuestionId: "q" }, { url: "/api/attempts/att/files", fields: { assessmentQuestionId: "q" } }, file);
      expect(r).toEqual({ ok: true, data: { attachmentId: "a1" } });
      expect(calls.map((c) => c.url)).toEqual(["/api/uploads/tickets", "/api/attempts/att/files"]);
      expect(calls[1].init?.body).toBeInstanceOf(FormData);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("direct: ticket, PUT with exactly the signed headers, then complete; a failed PUT is reported, not retried via the proxy", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    let putStatus = 200;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init });
        if (String(url) === "/api/uploads/tickets") return reply(200, { ok: true, data: { ticket: "ut1.x.y", upload: { url: "https://storage.example/b/k", method: "PUT", headers: { "content-type": "text/csv", "x-goog-if-generation-match": "0" } } } });
        if (String(url).startsWith("https://storage.example")) return new Response(null, { status: putStatus });
        return reply(200, { ok: true, data: { attachmentId: "a2" } });
      }),
    );
    try {
      const r = await uploadDirectOrProxied({ purpose: "material", paperQuestionId: "pq", description: "Chart" }, { url: "/api/files/materials", fields: {} }, file);
      expect(r).toEqual({ ok: true, data: { attachmentId: "a2" } });
      expect(calls.map((c) => c.url)).toEqual(["/api/uploads/tickets", "https://storage.example/b/k", "/api/uploads/complete"]);
      expect(JSON.parse(String(calls[0].init?.body))).toEqual({ purpose: "material", paperQuestionId: "pq", fileName: "w.csv", size: file.size });
      expect(calls[1].init).toMatchObject({ method: "PUT", headers: { "content-type": "text/csv", "x-goog-if-generation-match": "0" }, body: file });
      expect(JSON.parse(String(calls[2].init?.body))).toEqual({ purpose: "material", ticket: "ut1.x.y", description: "Chart" });

      calls.length = 0;
      putStatus = 403;
      const failed = await uploadDirectOrProxied({ purpose: "material", paperQuestionId: "pq" }, { url: "/api/files/materials", fields: {} }, file);
      expect(failed.ok).toBe(false);
      expect(calls.map((c) => c.url)).toEqual(["/api/uploads/tickets", "https://storage.example/b/k"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
