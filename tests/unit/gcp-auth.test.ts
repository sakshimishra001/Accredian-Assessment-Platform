import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GcsStorage } from "@/server/storage/gcs";
import { createGcpAuth, GcpAuthError, gcpAuthSettings, vercelOidcSubjectToken, wifAudience, type GcpAuthSettings } from "@/server/storage/gcp-auth";
import { assertKey, newEvidenceKey, newStorageKey } from "@/server/storage";
import { fakeJwt, startFakeGcpAuth, startFakeMetadata } from "../support/fake-gcp-auth";
import { startFakeGcs } from "../support/fake-gcs-server";
import { testDatabaseEnv } from "../support/test-database-env";

/*
 * GCP authentication (Task 3.2d) with the REAL google-auth-library, @google-cloud/storage and
 * @vercel/oidc, against local fakes of Google STS, IAM Credentials (generateAccessToken, signBlob),
 * the GCE metadata server and GCS — all on 127.0.0.1. No Google or Vercel account, no network.
 *
 * The Vercel OIDC token reaches @vercel/oidc the way it does on Vercel: through the request context
 * (globalThis[Symbol.for("@vercel/request-context")]) as the x-vercel-oidc-token header.
 */

const PROVIDER = "projects/123456789012/locations/global/workloadIdentityPools/vercel-pool/providers/vercel-oidc";
const SA = "app-storage@test-project-123.iam.gserviceaccount.com";
const PROJECT = "test-project-123";
const FILES = "test-assessment-files";
const EVIDENCE = "test-proctoring-evidence";
const METADATA_TOKEN = "ya29.METADATA-TOKEN";
const REQ_CONTEXT = Symbol.for("@vercel/request-context");

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
let sts: Awaited<ReturnType<typeof startFakeGcpAuth>>;
let gcs: Awaited<ReturnType<typeof startFakeGcs>>;
let metadata: Awaited<ReturnType<typeof startFakeMetadata>>;

let n = 0;
/** A fresh Vercel-OIDC-shaped token that the fake STS accepts. */
function oidcToken(expSeconds = Math.floor(Date.now() / 1000) + 3600) {
  const t = fakeJwt({ iss: "https://oidc.vercel.com/team", sub: "owner:team:project:app:environment:production", aud: "https://vercel.com/team", exp: expSeconds, n: ++n });
  sts.acceptedSubjectTokens.add(t);
  return t;
}
/** As on Vercel: the token arrives as the request's x-vercel-oidc-token header. */
function inRequest(token: string | null) {
  (globalThis as Record<symbol, unknown>)[REQ_CONTEXT] = { get: () => ({ headers: token ? { "x-vercel-oidc-token": token } : {} }) };
}

const SETTINGS: GcpAuthSettings = { mode: "vercel-oidc", projectId: PROJECT, workloadIdentityProvider: PROVIDER, serviceAccountEmail: SA };
const auth = (s: Partial<GcpAuthSettings> = {}) => createGcpAuth({ ...SETTINGS, ...s }, { stsTokenUrl: `${sts.url}/v1/token`, iamCredentialsUrl: sts.url });
const driver = (a: ReturnType<typeof auth>, bucket = FILES) =>
  new GcsStorage({ bucket, projectId: PROJECT, apiEndpoint: gcs.endpoint, assertKey, auth: async () => a, storageOptions: { retryOptions: { autoRetry: false } } });
const PDF = Buffer.from("%PDF-1.7 a test file");

/** Everything an error exposes: none of it may hold a token, URL or Google's message. */
const exposed = (e: unknown) => `${String(e)} ${JSON.stringify(e)} ${(e as Error).stack ?? ""} ${JSON.stringify(Object.entries(e as object))}`;
function leaks(e: unknown, secrets: string[]) {
  const text = exposed(e);
  return [...secrets, sts.url, "127.0.0.1", "invalid_grant", "Permission", "sts-access-", "sa-access-"].filter((s) => text.includes(s));
}

