import { generateKeyPairSync } from "node:crypto";
import { GoogleAuth, type JWT } from "google-auth-library";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { evidenceImageOrigins } from "@/lib/security/csp";
import { parseEnv } from "@/server/env";
import { startFakeGcs } from "../support/fake-gcs-server";
import { testDatabaseEnv } from "../support/test-database-env";

/*
 * Storage selection (Task 3.2b): the write driver (STORAGE_DRIVER), read drivers
 * (STORAGE_READ_DRIVERS), files vs evidence providers, switching between Supabase and GCS in both
 * directions, unavailable drivers, deletion that can't reach a driver, and GCS evidence URLs.
 *
 * Real registry (storage/index.ts), real GCS driver against the fake GCS server (only its
 * credentials are replaced: in-memory, no Google account), the real Supabase driver against a small
 * fake of the Storage API (fetch stubbed), and a stub database. No request leaves 127.0.0.1.
 */

const FILES = "test-assessment-files";
const EVIDENCE = "test-proctoring-evidence";
const PROJECT = "test-project-123";
const SUPABASE = "https://example-project.supabase.co";
const SUPABASE_KEY = "service-role-key-for-tests";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let gcs: Awaited<ReturnType<typeof startFakeGcs>>;
const holder = vi.hoisted(() => ({ auth: undefined as unknown }));

// The registry builds GcsStorage from the environment; here it gets the in-memory test credentials.
vi.mock("@/server/storage/gcs", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/storage/gcs")>();
  class TestGcsStorage extends real.GcsStorage {
    constructor(opts: ConstructorParameters<typeof real.GcsStorage>[0]) {
      super({ ...opts, storageOptions: { authClient: holder.auth as GoogleAuth, retryOptions: { autoRetry: false } } });
    }
  }
  return { ...real, GcsStorage: TestGcsStorage };
});

const fakeDb = vi.hoisted(() => ({
  storedFile: { findUnique: vi.fn(), deleteMany: vi.fn() },
  assessmentAttempt: { findFirst: vi.fn() },
  proctoringEvidence: { findFirst: vi.fn() },
}));
vi.mock("@/server/db", () => ({ db: fakeDb }));
const audits = vi.hoisted(() => [] as unknown[]);
vi.mock("@/server/audit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/audit")>()),
  recordAudit: async (entry: unknown) => void audits.push(entry),
}));
vi.mock("@/server/services/proctor-assignments", async () => {
  const { ForbiddenError } = await import("@/lib/errors");
  return {
    assertCanProctor: async (actor: { role: string }) => {
      if (actor.role !== "ADMIN") throw new ForbiddenError();
    },
  };
});

/** Fake Supabase Storage API (objects per bucket); other hosts (the fake GCS server) pass through. */
const supabaseObjects = new Map<string, Buffer>();
const supabaseRequests: string[] = [];
const realFetch = globalThis.fetch;
async function supabaseFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(String(input));
  if (url.origin !== SUPABASE) return realFetch(input, init);
  const method = (init?.method ?? "GET").toUpperCase();
  supabaseRequests.push(`${method} ${url.pathname}`);
  const path = url.pathname.replace(/^\/storage\/v1\/object\//, "").replace(/^authenticated\//, "");
  if (method === "POST" && path.startsWith("sign/")) return Response.json({ signedURL: `/object/${path}?token=t` });
  if (method === "POST") {
    if (supabaseObjects.has(path)) return Response.json({ statusCode: "409", error: "Duplicate", message: "The resource already exists" }, { status: 400 });
    supabaseObjects.set(path, Buffer.from(await new Response(init?.body).arrayBuffer()));
    return Response.json({ Key: path });
  }
  if (method === "GET") {
    const o = supabaseObjects.get(path);
    return o ? new Response(new Uint8Array(o)) : Response.json({ statusCode: "404", error: "not_found", message: "Object not found" }, { status: 404 });
  }
  if (method === "DELETE") {
    const { prefixes } = JSON.parse(String(init?.body)) as { prefixes: string[] };
    for (const p of prefixes) supabaseObjects.delete(`${path}/${p}`);
    return Response.json([]);
  }
  return new Response("unexpected", { status: 500 });
}

