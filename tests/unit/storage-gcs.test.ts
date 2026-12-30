import { generateKeyPairSync } from "node:crypto";
import { GoogleAuth, type JWT } from "google-auth-library";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { GcsStorage } from "@/server/storage/gcs";
import { assertKey, newEvidenceKey, newStorageKey } from "@/server/storage";
import { startFakeGcs } from "../support/fake-gcs-server";

/*
 * The GCS driver (Task 3.2b) with the REAL @google-cloud/storage client against a fake GCS server on
 * 127.0.0.1 (tests/support/fake-gcs-server.ts). No Google credentials or network: the client is
 * given an in-memory test signer (a generated RSA key, never written to disk) and a fixed access
 * token, so it neither fetches tokens nor probes for a project.
 */

const FILES = "test-assessment-files";
const EVIDENCE = "test-proctoring-evidence";
const PROJECT = "test-project-123";
const TOKEN = "ya29.FAKE-ACCESS-TOKEN-must-never-leak";
const SIGNER = "storage-signer@test-project-123.iam.gserviceaccount.com";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let clock = Date.now();
let gcs: Awaited<ReturnType<typeof startFakeGcs>>;

/**
 * Credentials held in memory only (the generated key is never written anywhere). The client's access
 * token is set up front, so no token is ever requested from Google; signing happens locally.
 */
let auth: GoogleAuth;
async function testAuth(key = privateKey.export({ type: "pkcs8", format: "pem" }).toString()) {
  const a = new GoogleAuth({ credentials: { client_email: SIGNER, private_key: key }, scopes: ["https://www.googleapis.com/auth/devstorage.read_write"], projectId: PROJECT });
  const client = (await a.getClient()) as JWT;
  client.credentials = { access_token: TOKEN, token_type: "Bearer", expiry_date: Date.now() + 3_600_000 };
  return a;
}

/** The driver against the fake server; `retries: 0` turns the SDK's retries off (it reads 0 as "default"). */
function driver(bucket = FILES, retries = 0) {
  const retryOptions = retries === 0 ? { autoRetry: false } : { maxRetries: retries };
  return new GcsStorage({ bucket, projectId: PROJECT, apiEndpoint: gcs.endpoint, assertKey, storageOptions: { authClient: auth, retryOptions } });
}

beforeAll(async () => {
  gcs = await startFakeGcs({ buckets: [FILES, EVIDENCE], publicKey, now: () => clock });
  auth = await testAuth();
});
afterAll(async () => {
  await gcs.close();
});
beforeEach(() => {
  clock = Date.now();
  gcs.requests.length = 0;
  gcs.failNext.status = null;
  for (const b of gcs.objects.values()) b.clear();
});

const key = () => newStorageKey("answer", "pdf");
const PDF = Buffer.from("%PDF-1.7 a test file");

describe("GcsStorage over the real SDK", () => {
  it("writes create-only, privately, with safe metadata, and reads the bytes back", async () => {
    const s = driver();
    const k = key();
    await s.put(k, PDF);
    const upload = gcs.requests.find((r) => r.method === "POST")!;
    expect(upload.path).toBe(`/upload/storage/v1/b/${FILES}/o`);
    expect(upload.query).toMatchObject({ uploadType: "multipart", name: k, ifGenerationMatch: "0" });
    expect(upload.query.predefinedAcl).toBeUndefined();
    expect(upload.metadata).toEqual({ contentType: "application/octet-stream", contentDisposition: "attachment", cacheControl: "private, no-store" });
    expect(upload.authorization).toBe(`Bearer ${TOKEN}`);
    expect(gcs.objects.get(FILES)!.get(k)!.acl).toBeUndefined();
    expect(await s.get(k)).toEqual(PDF);
    expect(s.name).toBe("gcs");
  });

  it("stores the given content type (evidence JPEGs)", async () => {
    const k = newEvidenceKey("asmt_1", "att_1", "camera");
    await driver(EVIDENCE).put(k, Buffer.from([0xff, 0xd8, 0xff, 0x00]), "image/jpeg");
    expect(gcs.objects.get(EVIDENCE)!.get(k)!.contentType).toBe("image/jpeg");
    expect(gcs.objects.get(FILES)!.size).toBe(0);
  });

  it("never overwrites: a second write to the same key is refused and the first object is kept", async () => {
    const s = driver();
    const k = key();
    await s.put(k, PDF);
    const err = await s.put(k, Buffer.from("%PDF-1.7 attacker")).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "Object already exists.", code: "EEXIST" });
    expect(await s.get(k)).toEqual(PDF);
  });

  it("reports a missing object as ENOENT", async () => {
    await expect(driver().get(key())).rejects.toMatchObject({ code: "ENOENT", message: "Object not found." });
  });

  it("deletes, and deleting a missing object succeeds (idempotent)", async () => {
    const s = driver();
    const k = key();
    await s.put(k, PDF);
    await s.delete(k);
    expect(gcs.objects.get(FILES)!.has(k)).toBe(false);
    await expect(s.delete(k)).resolves.toBeUndefined();
    expect(gcs.requests.filter((r) => r.method === "DELETE").map((r) => r.path)).toEqual([`/storage/v1/b/${FILES}/o/${encodeURIComponent(k)}`, `/storage/v1/b/${FILES}/o/${encodeURIComponent(k)}`]);
  });

  it("a missing bucket is an error, never 'not found' or 'already deleted'", async () => {
    const s = driver("no-such-bucket");
    await expect(s.delete(key())).rejects.toThrow("Storage delete failed (bucket not found).");
    const err = await s.get(key()).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: "Storage download failed (bucket not found)." });
    expect((err as { code?: unknown }).code).toBeUndefined();
  });

  it("refuses keys it didn't generate, before any request", async () => {
    const s = driver();
    for (const bad of ["../etc/passwd", "answer/2026/10/x.pdf", "other/2026/10/0b6f1f1e-3b55-4c39-9f53-6b3c1c0f8a11.pdf"]) {
      await expect(s.put(bad, PDF)).rejects.toThrow("Invalid storage key.");
      await expect(s.get(bad)).rejects.toThrow("Invalid storage key.");
      await expect(s.delete(bad)).rejects.toThrow("Invalid storage key.");
      await expect(s.signedUrl(bad, 60)).rejects.toThrow("Invalid storage key.");
    }
    expect(gcs.requests).toHaveLength(0);
  });

  it("retries a transient failure of a create-only (idempotent) write", async () => {
    const s = driver(FILES, 2);
    const k = key();
    gcs.failNext.status = 503;
    await s.put(k, PDF);
    expect(gcs.requests.filter((r) => r.method === "POST")).toHaveLength(2);
    expect(await s.get(k)).toEqual(PDF);
  });
});