beforeAll(async () => {
  sts = await startFakeGcpAuth({ audience: wifAudience(PROVIDER), serviceAccount: SA, privateKey });
  gcs = await startFakeGcs({ buckets: [FILES, EVIDENCE], publicKey });
  metadata = await startFakeMetadata({ serviceAccount: SA, accessToken: METADATA_TOKEN });
});
afterAll(async () => {
  await Promise.all([sts.close(), gcs.close(), metadata.close()]);
});
beforeEach(() => {
  // Point every way of finding other credentials at things we watch or that are empty.
  vi.stubEnv("GCE_METADATA_HOST", metadata.url.replace("http://", ""));
  vi.stubEnv("CLOUDSDK_CONFIG", mkdtempSync(join(tmpdir(), "no-gcloud-")));
  vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
  vi.stubEnv("VERCEL_OIDC_TOKEN", "");
  vi.stubEnv("VERCEL_OIDC_TOKEN_FILE", "");
  sts.requests.length = 0;
  gcs.requests.length = 0;
  metadata.hits.length = 0;
  Object.assign(sts.counts, { sts: 0, impersonate: 0, sign: 0 });
  Object.assign(sts.fail, { sts: null, impersonate: null, sign: null });
  Object.assign(sts.settings, { saTokenLifetimeMs: 3_600_000, stsDelayMs: 0 });
});
afterEach(() => {
  delete (globalThis as Record<symbol, unknown>)[REQ_CONTEXT];
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("vercel-oidc: Vercel OIDC → STS → impersonation → GCS", () => {
  it("exchanges the request's OIDC token for the WIF audience, impersonates the service account, and uses that token for GCS", async () => {
    const token = oidcToken();
    inRequest(token);
    const s = driver(auth());
    const k = newStorageKey("answer", "pdf");
    await s.put(k, PDF);
    expect(await s.get(k)).toEqual(PDF);

    const [exchange, impersonate] = sts.requests;
    expect(exchange.path).toBe("/v1/token");
    expect(exchange.body).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      audience: `//iam.googleapis.com/${PROVIDER}`,
      subject_token: token,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "https://www.googleapis.com/auth/cloud-platform",
    });
    expect(impersonate.path).toBe(`/v1/projects/-/serviceAccounts/${SA}:generateAccessToken`);
    expect(impersonate.authorization).toBe("Bearer sts-access-1");
    expect(impersonate.body).toMatchObject({ scope: ["https://www.googleapis.com/auth/cloud-platform"] });
    // GCS sees only the impersonated service account's token.
    expect(gcs.requests.map((r) => r.authorization)).toEqual(["Bearer sa-access-1", "Bearer sa-access-1"]);
    expect(sts.counts).toEqual({ sts: 1, impersonate: 1, sign: 0 });
    expect(metadata.hits).toEqual([]);
  });

  it("signs V4 URLs through IAM signBlob as the service account; the URL works", async () => {
    inRequest(oidcToken());
    const s = driver(auth(), EVIDENCE);
    const k = newEvidenceKey("asmt_1", "att_1", "camera");
    await s.put(k, PDF, "image/jpeg");
    const url = new URL(await s.signedUrl(k, 60, { contentType: "image/jpeg", disposition: "inline" }));
    expect(url.searchParams.get("X-Goog-Credential")).toMatch(new RegExp(`^${SA}/\\d{8}/auto/storage/goog4_request$`));
    const blob = sts.requests.find((r) => r.path.endsWith(":signBlob"))!;
    expect(blob.path).toBe(`/v1/projects/-/serviceAccounts/${SA}:signBlob`);
    expect(blob.authorization).toBe("Bearer sa-access-1");
    expect((await fetch(url)).status).toBe(200);
    expect(metadata.hits).toEqual([]);
  });

  it("caches the token: many requests, one exchange", async () => {
    inRequest(oidcToken());
    const s = driver(auth());
    for (let i = 0; i < 4; i++) await s.put(newStorageKey("answer", "pdf"), PDF);
    expect(sts.counts).toMatchObject({ sts: 1, impersonate: 1 });
  });

  it("concurrent requests share one exchange", async () => {
    inRequest(oidcToken());
    sts.settings.stsDelayMs = 150;
    const a = auth();
    const tokens = await Promise.all(Array.from({ length: 8 }, () => a.getAccessToken()));
    expect(new Set(tokens)).toEqual(new Set(["sa-access-1"]));
    expect(sts.counts).toMatchObject({ sts: 1, impersonate: 1 });
  });

  it("refreshes before expiry, asking for the CURRENT request's OIDC token", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    sts.settings.saTokenLifetimeMs = 10 * 60_000;
    const first = oidcToken(Math.floor(Date.now() / 1000) + 7200);
    inRequest(first);
    const a = auth();
    expect(await a.getAccessToken()).toBe("sa-access-1");
    vi.setSystemTime(Date.now() + 4 * 60_000); // 6 minutes left: still cached
    expect(await a.getAccessToken()).toBe("sa-access-1");
    const second = oidcToken(Math.floor(Date.now() / 1000) + 7200);
    inRequest(second);
    vi.setSystemTime(Date.now() + 2 * 60_000); // 4 minutes left: inside the 5-minute refresh window
    expect(await a.getAccessToken()).toBe("sa-access-2");
    expect(sts.requests.filter((r) => r.path === "/v1/token").map((r) => r.body.subject_token)).toEqual([first, second]);
  });

  it("uses VERCEL_OIDC_TOKEN when there is no request context (local development)", async () => {
    vi.stubEnv("VERCEL_OIDC_TOKEN", oidcToken());
    expect(await auth().getAccessToken()).toBe("sa-access-1");
  });

  it("never reads a credentials file, even if GOOGLE_APPLICATION_CREDENTIALS is set", async () => {
    vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", join(tmpdir(), "does-not-exist", "key.json"));
    inRequest(oidcToken());
    expect(await auth().getAccessToken()).toBe("sa-access-1");
    expect(metadata.hits).toEqual([]);
  });
});