const BASE = { NODE_ENV: "test", ...testDatabaseEnv(), EXAM_OPTION_TOKEN_SECRET: "7e57".repeat(16) };
// (The test GcsStorage replaces the auth client, so the mode here only satisfies validation.)
const GCS_ENV = () => ({ GCS_BUCKET: FILES, GCS_EVIDENCE_BUCKET: EVIDENCE, GCS_PROJECT_ID: PROJECT, GCS_AUTH_MODE: "adc", GCS_API_ENDPOINT: gcs.endpoint });
const SUPABASE_ENV = { SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SUPABASE_KEY, SUPABASE_EVIDENCE_BUCKET: "supabase-evidence" };

/** A fresh process's view: the environment is read again and no provider is cached. */
async function load(vars: Record<string, string>) {
  vi.resetModules();
  vi.unstubAllEnvs();
  for (const [k, v] of Object.entries({ ...BASE, ...vars })) vi.stubEnv(k, v);
  const storage = await import("@/server/storage");
  const files = await import("@/server/services/files");
  const evidence = await import("@/server/services/proctoring-evidence");
  return { ...storage, ...files, ...evidence };
}

const PDF = Buffer.from("%PDF-1.7 stored file");
const admin = { id: "admin-1", role: "ADMIN" } as never;

beforeAll(async () => {
  gcs = await startFakeGcs({ buckets: [FILES, EVIDENCE], publicKey });
  const auth = new GoogleAuth({ credentials: { client_email: "signer@test-project-123.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() }, scopes: ["https://www.googleapis.com/auth/devstorage.read_write"], projectId: PROJECT });
  ((await auth.getClient()) as JWT).credentials = { access_token: "ya29.test", token_type: "Bearer", expiry_date: Date.now() + 3_600_000 };
  holder.auth = auth;
});
afterAll(async () => {
  await gcs.close();
});

let errorSpy: MockInstance<typeof console.error>;
beforeEach(() => {
  vi.stubGlobal("fetch", supabaseFetch);
  supabaseObjects.clear();
  supabaseRequests.length = 0;
  for (const b of gcs.objects.values()) b.clear();
  gcs.requests.length = 0;
  gcs.failNext.status = null;
  audits.length = 0;
  for (const group of Object.values(fakeDb)) for (const fn of Object.values(group)) fn.mockReset();
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  errorSpy.mockRestore();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("provider selection", () => {
  it("the default is unchanged: local writes, nothing else is readable", async () => {
    const s = await load({});
    expect(s.storage().name).toBe("local");
    expect(s.storageFor("local")).toBe(s.storage());
    expect(() => s.storageFor("supabase")).toThrow(s.StorageUnavailableError);
    expect(() => s.storageFor("gcs")).toThrow('Storage driver "gcs" is not configured.');
  });

  it("memory and local keep one provider for files and evidence (as before)", async () => {
    const s = await load({ STORAGE_DRIVER: "memory" });
    expect(s.evidenceStorage()).toBe(s.storage());
    expect(s.evidenceStorageFor("memory")).toBe(s.storage());
  });

  it("gcs must be chosen explicitly, and evidence gets its own bucket", async () => {
    const s = await load({ STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    expect(s.storage().name).toBe("gcs");
    expect(s.evidenceStorage()).not.toBe(s.storage());
    const fileKey = s.newStorageKey("answer", "pdf");
    const evKey = s.newEvidenceKey("asmt_1", "att_1", "camera");
    await s.storage().put(fileKey, PDF);
    await s.evidenceStorage().put(evKey, Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg");
    expect([...gcs.objects.get(FILES)!.keys()]).toEqual([fileKey]);
    expect([...gcs.objects.get(EVIDENCE)!.keys()]).toEqual([evKey]);
    // GCS_BUCKET alone never selects GCS.
    expect((await load({ ...GCS_ENV() })).storage().name).toBe("local");
  });

  it("an unknown or tampered driver name is unavailable and never echoed", async () => {
    const s = await load({ STORAGE_DRIVER: "memory" });
    for (const bad of ["ftp", "", "GCS", "gcs ", "memory2", "../local"]) {
      const err = (() => {
        try {
          s.storageFor(bad);
        } catch (e) {
          return e;
        }
      })();
      expect(err).toBeInstanceOf(s.StorageUnavailableError);
      expect((err as Error).message).toBe('Storage driver "unknown" is not configured.');
    }
  });
});

describe("reading across drivers", () => {
  it("switching to GCS: old Supabase files stay readable from Supabase, new files go to GCS", async () => {
    const before = await load({ STORAGE_DRIVER: "supabase", ...SUPABASE_ENV });
    const oldKey = before.newStorageKey("answer", "pdf");
    await before.storage().put(oldKey, PDF);

    const after = await load({ STORAGE_DRIVER: "gcs", STORAGE_READ_DRIVERS: "supabase", ...GCS_ENV(), ...SUPABASE_ENV });
    expect(after.storage().name).toBe("gcs");
    expect(await after.storageFor("supabase").get(oldKey)).toEqual(PDF);
    const newKey = after.newStorageKey("answer", "pdf");
    await after.storage().put(newKey, PDF);
    expect(gcs.objects.get(FILES)!.has(newKey)).toBe(true);
    expect(supabaseObjects.has(`assessment-files/${newKey}`)).toBe(false);
  });

  it("rolling back to Supabase: files written to GCS stay readable from GCS", async () => {
    const onGcs = await load({ STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    const k = onGcs.newStorageKey("material", "pdf");
    await onGcs.storage().put(k, PDF);
    const ev = onGcs.newEvidenceKey("asmt_1", "att_1", "screen");
    await onGcs.evidenceStorage().put(ev, Buffer.from([0xff, 0xd8, 0xff]), "image/jpeg");

    const back = await load({ STORAGE_DRIVER: "supabase", STORAGE_READ_DRIVERS: "gcs", ...SUPABASE_ENV, ...GCS_ENV() });
    expect(back.storage().name).toBe("supabase");
    expect(await back.storageFor("gcs").get(k)).toEqual(PDF);
    expect(await back.evidenceStorageFor("gcs").get(ev)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
  });

  it("each file is read only from its recorded driver: missing there means missing, with no fallback", async () => {
    const s = await load({ STORAGE_DRIVER: "gcs", STORAGE_READ_DRIVERS: "supabase", ...GCS_ENV(), ...SUPABASE_ENV });
    const k = s.newStorageKey("answer", "pdf");
    await s.storage().put(k, PDF); // in GCS only
    gcs.requests.length = 0;
    await expect(s.storageFor("supabase").get(k)).rejects.toMatchObject({ code: "ENOENT" });
    expect(gcs.requests).toEqual([]); // GCS was never asked
    supabaseObjects.set(`assessment-files/${k}`, PDF);
    supabaseRequests.length = 0;
    gcs.objects.get(FILES)!.delete(k);
    await expect(s.storageFor("gcs").get(k)).rejects.toMatchObject({ code: "ENOENT" });
    expect(supabaseRequests).toEqual([]); // Supabase was never asked
  });

  it("a driver dropped from the configuration is unavailable — not replaced by the write driver", async () => {
    const s = await load({ STORAGE_DRIVER: "gcs", ...GCS_ENV(), ...SUPABASE_ENV });
    expect(() => s.storageFor("supabase")).toThrow(s.StorageUnavailableError);
    expect(() => s.evidenceStorageFor("supabase")).toThrow(s.StorageUnavailableError);
    expect(supabaseRequests).toEqual([]);
    expect(gcs.requests).toEqual([]);
  });

  it("readFile: an unavailable driver is 'not found' for the user and logged (file id and driver only)", async () => {
    const s = await load({ STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    fakeDb.storedFile.findUnique.mockResolvedValue({ id: "file-1", fileName: "a.pdf", extension: "pdf", mimeType: "application/pdf", sizeBytes: 3, storageKey: s.newStorageKey("answer", "pdf"), storageDriver: "supabase", purpose: "ANSWER" });
    await expect(s.readFile(admin, "file-1")).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(errorSpy.mock.calls[0][0]))).toEqual({ evt: "storage.read_unavailable", fileId: "file-1", driver: "supabase" });
    expect(supabaseRequests).toEqual([]);
  });
});

describe("deleting files whose driver can't be reached", () => {
  async function setup(driver: string, vars: Record<string, string>) {
    const s = await load(vars);
    const storageKey = s.newStorageKey("answer", "pdf");
    fakeDb.storedFile.findUnique.mockResolvedValue({ storageKey, storageDriver: driver, purpose: "ANSWER" });
    fakeDb.storedFile.deleteMany.mockResolvedValue({ count: 1 });
    return { s, storageKey };
  }

  it("an unconfigured driver: the row deletion stands, nothing throws, the object is logged as NOT deleted", async () => {
    const { s, storageKey } = await setup("supabase", { STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    await expect(s.deleteUnreferencedFiles(["file-1"], "admin-1")).resolves.toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ evt: "storage.object_not_deleted", fileId: "file-1", driver: "supabase", storageKey, reason: "driver-unavailable" });
    expect(line).not.toMatch(/key-for-tests|Bearer|https?:/);
    expect(audits).toEqual([expect.objectContaining({ action: "file.deleted", entityId: "file-1", metadata: { purpose: "ANSWER", objectDeleted: false } })]);
  });

  it("a failing delete is logged without the provider's message, and not claimed as deleted", async () => {
    const { s, storageKey } = await setup("gcs", { STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    gcs.failNext.status = 500;
    await expect(s.deleteUnreferencedFiles(["file-1"], null)).resolves.toBe(1);
    const line = String(errorSpy.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ evt: "storage.object_not_deleted", fileId: "file-1", driver: "gcs", storageKey, reason: "delete-failed" });
    expect(line).not.toContain(gcs.endpoint);
    expect(audits).toEqual([expect.objectContaining({ metadata: { purpose: "ANSWER", objectDeleted: false } })]);
  });

  it("a reachable driver deletes the object and says so", async () => {
    const { s, storageKey } = await setup("gcs", { STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    await s.storage().put(storageKey, PDF);
    await expect(s.deleteUnreferencedFiles(["file-1"], null)).resolves.toBe(1);
    expect(gcs.objects.get(FILES)!.has(storageKey)).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();
    expect(audits).toEqual([expect.objectContaining({ metadata: { purpose: "ANSWER", objectDeleted: true } })]);
  });

  it("a row still referenced is kept, and its object is never touched", async () => {
    const { s, storageKey } = await setup("gcs", { STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    await s.storage().put(storageKey, PDF);
    fakeDb.storedFile.deleteMany.mockResolvedValue({ count: 0 });
    await expect(s.deleteUnreferencedFiles(["file-1"], null)).resolves.toBe(0);
    expect(gcs.objects.get(FILES)!.has(storageKey)).toBe(true);
  });
});

describe("GCS evidence images", () => {
  async function withEvidence(driver: string) {
    const s = await load({ STORAGE_DRIVER: "gcs", ...GCS_ENV() });
    const storagePath = s.newEvidenceKey("asmt_1", "att_1", "camera");
    await s.evidenceStorage().put(storagePath, Buffer.from([0xff, 0xd8, 0xff, 0xe0]), "image/jpeg");
    fakeDb.assessmentAttempt.findFirst.mockResolvedValue({ id: "att_1" });
    fakeDb.proctoringEvidence.findFirst.mockResolvedValue({ storagePath, storageDriver: driver });
    return { s, storagePath };
  }

  it("an authorized viewer gets a 60-second V4 URL serving an inline JPEG from the evidence bucket", async () => {
    const { s, storagePath } = await withEvidence("gcs");
    const r = await s.evidenceImage(admin, "asmt_1", "att_1", "ev_1");
    const url = new URL((r as { url: string }).url);
    expect(url.pathname).toBe(`/${EVIDENCE}/${storagePath}`);
    expect(url.searchParams.get("X-Goog-Expires")).toBe(String(s.EVIDENCE_URL_SECONDS));
    expect(s.EVIDENCE_URL_SECONDS).toBe(60);
    expect(url.searchParams.get("response-content-type")).toBe("image/jpeg");
    expect(url.searchParams.get("response-content-disposition")).toBe("inline");
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("content-disposition")).toBe("inline");
  });

  it("no URL is made for an unauthorized viewer", async () => {
    const { s } = await withEvidence("gcs");
    const sign = vi.spyOn(s.evidenceStorage(), "signedUrl" as never);
    await expect(s.evidenceImage({ id: "l-1", role: "LEARNER" } as never, "asmt_1", "att_1", "ev_1")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(sign).not.toHaveBeenCalled();
  });

  it("evidence recorded with an unconfigured driver fails safely (no URL, no other provider asked)", async () => {
    const { s } = await withEvidence("supabase");
    await expect(s.evidenceImage(admin, "asmt_1", "att_1", "ev_1")).rejects.toBeInstanceOf(s.StorageUnavailableError);
    expect(supabaseRequests).toEqual([]);
  });

  it("the proctor pages' CSP allows images from every configured driver that signs URLs", () => {
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "local" })).toBeNull();
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "supabase", SUPABASE_URL: `${SUPABASE}/x` })).toBe(SUPABASE);
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "gcs" })).toBe("https://storage.googleapis.com");
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "gcs", STORAGE_READ_DRIVERS: "supabase", SUPABASE_URL: SUPABASE })).toBe(`${SUPABASE} https://storage.googleapis.com`);
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "supabase", STORAGE_READ_DRIVERS: " gcs ", SUPABASE_URL: SUPABASE })).toBe(`${SUPABASE} https://storage.googleapis.com`);
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "gcs", GCS_API_ENDPOINT: "http://localhost:4443/x" })).toBe("http://localhost:4443");
    // Supabase settings alone (driver not configured) add nothing.
    expect(evidenceImageOrigins({ STORAGE_DRIVER: "local", SUPABASE_URL: SUPABASE })).toBeNull();
  });
});