describe("error redaction", () => {
  let errorSpy: MockInstance<typeof console.error>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  const leaks = (e: unknown) => {
    const text = `${String(e)} ${JSON.stringify(e)} ${(e as Error).stack ?? ""}`;
    return [TOKEN, gcs.endpoint, "127.0.0.1", "X-Goog-Signature", "Internal failure"].filter((s) => text.includes(s));
  };

  it.each([
    ["put", (s: GcsStorage, k: string) => s.put(k, PDF), "Storage upload failed (HTTP 500)."],
    ["get", (s: GcsStorage, k: string) => s.get(k), "Storage download failed (HTTP 500)."],
    ["delete", (s: GcsStorage, k: string) => s.delete(k), "Storage delete failed (HTTP 500)."],
  ])("a failed %s carries only the operation and status — no URL, token or server message", async (_op, run, message) => {
    gcs.failNext.status = 500;
    const err = await run(driver(), key()).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toBe(message);
    expect(leaks(err)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("a failed signing carries no details (and nothing is logged)", async () => {
    const broken = await testAuth("-----BEGIN PRIVATE KEY-----\nnot-a-key\n-----END PRIVATE KEY-----\n");
    const s = new GcsStorage({ bucket: FILES, projectId: PROJECT, apiEndpoint: gcs.endpoint, assertKey, storageOptions: { authClient: broken } });
    const err = await s.signedUrl(key(), 60).catch((e: unknown) => e);
    expect((err as Error).message).toBe("Storage signed URL failed.");
    expect(leaks(err)).toEqual([]);
    expect(errorSpy).not.toHaveBeenCalled();
  });
});

describe("V4 signed URLs", () => {
  async function stored(bucket = FILES) {
    const s = driver(bucket);
    const k = bucket === EVIDENCE ? newEvidenceKey("asmt_1", "att_1", "screen") : key();
    await s.put(k, PDF);
    return { s, k };
  }

  it("are V4, valid for exactly the requested seconds, signed by the signer, and work", async () => {
    const { s, k } = await stored();
    const url = new URL(await s.signedUrl(k, 60));
    expect(url.pathname).toBe(`/${FILES}/${k}`);
    expect(url.searchParams.get("X-Goog-Algorithm")).toBe("GOOG4-RSA-SHA256");
    expect(url.searchParams.get("X-Goog-Expires")).toBe("60");
    expect(url.searchParams.get("X-Goog-Credential")).toMatch(new RegExp(`^${SIGNER}/\\d{8}/auto/storage/goog4_request$`));
    expect(url.searchParams.get("X-Goog-SignedHeaders")).toBe("host");
    expect(url.searchParams.get("response-content-disposition")).toBe("attachment");
    expect(url.href).not.toContain(TOKEN);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PDF);
  });

  it("stop working when they expire", async () => {
    const { s, k } = await stored();
    const url = await s.signedUrl(k, 60);
    clock += 59_000;
    expect((await fetch(url)).status).toBe(200);
    clock += 2_000;
    expect((await fetch(url)).status).toBe(400);
  });

  it("serve the object with the signed content type and disposition (evidence: inline JPEG)", async () => {
    const { s, k } = await stored(EVIDENCE);
    const url = await s.signedUrl(k, 60, { contentType: "image/jpeg", disposition: "inline" });
    const res = await fetch(url);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(res.headers.get("content-disposition")).toBe("inline");
  });

  it("can't be altered: changing the object, expiry or disposition breaks the signature", async () => {
    const { s, k } = await stored();
    const other = key();
    await s.put(other, PDF);
    const url = new URL(await s.signedUrl(k, 60));
    const tampered = [
      (u: URL) => (u.pathname = `/${FILES}/${other}`),
      (u: URL) => u.searchParams.set("X-Goog-Expires", "604800"),
      (u: URL) => u.searchParams.set("response-content-disposition", "inline"),
    ];
    for (const change of tampered) {
      const u = new URL(url);
      change(u);
      expect((await fetch(u)).status).toBe(403);
    }
  });

  it("the bucket stays private: an unsigned object URL is refused", async () => {
    const { k } = await stored();
    expect((await fetch(`${gcs.endpoint}/${FILES}/${k}`)).status).toBe(403);
  });

  it("refuses lifetimes outside 1 second to 7 days", async () => {
    const { s, k } = await stored();
    for (const bad of [0, -1, 1.5, 7 * 24 * 3600 + 1]) await expect(s.signedUrl(k, bad)).rejects.toThrow("Invalid signed URL lifetime.");
  });
});