describe("vercel-oidc: failures are explicit, redacted, and never fall back", () => {
  it("no OIDC token: a clear error, no exchange, no metadata server", async () => {
    inRequest(null);
    const err = await driver(auth()).get(newStorageKey("answer", "pdf")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GcpAuthError);
    expect(err).toMatchObject({ stage: "oidc-token", code: "GCP_AUTH" });
    expect((err as Error).message).toMatch(/no Vercel OIDC token is available/);
    expect(sts.counts.sts).toBe(0);
    expect(gcs.requests).toHaveLength(0);
    expect(metadata.hits).toEqual([]);
  });

  it("an expired or malformed OIDC token is refused before calling STS", async () => {
    const expired = oidcToken(Math.floor(Date.now() / 1000) - 10);
    inRequest(expired);
    await expect(auth().getAccessToken()).rejects.toMatchObject({ stage: "oidc-token", message: expect.stringMatching(/expired/) });
    inRequest("not-a-jwt");
    await expect(auth().getAccessToken()).rejects.toMatchObject({ stage: "oidc-token", message: expect.stringMatching(/not a JWT/) });
    expect(() => vercelOidcSubjectToken()).toThrow(GcpAuthError);
    expect(sts.counts.sts).toBe(0);
    expect(metadata.hits).toEqual([]);
  });

  it("STS refusal (wrong audience / untrusted token, HTTP 400): stage and status only", async () => {
    const token = oidcToken();
    sts.acceptedSubjectTokens.delete(token); // e.g. the provider's attribute condition refuses it
    inRequest(token);
    const err = await driver(auth()).put(newStorageKey("answer", "pdf"), PDF).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GcpAuthError);
    expect((err as Error).message).toBe("Google Cloud authentication failed (sts, HTTP 400).");
    expect(leaks(err, [token])).toEqual([]);
    expect(sts.counts.impersonate).toBe(0);
    expect(metadata.hits).toEqual([]);
  });

  it("a different pool provider is a different audience, which STS refuses", async () => {
    inRequest(oidcToken());
    const other = auth({ workloadIdentityProvider: PROVIDER.replace("vercel-pool", "other-pool") });
    await expect(other.getAccessToken()).rejects.toMatchObject({ stage: "sts", status: 400 });
    expect(sts.requests[0].body.audience).toBe(`//iam.googleapis.com/${PROVIDER.replace("vercel-pool", "other-pool")}`);
  });

  it("impersonation denied (HTTP 403): stage and status only", async () => {
    const token = oidcToken();
    inRequest(token);
    sts.fail.impersonate = { status: 403 };
    const err = await auth().getAccessToken().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GcpAuthError);
    expect((err as Error).message).toBe("Google Cloud authentication failed (impersonate, HTTP 403).");
    expect(leaks(err, [token])).toEqual([]);
    expect(metadata.hits).toEqual([]);
  });

  it("signBlob denied (HTTP 403): no URL, stage and status only", async () => {
    const token = oidcToken();
    inRequest(token);
    sts.fail.sign = { status: 403 };
    const err = await driver(auth()).signedUrl(newStorageKey("answer", "pdf"), 60).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GcpAuthError);
    expect((err as Error).message).toBe("Google Cloud authentication failed (sign, HTTP 403).");
    expect(leaks(err, [token])).toEqual([]);
    // No OIDC token while signing: the same explicit error as for other operations.
    inRequest(null);
    const noToken = await driver(auth()).signedUrl(newStorageKey("answer", "pdf"), 60).catch((e: unknown) => e);
    expect(noToken).toMatchObject({ stage: "oidc-token", message: expect.stringMatching(/no Vercel OIDC token/) });
    expect(metadata.hits).toEqual([]);
  });

  it("a later request recovers once the cause is fixed (failures aren't cached)", async () => {
    inRequest(oidcToken());
    sts.fail.sts = { status: 500 };
    const a = auth();
    await expect(a.getAccessToken()).rejects.toMatchObject({ stage: "sts", status: 500 });
    sts.fail.sts = null;
    expect(await a.getAccessToken()).toMatch(/^sa-access-/);
  });
});

