# Google Cloud Storage driver, multi-driver reads (Task 3.2b) and authentication (Task 3.2d)

Status: **implemented, off by default.** Nothing changes unless `STORAGE_DRIVER=gcs` (writes) or
`STORAGE_READ_DRIVERS` containing `gcs` (reads) is set. Tested only against a local fake GCS server
with the real SDK. **No real GCS bucket, Google Cloud project, Workload Identity Federation setup or
Vercel deployment has been used or validated.** No files were migrated; no direct uploads exist yet.
Authentication (Task 3.2d, [below](#authentication-task-32d)) is tested only against local fakes of
Google STS and IAM Credentials; **real Workload Identity Federation is unproven until the staging
validation passes.**

## Runtime

- `@google-cloud/storage` **9.0.0** (pinned; installed with `--ignore-scripts`). It requires
  **Node.js 22+**, so `package.json` `engines.node` is now `>=22`. The intended production runtime
  remains **Node.js 24.x** (ARCHITECTURE_DESIGN.md).
- The SDK is loaded on first use of a GCS provider (dynamic import), not by every module that
  imports storage.

## Environment variables

| Variable | Meaning |
|---|---|
| `STORAGE_DRIVER` | Write driver: `local` (default), `memory` (tests), `supabase`, `gcs`. GCS is never chosen implicitly. |
| `STORAGE_READ_DRIVERS` | Comma-separated extra **read** drivers: `local`, `supabase`, `gcs` (not `memory`). The write driver needn't be listed. |
| `GCS_BUCKET` | Private bucket for files (materials, answers). Required when `gcs` is used. |
| `GCS_EVIDENCE_BUCKET` | Private bucket for proctoring evidence. Required when `gcs` is used; must differ from `GCS_BUCKET`. |
| `GCS_PROJECT_ID` | Project of the buckets. Required: the SDK would otherwise probe the metadata server for it on every request. |
| `GCS_AUTH_MODE` | `vercel-oidc` or `adc`. **Required** when `gcs` is used (write or read); never guessed. |
| `GCP_WORKLOAD_IDENTITY_PROVIDER` | `vercel-oidc` only: `projects/<project NUMBER>/locations/global/workloadIdentityPools/<pool>/providers/<provider>`. |
| `GCP_SERVICE_ACCOUNT_EMAIL` | `vercel-oidc` only: the service account impersonated for both buckets (`…@<project>.iam.gserviceaccount.com`). |
| `GCS_API_ENDPOINT` | Local emulator only. **Refused in production.** |
| `STORAGE_EMULATOR_HOST` | Not used by the app, but read by the SDK itself (it silently redirects all storage traffic). **Refused in production.** |

Validation (`src/server/env.ts`): every configured driver — write and read — must be complete, in
production and outside it (Supabase: URL + service-role key; GCS: both buckets, distinct, and the
project id and the auth settings below; local in production: absolute `STORAGE_LOCAL_DIR`). Messages
name the setting, never its value. No secret variable exists for GCS (the provider and service
account are identifiers). No service-account key or key file is read or documented.

## Provider selection (`src/server/storage/index.ts`)

- Two registries, files and evidence, each creating one provider per driver per process.
- `storage()` / `evidenceStorage()`: the write driver's provider.
- `storageFor(driver)` / `evidenceStorageFor(driver)`: the provider for a row's **recorded**
  `storageDriver`, if that driver is the write driver or in `STORAGE_READ_DRIVERS`. Otherwise
  `StorageUnavailableError` (an unknown name is reported as `"unknown"`, never echoed).
- **No fallback:** an object missing from its recorded driver is "not found"; no other provider is
  asked (tested both directions).
- Evidence buckets: GCS always uses `GCS_EVIDENCE_BUCKET`; Supabase uses `SUPABASE_EVIDENCE_BUCKET`
  when set (else the files bucket, as before); local and memory share the files provider (as before).

Switching and rollback:

| Situation | Settings |
|---|---|
| Move new writes to GCS, keep old files readable | `STORAGE_DRIVER=gcs`, `STORAGE_READ_DRIVERS=supabase` |
| Roll back writes to Supabase, keep GCS files readable | `STORAGE_DRIVER=supabase`, `STORAGE_READ_DRIVERS=gcs` |

Rows keep their recorded driver; nothing is rewritten.

## GCS driver (`src/server/storage/gcs.ts`)

- `put`: simple (non-resumable) upload with `ifGenerationMatch: 0` — **create-only**; an existing
  object is never replaced (`EEXIST`). No ACL or `predefinedAcl` is ever sent. Metadata:
  content type (default `application/octet-stream`), `Content-Disposition: attachment`,
  `Cache-Control: private, no-store`.
- `get`: download with the SDK's CRC32C check; missing object → `ENOENT`.
- `delete`: a missing object counts as deleted; a **missing bucket** does not (it's an error).
- `signedUrl(key, seconds, { contentType, disposition })`: V4, read-only, 1 s–7 days, with
  `response-content-type` / `response-content-disposition` (default `attachment`).
- Keys are validated by the same `assertKey` as the other drivers before any request.
- Errors are rebuilt from the HTTP status only (`Storage upload failed (HTTP 500).`, `Object not
  found.`, `Storage signed URL failed.`): no SDK message, URL, signed URL, token or bucket path.
- Retries: up to 2 (SDK default policy; create-only writes are idempotent).

## Evidence

`evidenceImage` still authorizes first (unchanged), then signs a **60-second** URL with
`Content-Type: image/jpeg` and `Content-Disposition: inline`. The route still redirects with
`Cache-Control: private, no-store` and `Referrer-Policy: no-referrer` (unchanged). The proctor
pages' CSP `img-src` now allows the signed-URL origin of every configured driver that signs URLs
(`evidenceImageOrigins` in `src/lib/security/csp.ts`, used by `src/proxy.ts`): the Supabase project
and/or `https://storage.googleapis.com` (or the emulator origin outside production). Retention is unchanged.

## Deletion

`deleteUnreferencedFiles` deletes the metadata row first (as before), then the object through
`deleteStoredObject`, which never throws. If the driver isn't configured or the delete fails, it
logs one structured line — `{"evt":"storage.object_not_deleted","fileId","driver","storageKey","reason":"driver-unavailable"|"delete-failed"}`
(opaque key; no credentials, URLs or content) — and the `file.deleted` audit records
`objectDeleted: false` (true only when the object was really deleted). These lines are the input
for a later orphan clean-up. `readFile` on an unavailable driver is still "not found" for the user,
and logs `{"evt":"storage.read_unavailable","fileId","driver"}`.

## Authentication (Task 3.2d)

Code: `src/server/storage/gcp-auth.ts` (`createGcpAuth`), `gcp-auth-error.ts`; wired in
`src/server/storage/index.ts`. Packages: `google-auth-library` **11.3.4** (now a direct, pinned
dependency; the same copy `@google-cloud/storage` uses) and `@vercel/oidc` **5.0.1** (pinned;
installed with `--ignore-scripts`).

### Modes — explicit, never a fallback

| `GCS_AUTH_MODE` | Where | Identity |
|---|---|---|
| `vercel-oidc` | Vercel Functions | Vercel OIDC token → Google STS (WIF) → impersonate `GCP_SERVICE_ACCOUNT_EMAIL` |
| `adc` | Cloud Run workers | The Cloud Run service's own service account (metadata server) |

### vercel-oidc flow (as implemented)

1. On the first GCS call (and on each refresh), the auth client asks for the subject token.
   `@vercel/oidc`'s **`getVercelOidcTokenSync()`** returns the current request's
   `x-vercel-oidc-token` header (via Vercel's request context), else `VERCEL_OIDC_TOKEN`.
   The async `getVercelOidcToken()` is deliberately **not** used: when no token is found it reads
   the Vercel CLI's stored login, calls the Vercel API and writes a token file — not wanted on a
   server. The token must be a JWT with a future `exp`; otherwise `GcpAuthError(oidc-token)` and
   no Google call is made.
2. `IdentityPoolClient` (built directly, with a `subject_token_supplier`; not from a credentials
   file) POSTs to `https://sts.googleapis.com/v1/token`: token-exchange grant, audience
   `//iam.googleapis.com/<GCP_WORKLOAD_IDENTITY_PROVIDER>`, subject token type
   `urn:ietf:params:oauth:token-type:jwt`, scope `cloud-platform`.
3. With the federated token it calls IAM Credentials
   `…/serviceAccounts/<GCP_SERVICE_ACCOUNT_EMAIL>:generateAccessToken` (scope `cloud-platform`,
   lifetime 3600 s).
4. GCS requests carry the impersonated token. V4 signed URLs are signed by IAM **`signBlob`** as
   the same service account (the email is taken from the impersonation URL, so the metadata server
   is never asked).
5. Caching (google-auth-library): the impersonated token is reused until 5 minutes before expiry;
   concurrent requests share one in-flight exchange; a failed exchange is not cached (the next
   request retries). Each refresh asks for the token of the request being handled at that moment.
6. **One auth client per process**, shared by the files and evidence providers (one service
   account for both buckets), created lazily on first GCS use.

No metadata-server or credentials-file lookup happens in this mode: `GoogleAuth` is given the
client and uses it as-is (tested with a watched fake metadata server and
`GOOGLE_APPLICATION_CREDENTIALS` pointing elsewhere).

### adc

`GoogleAuth({ scopes: [cloud-platform], projectId })`: on Cloud Run, the metadata server supplies
the service's own service account token; signed URLs use `signBlob` as that account (it needs
`iam.serviceAccounts.signBlob` on itself). Cloud Run configuration: deploy the worker with
`--service-account=<worker SA>`, set `GCS_AUTH_MODE=adc`, `GCS_PROJECT_ID`, the bucket variables,
and **no** `GCP_*` WIF variables and **no** `GOOGLE_APPLICATION_CREDENTIALS`.

### Validation (`src/server/env.ts`)

- `gcs` used (write or read) → `GCS_AUTH_MODE` required (everywhere, not only in production).
- `vercel-oidc` → `GCP_WORKLOAD_IDENTITY_PROVIDER` (format above) and `GCP_SERVICE_ACCOUNT_EMAIL`
  (service-account format) required.
- `adc` with either `GCP_*` variable → refused (two identities configured; none is picked).
- Production: `GOOGLE_APPLICATION_CREDENTIALS` refused; `adc` with `VERCEL` set refused
  (no metadata server on Vercel).

### Errors

Every failure is a `GcpAuthError` (`code: "GCP_AUTH"`, `stage`: `config` | `oidc-token` | `sts` |
`impersonate` | `token` | `sign`, optional HTTP `status`), e.g.
`Google Cloud authentication failed (sts, HTTP 400).` Google's messages, URLs and tokens are dropped
(an STS error from the library would otherwise carry the request, including the subject token).
The GCS driver passes these through unchanged, so an auth failure is distinguishable from a storage
failure. (The SDK re-wraps signing errors keeping only the message; the driver rebuilds the
`GcpAuthError` from that already-redacted message.)

### Responsibilities

| App (done here) | DevOps (not done; no cloud changes were made) |
|---|---|
| Token supply, exchange, impersonation, signing, caching, redaction, config validation | Create the WIF pool and OIDC provider, service accounts, buckets and IAM bindings |
| Refuse key files and ambiguous identities | Enable Vercel OIDC (team issuer mode) on the project |
| Tests with local fakes | Set the env vars per environment; run the staging validation |

### IAM prerequisites (per environment; staging and production use separate projects and identities)

- Workload identity pool + OIDC provider: issuer `https://oidc.vercel.com/<team-slug>` (team issuer
  mode), allowed audience `https://vercel.com/<team-slug>`, attribute mapping
  `google.subject = assertion.sub`, and an **attribute condition restricting to this project and
  environment** (e.g. on `assertion.owner`, `assertion.project`, `assertion.environment`).
  *These claim names and values are from Vercel's documentation and were not verified here.*
- On the app service account: `roles/iam.workloadIdentityUser` for the matching
  `principalSet://iam.googleapis.com/projects/<number>/locations/global/workloadIdentityPools/<pool>/…`
  (only the intended project/environment).
- The service account on itself: `roles/iam.serviceAccountTokenCreator` (for `signBlob`).
- On the two buckets only: object create/get/delete (see below).
- APIs enabled: IAM Credentials, Security Token Service, Cloud Storage.

### Staging validation (required before claiming WIF works)

1. Provision the staging pool/provider/SA/buckets/bindings above in the **staging** project.
2. Deploy a preview/staging build with `STORAGE_DRIVER=gcs`, `GCS_AUTH_MODE=vercel-oidc` and the
   staging `GCP_*`/`GCS_*` values.
3. Upload a file, download it, open proctoring evidence (signed URL), delete an unreferenced file.
4. Confirm in Cloud Audit Logs that STS, `generateAccessToken` and `signBlob` succeed as the staging
   SA, and that a token from another Vercel project/environment is refused by the attribute condition.
5. Negative checks: remove `workloadIdentityUser` → `GcpAuthError(impersonate, 403)`; remove
   `serviceAccountTokenCreator` → `GcpAuthError(sign, 403)`; logs contain no tokens.
6. Measure latency of the first request per instance (two token calls) and of signing.

## Required GCP setup (future; not provisioned)

- Two buckets in the approved region: uniform bucket-level access, **public access prevention
  enforced**, no `allUsers` / `allAuthenticatedUsers` bindings.
- App service account (impersonated via WIF from Vercel), on these two buckets only:
  `storage.objects.create`, `storage.objects.get`, `storage.objects.delete`
  (a custom role, or `roles/storage.objectUser` if a broader role is accepted).
- Signing without a key: the service account needs `iam.serviceAccounts.signBlob` on itself
  (`roles/iam.serviceAccountTokenCreator`). **The WIF credential configuration must use service
  account impersonation**: the SDK finds the signer's email from it; otherwise it falls back to
  probing the GCE metadata server and signing fails.
- Bucket CORS is not needed yet (no browser uploads; evidence is shown via `<img>`).

## Local development and tests

- Default development stays `local`; nothing needs Google.
- With an emulator (`GCS_API_ENDPOINT`), the SDK still authenticates every request through the
  configured mode: `adc` with local ADC (`gcloud auth application-default login`), or
  `vercel-oidc` with `VERCEL_OIDC_TOKEN` from `vercel env pull` (expires after about 12 hours;
  pull again). Not tried here.
- Tests (no credentials, no network beyond 127.0.0.1):
  - `tests/support/fake-gcs-server.ts`: an HTTP server implementing the JSON API calls the SDK makes
    (multipart upload with preconditions, media download with `x-goog-hash`, delete), and verifying
    V4 signed URLs (RSA signature, expiry, response headers) like GCS; unsigned access is refused.
  - `tests/unit/storage-gcs.test.ts` (18): the driver over the real SDK — create-only writes,
    overwrite refusal, reads, missing objects/bucket, deletes, key validation, retry, error
    redaction, signed URL validity, expiry, tampering, content type/disposition, private bucket.
  - `tests/unit/storage-registry.test.ts` (23): selection, separate evidence bucket, reads across
    Supabase and GCS in both directions (switch and rollback), no fallback, unknown/unconfigured
    drivers, deletion failure handling, `readFile` logging, GCS evidence URLs after authorization,
    CSP origins, configuration validation including the emulator settings refused in production.
  - `tests/support/fake-gcp-auth.ts`: fakes of Google STS, IAM Credentials `generateAccessToken`
    and `signBlob` (signing with a generated key that the fake GCS verifies), and a GCE metadata
    server that records every request. Error bodies echo the secrets they received, so redaction is
    actually tested.
  - `tests/unit/gcp-auth.test.ts` (18): the full vercel-oidc chain with the real libraries
    (request-context OIDC token, audience, token types, scope, impersonation, GCS bearer, signBlob
    signed URLs that work), token caching, concurrent requests (one exchange), refresh before expiry
    with the current request's token, `VERCEL_OIDC_TOKEN`, no credentials-file use, missing /
    expired / malformed OIDC token, STS 400, wrong audience, impersonation 403, signBlob 403 (all
    redacted), recovery after a failure, config errors, no metadata-server contact in vercel-oidc,
    adc via the metadata server (incl. signing), and one auth client shared by the files and
    evidence providers through the registry. The registry test file adds env validation for the
    auth settings.
  - The 3.2b driver tests use a freshly generated in-memory RSA key with a preset access token, so the SDK
    signs locally and never contacts Google. SDK quirk: `retryOptions.maxRetries: 0` is treated as
    "default"; tests use `autoRetry: false`.

## Not validated (needs a staging spike)

- Real GCS: precondition/412 behaviour, error messages (the missing-bucket check relies on GCS's
  "bucket does not exist" text), signed URL acceptance, latency.
- WIF on Vercel against real Google: the Vercel OIDC token's real claims and the provider's
  attribute condition, STS/IAM Credentials responses, `signBlob` latency and quota, the IAM roles
  above (see the staging validation steps). Whether the request context is available in every
  place the app touches GCS (e.g. `after()` callbacks or background work) — outside a request the
  token comes only from `VERCEL_OIDC_TOKEN`, if set.
- ADC on Cloud Run (no worker uses GCS yet).
- Next.js production build with the SDK bundled (`next build` cannot run in this OneDrive working
  copy; no `serverExternalPackages` entry was added).
- Large downloads still pass through the app (`/api/files/[id]` buffers the whole file); the
  Vercel response-size limit is unaddressed (Tasks 3.2c/3.2d).

## Direct browser uploads (Task 3.2e)

Status: **implemented, off by default** (`UPLOAD_MODE=proxy`). Tested only with the real SDK
against a local fake GCS server and PostgreSQL. **Real signed uploads to GCS (signature acceptance,
`x-goog-content-length-range`, CORS, browser behaviour) are unproven until the staging validation
below passes.** No schema or migration change was needed. Evidence uploads and all downloads are
unchanged.

Code: `src/server/services/direct-uploads.ts`, `src/server/files/upload-ticket.ts`,
`src/server/storage/gcs.ts` (`signedUploadUrl`, `statPending`, `getPending`, `promote`), routes
`POST /api/uploads/tickets` and `POST /api/uploads/complete`, browser helper
`src/components/files/direct-upload.ts` (used by the answer-file and material editors).

### Browser upload sequence

1. **Ticket** — `POST /api/uploads/tickets` (same-origin JSON): `purpose` (`answer` | `material`),
   `fileName`, `size`, and `attemptId` + `assessmentQuestionId` [+ `replaceAttachmentId`] or
   `paperQuestionId`. The server checks the role, ownership, open attempt (lock, deadline with
   auto-submit, pause, section limits), the question's file rules and count (or the draft paper),
   the type and the declared size, then returns `{ ticket, upload: { url, method: "PUT", headers,
   expiresAt }, maxBytes }`. With `UPLOAD_MODE=proxy` it answers **409 `DIRECT_UPLOADS_OFF`** and
   the browser uses the existing multipart route instead (the fallback).
2. **PUT** — the browser sends the file to `upload.url` with exactly `upload.headers`:
   `content-type` (the server's type for the extension), `x-goog-if-generation-match: 0`
   (create-only) and `x-goog-content-length-range: 1,<maxBytes>`. All three are signed (V4); a
   changed or missing header fails the signature. The URL is for `pending/<purpose>/<yyyy>/<mm>/<uuid>.<ext>`
   and expires after **15 minutes**.
3. **Complete** — `POST /api/uploads/complete` (same-origin JSON): `purpose`, `ticket`, and
   `attemptId` (answers) or `description` (materials). The server:
   - verifies the ticket (signature, expiry, user, purpose, attempt) and the key pair;
   - returns the earlier result if this ticket was already completed (replay / duplicate);
   - reads the pending object's **real size** (refused and deleted if over the limit, before
     downloading), then downloads **that generation** of it;
   - validates it with the same `validateUpload` rules as proxied uploads (extension, content
     magic bytes / text, size, no macros) — the browser's content type proves nothing — and
     malware-scans it;
   - **promotes** that generation to the final key `<purpose>/<yyyy>/<mm>/<uuid>.<ext>` with a
     create-only rewrite (`ifGenerationMatch: 0`) and the server's metadata (content type,
     `attachment`, `private, no-store`);
   - records the `StoredFile` (and attachment / material) in one transaction that re-checks the
     open-attempt and count rules or the draft paper; then deletes the pending object.

### Ticket security model

- Format `ut1.<payload>.<HMAC-SHA256>` (base64url), key derived from `UPLOAD_TICKET_SECRET` for this
  use only; constant-time comparison; one generic message for every failure.
- Payload: random ticket id, user id, purpose and context ids, pending + final key (one random
  UUID), sanitised file name, extension, content type, max bytes, issue and expiry times
  (**30 minutes**: the URL's 15 plus time to finish a slow upload). Its shape is validated even when
  the signature is good.
- Bound to its user (another user → refused), purpose and attempt; tampering, a different secret
  or expiry → refused. The ticket and URL hold **no credential**; the server's credentials never
  leave it.
- **One file per ticket**: the final key is unique in `stored_files` and promotion never
  overwrites, so a replay, a duplicate completion or a re-PUT through the same URL returns the
  first result. Concurrent completions: one wins; the others get the same result or 409 "already
  being completed".
- The ticket authorises nothing by itself: completion re-checks ownership, attempt state, deadline,
  rules and count. Pending keys never appear in `stored_files`, so no app route can serve a pending
  object (downloads are by file id only).

### Cleanup

| Case | What happens |
|---|---|
| Invalid, too large, infected, rule no longer met before promotion | pending object deleted |
| Recording fails after promotion (deadline passed, count reached, DB error) | final object deleted at once, pending deleted; if that delete fails: `{"evt":"storage.object_not_deleted","ticketId","purpose","storageKey","reason":"record-failed"}` |
| Pending delete fails | `{"evt":"storage.pending_not_deleted",…}` |
| Upload never completed (abandoned) | **bucket lifecycle rule** on `pending/` (DevOps; below) |

Log lines carry the ticket id and opaque key only — never the ticket, a URL, a token or content.

### Environment

| Variable | Meaning |
|---|---|
| `UPLOAD_MODE` | `proxy` (default) or `direct`. `direct` requires `STORAGE_DRIVER=gcs` and `UPLOAD_TICKET_SECRET` (checked in every environment). |
| `UPLOAD_TICKET_SECRET` | 32+ random bytes, hex or base64. A secret; different per environment. |

CSP: with `direct`, `connect-src` on the upload pages (`/learner/assessment/…`,
`/admin/import-questions/…`) also allows `https://storage.googleapis.com` (or the emulator origin).

### Bucket CORS (files bucket only; DevOps)

```json
[{ "origin": ["https://<app domain>"],
   "method": ["PUT"],
   "responseHeader": ["Content-Type"],
   "maxAgeSeconds": 3600 }]
```

One origin per environment (no `*`). The browser's preflight asks for `content-type`,
`x-goog-if-generation-match` and `x-goog-content-length-range`; GCS allows request headers on PUT
for listed origins — **verify in staging**. The evidence bucket needs no CORS.

### DevOps IAM prerequisites (in addition to Task 3.2d)

- The app service account on the files bucket: `storage.objects.create`, `storage.objects.get`,
  `storage.objects.delete` (already required); nothing more. Promotion is a rewrite (get on the
  source, create on the destination); `storage.objects.list` is not needed.
- `iam.serviceAccounts.signBlob` on itself (already required for signed URLs).
- Lifecycle rule on the files bucket: delete objects with prefix `pending/` older than **1 day**.
- Uniform bucket-level access and public access prevention stay enforced; no ACLs are ever sent.

### Staging validation checklist

1. Set `UPLOAD_MODE=direct`, `UPLOAD_TICKET_SECRET` (new), CORS and the lifecycle rule on the
   staging files bucket; deploy.
2. Learner: upload an answer file (small and near the question's limit); replace it; remove it.
   Admin: add a material. Confirm the browser PUT goes to `storage.googleapis.com` (DevTools) and the
   app request bodies are small JSON.
3. Confirm in the bucket: the final object has the server's content type, `attachment`,
   `private, no-store`; no `pending/` object remains after completion.
4. Negative: a file above the question limit (expect GCS 400 on PUT); PUT with a different
   `Content-Type` (403); a second PUT to the same URL (412); a renamed PNG as `.csv` (refused at
   completion, pending deleted); completion after the attempt deadline (refused, objects deleted);
   another learner's ticket (refused).
5. CORS: the PUT succeeds from the app origin and fails from another origin.
6. Abandon an upload (ticket + PUT, no completion); confirm the lifecycle rule deletes it.
7. Check logs: no tickets, signed URLs or tokens.
8. Measure completion latency for a large file (the server downloads the object once to validate it).

### Rollback

Set `UPLOAD_MODE=proxy` and redeploy: the ticket route answers 409 and the browser uses the proxied
routes again. Files uploaded directly are ordinary `StoredFile` rows on the `gcs` driver and stay
readable. Leave the CORS and lifecycle rules in place (harmless) or remove them afterwards.

### Limitations

- Completion downloads the object once (up to 50 MB for answers, 25 MB for materials) to validate
  and scan it: function memory and time, not the request-body limit, bound it.
- The size range header is enforced by GCS per its documentation; completion re-checks the real
  size regardless.
- A file uploaded but never completed is invisible to users and removed only by the lifecycle rule.
- `UPLOAD_MODE=proxy` costs one extra small request per upload (the 409 that triggers the fallback).