describe("GCS configuration", () => {
  // Parsed as an explicit source (parseEnv never reads process.env).
  const PROD = {
    NODE_ENV: "production",
    DATABASE_URL: "mysql://u:p@db.internal:3306/assessment",
    APP_URL: "https://assessments.example.org",
    EMAIL_PROVIDER: "outbox",
    REDIS_DRIVER: "memory",
    MALWARE_SCANNER: "none",
    // outbox/none are only allowed on staging (tested in security-phase2).
    DEPLOYMENT_STAGE: "staging",
    TRUST_PROXY: "true",
    EXAM_OPTION_TOKEN_SECRET: "cd".repeat(32),
    STORAGE_DRIVER: "gcs",
    GCS_BUCKET: "prod-assessment-files",
    GCS_EVIDENCE_BUCKET: "prod-proctoring-evidence",
    GCS_PROJECT_ID: "accredian-prod-1",
    GCS_AUTH_MODE: "vercel-oidc",
    GCP_WORKLOAD_IDENTITY_PROVIDER: "projects/123456789012/locations/global/workloadIdentityPools/vercel-pool/providers/vercel-oidc",
    GCP_SERVICE_ACCOUNT_EMAIL: "app-storage@accredian-prod-1.iam.gserviceaccount.com",
  };

  it("production accepts gcs with both buckets and the project; read drivers are parsed and de-duplicated", () => {
    expect(parseEnv(PROD)).toMatchObject({ STORAGE_DRIVER: "gcs", STORAGE_READ_DRIVERS: [], GCS_BUCKET: "prod-assessment-files" });
    const both = parseEnv({ ...PROD, STORAGE_READ_DRIVERS: " supabase, gcs ,supabase", SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SUPABASE_KEY });
    expect(both.STORAGE_READ_DRIVERS).toEqual(["supabase"]); // the write driver itself isn't listed again
  });

  it("gcs needs its files bucket, a separate evidence bucket and the project id — without echoing values", () => {
    expect(() => parseEnv({ ...PROD, GCS_BUCKET: undefined })).toThrow(/GCS_BUCKET is required/);
    expect(() => parseEnv({ ...PROD, GCS_EVIDENCE_BUCKET: undefined })).toThrow(/GCS_EVIDENCE_BUCKET is required/);
    expect(() => parseEnv({ ...PROD, GCS_EVIDENCE_BUCKET: "prod-assessment-files" })).toThrow(/different bucket/);
    expect(() => parseEnv({ ...PROD, GCS_PROJECT_ID: undefined })).toThrow(/GCS_PROJECT_ID is required/);
    try {
      parseEnv({ ...PROD, GCS_PROJECT_ID: undefined });
    } catch (e) {
      expect(String(e)).not.toContain("prod-assessment-files");
    }
    // Outside production too.
    expect(() => parseEnv({ ...BASE, STORAGE_DRIVER: "gcs", GCS_BUCKET: FILES })).toThrow(/GCS_EVIDENCE_BUCKET is required/);
  });

  it("refuses the emulator settings in production", () => {
    expect(() => parseEnv({ ...PROD, GCS_API_ENDPOINT: "http://localhost:4443" })).toThrow(/GCS_API_ENDPOINT is for a local emulator only/);
    expect(() => parseEnv({ ...PROD, STORAGE_EMULATOR_HOST: "http://localhost:4443" })).toThrow(/STORAGE_EMULATOR_HOST/);
    expect(parseEnv({ ...BASE, STORAGE_DRIVER: "gcs", ...{ GCS_BUCKET: FILES, GCS_EVIDENCE_BUCKET: EVIDENCE, GCS_PROJECT_ID: PROJECT, GCS_AUTH_MODE: "adc" }, GCS_API_ENDPOINT: "http://localhost:4443" }).GCS_API_ENDPOINT).toBe("http://localhost:4443");
  });

  it("GCS authentication: an explicit mode, its own settings only, and no key files in production", () => {
    const P = PROD as Record<string, string | undefined>;
    expect(parseEnv(PROD)).toMatchObject({ GCS_AUTH_MODE: "vercel-oidc", GCP_SERVICE_ACCOUNT_EMAIL: P.GCP_SERVICE_ACCOUNT_EMAIL });
    // The mode is never guessed, in production or outside it.
    expect(() => parseEnv({ ...PROD, GCS_AUTH_MODE: undefined })).toThrow(/GCS_AUTH_MODE is required/);
    expect(() => parseEnv({ ...BASE, STORAGE_DRIVER: "gcs", GCS_BUCKET: FILES, GCS_EVIDENCE_BUCKET: EVIDENCE, GCS_PROJECT_ID: PROJECT })).toThrow(/GCS_AUTH_MODE is required/);
    expect(() => parseEnv({ ...PROD, GCS_AUTH_MODE: "json-key" })).toThrow(/GCS_AUTH_MODE must be "vercel-oidc" or "adc"/);
    // vercel-oidc needs both settings, well-formed.
    expect(() => parseEnv({ ...PROD, GCP_WORKLOAD_IDENTITY_PROVIDER: undefined })).toThrow(/GCP_WORKLOAD_IDENTITY_PROVIDER is required/);
    expect(() => parseEnv({ ...PROD, GCP_SERVICE_ACCOUNT_EMAIL: undefined })).toThrow(/GCP_SERVICE_ACCOUNT_EMAIL is required/);
    expect(() => parseEnv({ ...PROD, GCP_WORKLOAD_IDENTITY_PROVIDER: "vercel-pool/vercel-oidc" })).toThrow(/GCP_WORKLOAD_IDENTITY_PROVIDER must look like/);
    expect(() => parseEnv({ ...PROD, GCP_SERVICE_ACCOUNT_EMAIL: "someone@example.com" })).toThrow(/GCP_SERVICE_ACCOUNT_EMAIL must be a service account email/);
    // adc with WIF settings is two identities at once: refused rather than one picked.
    expect(() => parseEnv({ ...PROD, GCS_AUTH_MODE: "adc" })).toThrow(/apply only to GCS_AUTH_MODE "vercel-oidc"/);
    const adc = { ...PROD, GCS_AUTH_MODE: "adc", GCP_WORKLOAD_IDENTITY_PROVIDER: undefined, GCP_SERVICE_ACCOUNT_EMAIL: undefined };
    expect(parseEnv(adc).GCS_AUTH_MODE).toBe("adc");
    // Production: no credentials file, and adc can't run on Vercel.
    expect(() => parseEnv({ ...PROD, GOOGLE_APPLICATION_CREDENTIALS: "/secrets/key.json" })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS must not be set in production/);
    expect(() => parseEnv({ ...adc, GOOGLE_APPLICATION_CREDENTIALS: "/secrets/key.json" })).toThrow(/GOOGLE_APPLICATION_CREDENTIALS must not be set/);
    expect(() => parseEnv({ ...adc, VERCEL: "1" })).toThrow(/"adc" does not work on Vercel/);
    expect(parseEnv({ ...PROD, VERCEL: "1" }).GCS_AUTH_MODE).toBe("vercel-oidc");
    // Messages never echo values.
    try {
      parseEnv({ ...PROD, GOOGLE_APPLICATION_CREDENTIALS: "/secrets/key.json", GCP_SERVICE_ACCOUNT_EMAIL: "leaky@example.com" });
    } catch (e) {
      expect(String(e)).not.toMatch(/secrets\/key\.json|leaky@example\.com/);
    }
  });

  it("every read driver must be configured too (production and development)", () => {
    expect(() => parseEnv({ ...PROD, STORAGE_READ_DRIVERS: "supabase" })).toThrow(/SUPABASE_URL is required/);
    expect(() => parseEnv({ ...PROD, STORAGE_DRIVER: "supabase", SUPABASE_URL: SUPABASE, SUPABASE_SERVICE_ROLE_KEY: SUPABASE_KEY, STORAGE_READ_DRIVERS: "gcs", GCS_PROJECT_ID: undefined })).toThrow(/GCS_PROJECT_ID is required/);
    expect(() => parseEnv({ ...PROD, STORAGE_READ_DRIVERS: "local" })).toThrow(/STORAGE_LOCAL_DIR/);
    expect(() => parseEnv({ ...BASE, STORAGE_READ_DRIVERS: "gcs" })).toThrow(/GCS_BUCKET is required/);
  });

  it("refuses unknown read drivers, memory as a read driver, and invalid names", () => {
    expect(() => parseEnv({ ...PROD, STORAGE_READ_DRIVERS: "s3" })).toThrow(/STORAGE_READ_DRIVERS may list only/);
    expect(() => parseEnv({ ...PROD, STORAGE_READ_DRIVERS: "memory" })).toThrow(/STORAGE_READ_DRIVERS may list only/);
    expect(() => parseEnv({ ...PROD, STORAGE_DRIVER: "s3" })).toThrow(/STORAGE_DRIVER/);
    expect(() => parseEnv({ ...PROD, GCS_BUCKET: "Bad Bucket!" })).toThrow(/GCS_BUCKET must be a bucket name/);
    expect(() => parseEnv({ ...PROD, GCS_PROJECT_ID: "x" })).toThrow(/GCS_PROJECT_ID must be/);
  });

  it("existing drivers are unchanged", () => {
    expect(parseEnv({ ...BASE }).STORAGE_DRIVER).toBe("local");
    expect(parseEnv({ ...BASE, STORAGE_DRIVER: "memory" }).STORAGE_READ_DRIVERS).toEqual([]);
    expect(() => parseEnv({ ...BASE, STORAGE_DRIVER: "supabase" })).toThrow(/SUPABASE_URL is required/);
  });
});