describe("configuration", () => {
  it("vercel-oidc needs the provider and the service account; the mode and project are required", () => {
    expect(() => createGcpAuth({ ...SETTINGS, workloadIdentityProvider: undefined })).toThrow(/GCP_WORKLOAD_IDENTITY_PROVIDER is not set/);
    expect(() => createGcpAuth({ ...SETTINGS, serviceAccountEmail: undefined })).toThrow(/GCP_SERVICE_ACCOUNT_EMAIL is not set/);
    expect(() => createGcpAuth({ ...SETTINGS, mode: "json-key" as never })).toThrow(/unknown GCS_AUTH_MODE/);
    expect(() => gcpAuthSettings({ GCS_AUTH_MODE: undefined, GCS_PROJECT_ID: PROJECT, GCP_WORKLOAD_IDENTITY_PROVIDER: undefined, GCP_SERVICE_ACCOUNT_EMAIL: undefined })).toThrow(GcpAuthError);
    expect(() => gcpAuthSettings({ GCS_AUTH_MODE: "adc", GCS_PROJECT_ID: undefined, GCP_WORKLOAD_IDENTITY_PROVIDER: undefined, GCP_SERVICE_ACCOUNT_EMAIL: undefined })).toThrow(/GCS_PROJECT_ID/);
  });
});

describe("adc (Cloud Run workers)", () => {
  it("uses the service's own identity from the metadata server, never STS", async () => {
    const s = driver(auth({ mode: "adc", workloadIdentityProvider: undefined, serviceAccountEmail: undefined }));
    const k = newStorageKey("answer", "pdf");
    await s.put(k, PDF);
    expect(gcs.requests[0].authorization).toBe(`Bearer ${METADATA_TOKEN}`);
    expect(metadata.hits).toContain("/computeMetadata/v1/instance/service-accounts/default/token");
    expect(sts.counts).toMatchObject({ sts: 0, impersonate: 0 });
  });

  it("signs URLs as that service account through signBlob", async () => {
    sts.saTokens.add(METADATA_TOKEN);
    const s = driver(auth({ mode: "adc", workloadIdentityProvider: undefined, serviceAccountEmail: undefined }));
    const k = newStorageKey("answer", "pdf");
    await s.put(k, PDF);
    const url = await s.signedUrl(k, 60);
    expect(sts.requests.find((r) => r.path.endsWith(":signBlob"))?.authorization).toBe(`Bearer ${METADATA_TOKEN}`);
    expect((await fetch(url)).status).toBe(200);
  });
});

describe("one auth client for the files and evidence buckets", () => {
  it("the registry creates it once and both providers use the same token", async () => {
    vi.resetModules();
    const created = vi.fn();
    vi.doMock("@/server/storage/gcp-auth", async (importOriginal) => {
      const real = await importOriginal<typeof import("@/server/storage/gcp-auth")>();
      return {
        ...real,
        createGcpAuth: (s: GcpAuthSettings) => {
          created(s);
          return real.createGcpAuth(s, { stsTokenUrl: `${sts.url}/v1/token`, iamCredentialsUrl: sts.url });
        },
      };
    });
    const vars = {
      NODE_ENV: "test",
      ...testDatabaseEnv(),
      EXAM_OPTION_TOKEN_SECRET: "7e57".repeat(16),
      STORAGE_DRIVER: "gcs",
      GCS_BUCKET: FILES,
      GCS_EVIDENCE_BUCKET: EVIDENCE,
      GCS_PROJECT_ID: PROJECT,
      GCS_API_ENDPOINT: gcs.endpoint,
      GCS_AUTH_MODE: "vercel-oidc",
      GCP_WORKLOAD_IDENTITY_PROVIDER: PROVIDER,
      GCP_SERVICE_ACCOUNT_EMAIL: SA,
    };
    for (const [k, v] of Object.entries(vars)) vi.stubEnv(k, v);
    try {
      const registry = await import("@/server/storage");
      registry.resetStorageProvidersForTests();
      inRequest(oidcToken());
      await Promise.all([registry.storage().put(registry.newStorageKey("answer", "pdf"), PDF), registry.evidenceStorage().put(registry.newEvidenceKey("a", "b", "camera"), PDF, "image/jpeg")]);
      expect(created).toHaveBeenCalledTimes(1);
      expect(created).toHaveBeenCalledWith({ mode: "vercel-oidc", projectId: PROJECT, workloadIdentityProvider: PROVIDER, serviceAccountEmail: SA });
      expect(sts.counts).toMatchObject({ sts: 1, impersonate: 1 });
      expect(new Set(gcs.requests.map((r) => r.path.split("/")[5]))).toEqual(new Set([FILES, EVIDENCE]));
      expect(new Set(gcs.requests.map((r) => r.authorization))).toEqual(new Set(["Bearer sa-access-1"]));
    } finally {
      vi.doUnmock("@/server/storage/gcp-auth");
      vi.resetModules();
    }
  });
});
