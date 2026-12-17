# Phase 2 — Storage and Retention Design

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — superseded in part (2026-11-26).** The approved target architecture is [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x. The current roadmap is [IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) revision 3.
>
> **Superseded here:** references to PostgreSQL as the database that holds file metadata and audit records; under the approved design this is the system-of-record database (PostgreSQL during the baseline, MySQL 8.4 finally). Where this document conflicts with the approved design, the approved design applies.
>
> **Still useful as input:** the GCS bucket, signed-upload and retention design, which is consistent with ADR-004 and remains a proposal. The original text below is unchanged and kept as the record of this phase.

Labels: [CODE] [DOC] [A] [REC] [VAL]. GCS sources (2026-11-23): https://cloud.google.com/storage/pricing, …/docs/lifecycle, …/docs/soft-delete, …/docs/object-versioning, …/docs/uniform-bucket-level-access, …/docs/public-access-prevention, …/docs/bucket-lock, …/docs/access-control/signed-urls, …/docs/xml-api/reference-headers.

**Supabase Storage remains the live store** until an approved migration (Phase 4). This document designs the GCS target.

## 1. What is stored today [CODE]

| Category | Model / key | Size limits | Path today |
|---|---|---|---|
| Camera evidence | `ProctoringEvidence` (type CAMERA), key `proctoring/assessment/{a}/attempt/{t}/camera/{uuid}.jpg` (`src/server/storage/index.ts:38-41`) | ≤1 MB JPEG; 640×480 q0.7 (`src/lib/proctoring/evidence.ts:25,30`) | Browser → `/api/attempts/[id]/evidence` → storage |
| Screen evidence | same, `…/screen/…` | ≤1 MB; 1280×800 q0.6 (`evidence.ts:26`) | same |
| Learner answer attachments | `StoredFile` purpose ANSWER + `AnswerAttachment`; key `answer/YYYY/MM/{uuid}.{ext}` (`storage/index.ts:44-46`) | ≤50 MB (default 20 MB), ≤5 files (`src/lib/files/types.ts:64-65`) | Browser → `/api/attempts/[id]/files` (buffered, `src/server/files/http.ts:92-108`) |
| Question materials | `StoredFile` purpose MATERIAL + `PaperQuestionMaterial`; key `material/YYYY/MM/…` | ≤25 MB (`types.ts:52`) | `/api/files/materials` |
| Audit records | `audit_logs` table in **PostgreSQL** (not object storage) | — | — |
| Driver binding | `storageDriver` column on `stored_files` and `proctoring_evidence` (`prisma/schema.prisma:850,1073`); reads fail on mismatch (`storage/index.ts:193-205`) | — | — |

## 2. Buckets [REC]

| Bucket | Contents | Location | Settings |
|---|---|---|---|
| `aap-{env}-files` | `answers/…`, `materials/…`, `exports/…`, `pending/…` | asia-south1 (regional, Standard) | Uniform bucket-level access; public access prevention **enforced**; versioning **off**; soft delete **7 days** (default; billed [DOC soft-delete]) |
| `aap-{env}-evidence` | `camera/…`, `screen/…` | asia-south1 | UBLA; PAP enforced; versioning off; **soft delete disabled or 1–3 days** (privacy: deleted evidence should really go; decision D-9) |

**New key layout (new objects only) [REC]:**
- `camera/{yyyy}/{mm}/{assessmentId}/{attemptId}/{uuid}.jpg`
- `screen/{yyyy}/{mm}/{assessmentId}/{attemptId}/{uuid}.jpg`
- `answers/{yyyy}/{mm}/{uuid}.{ext}`, `materials/{yyyy}/{mm}/{uuid}.{ext}`
- `exports/{yyyy}/{mm}/{requestId}.{csv|pdf}`
- `pending/{uploadId}`

A category prefix comes first so lifecycle rules can target it (`matchesPrefix` [DOC lifecycle]). Migrated objects keep their old keys; `KEY_RE` (`src/server/storage/index.ts:34-35`) will accept both layouts (Phase 4 code change).

## 3. Upload and download flows

### 3.1 Evidence (unchanged path, new store)
The browser posts the ≤1 MB JPEG to the existing route, which is under the 4.5 MB limit. The server validates it (existing rules: own running attempt, JPEG magic bytes, ≥60 s gap, ≤200 per type: `src/server/services/proctoring-evidence.ts:44-76`) and writes to the evidence bucket with `sa-web` credentials. No signed upload is needed. [REC]

### 3.2 Answers and materials (direct upload)
```mermaid
sequenceDiagram
  participant B as Browser
  participant V as Vercel route
  participant DB as PostgreSQL
  participant G as GCS (files bucket)
  participant W as Worker
  B->>V: POST /api/uploads/sign {attemptId|questionId, fileName, size, type}
  V->>V: authorise (learner owns running attempt / admin edits draft paper); check type & size rules
  V->>DB: insert pending upload (id, owner, purpose, expected size/type, key pending/{id}) + enqueue nothing yet
  V-->>B: V4 signed PUT URL (5 min), headers: Content-Type, x-goog-content-length-range 0,max
  B->>G: PUT object
  B->>V: POST /api/uploads/finalize {uploadId}
  V->>DB: verify owner & status; enqueue files.finalize-upload in same tx
  W->>G: read object; validate magic bytes / macros / size; malware scan
  W->>G: copy to answers/... (or materials/...), delete pending/...
  W->>DB: create StoredFile + attachment (status CLEAN or NOT_SCANNED per scanner config)
  B->>V: poll / SSE: attachment ready
```
- **Signed PUT constraints:** `x-goog-content-length-range` [DOC reference-headers] plus the signed `Content-Type`. Expiry 5 min (maximum allowed 7 days [DOC signed-urls]).
- **Pending prefix:** lifecycle-deleted after 1 day.
- The existing validation code (`src/server/files/validate.ts:78` `validateUpload`) is reused by the worker, so there is no duplicate implementation. [REC]
- **Schema impact (later phases):** a pending-upload table and an attachment status. **Not implemented in this phase.**

### 3.3 Downloads
The existing access checks stay authoritative: `canRead` (`src/server/services/files.ts:234-268`), proctor assignment (`assertCanProctor`) and evidence ID matching (`proctoring-evidence.ts:112-120`). Only after they pass does the server return a **signed GET** with a 60 s expiry, matching `EVIDENCE_URL_SECONDS` (`proctoring-evidence.ts:36`). `response-content-disposition` is set server-side.

### 3.4 Cross-learner / cross-assessment protection
- Keys are server-generated, random UUIDs (not guessable).
- No principal has bucket `list` access except the worker.
- Signed URLs are bound to one key and expire quickly.
- Authorisation happens before signing, every time. A learner can only finalise uploads they own (DB check).
- Future multi-tenancy: an org prefix is added to every key and checked in `canRead`.

## 4. Retention [REC]

| Category | Retention | Mechanism | Backstop |
|---|---|---|---|
| Camera evidence | **12 months** from capture | Worker job `evidence.retention` deletes the **DB row first, then the object**, so no row ever points at a missing file (rows use `onDelete: Restrict` [CODE] `schema.prisma:1082-1083`) | Lifecycle Delete `age ≥ 395 days` on `camera/` |
| Screen evidence | **12 months** | same | `screen/` 395 days |
| Learner attachments | Same as the assessment record. **Decision D-9** (legal), e.g. retained with results | Manual/archive policy | none until decided |
| Question materials | While referenced by a paper version ([CODE] `deleteUnreferencedFiles`, `files.ts:73-88`) | Existing logic | none |
| Exports | 30 days | Lifecycle `exports/` age 30 | — |
| Pending uploads | 1 day | Lifecycle `pending/` age 1 | — |
| Audit records | In PostgreSQL. **Decision D-10** (legal); recommended ≥ 1 year (DPDP Rules 2025, Rules 6(1)(e) and 8(3), set a one-year minimum for logs, in force from about May 2027; counsel to confirm. CERT-In requires 180 days of system logs now) | DB policy (later) | — |

Bucket Lock / Object Retention Lock: **not used**. They would prevent required deletions [DOC bucket-lock]. [REC]

## 5. Storage volume estimate [A]

**Assumptions:**
- 8 exams per month, 60 minutes each, each exam a separate cohort of the scenario's concurrent size. Monthly learner-hours = concurrent × 8. **Concurrency is not monthly volume**; real cohorts must replace this.
- Snapshots every 3–5 min per stream ([CODE] `SNAPSHOT_WINDOW`, `evidence.ts:17`), so ≈15 per stream per hour.
- Camera ≈55 KB and screen ≈165 KB average (midpoints of the ranges documented in `evidence.ts:20-23`).
- Evidence per learner-hour: camera 15 × 55 KB ≈ 0.83 MB; screen 15 × 165 KB ≈ 2.48 MB; **total ≈ 3.3 MB**.
- Answer attachments: 1 MB per learner per exam (only some exams use file answers) [A].

| Scenario | Learner-hours/month | Camera/month | Screen/month | Evidence after 12 months (steady state) | Answers/month |
|---|---:|---:|---:|---:|---:|
| 100 concurrent | 800 | 0.66 GB | 1.98 GB | **31.7 GB** | 0.8 GB |
| 500 concurrent | 4,000 | 3.3 GB | 9.9 GB | **158 GB** | 4 GB |
| 1,000 concurrent | 8,000 | 6.6 GB | 19.8 GB | **317 GB** | 8 GB |

Calculation: evidence/month = learner-hours × 3.3 MB. Steady state = 12 × monthly volume, because 12-month retention removes the oldest month each month.

## 6. Storage costs (asia-south1) [DOC storage pricing]
| Item | Rate |
|---|---|
| Standard storage, regional | $0.020 per GiB-month |
| Class A ops (writes) | $0.005 per 1,000 |
| Class B ops (reads) | $0.0004 per 1,000 |
| Internet egress to Asia (signed downloads) | $0.12/GiB (first 1 TiB) [DOC https://cloud.google.com/vpc/network-pricing] |
| Same-region transfer to Cloud Run | free |

Resulting monthly figures: [COST_ESTIMATE.md](COST_ESTIMATE.md).
