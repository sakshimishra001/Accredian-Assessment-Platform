# P0 production-readiness handover

Audience: the engineering team that will connect the Accredian Assessment Platform to production infrastructure.

**Setting up staging? Start with [STAGING-HANDOVER.md](STAGING-HANDOVER.md)** (checklist: resources, settings, first deploy, sign-off checks).

Source documents: *Production Readiness Review* and *P0 Blocker Remediation Plan* (both 21 December 2026, based on commit `411bfd6`). This document records what the application team implemented for each P0 work package (WP1–WP8), what was tested, and what engineering still has to do.

**Status legend**
- **A**: implemented and validated locally, with no engineering dependency.
- **B**: implemented; validation needs cloud access (engineering).
- **C**: engineering-owned (infrastructure, permissions, approvals or operations).
- **CI (DB)**: the MySQL 8.4 suites now run in GitHub Actions (`.github/workflows/ci.yml`). **Run 52291071093 on `c0fdadc` (28 Dec 2026): all green.** Integration 720/720 + worker 7/7, outbox lease suite, quality job (typecheck, lint, unit, build, audit). Burst tests: 200 learners started with 0 failures (slowest 1.1 s), and 200 started, autosaved 5 times and submitted with every answer kept. Older "Pending (DB)" markers below are superseded by this run; see [CI fixes](#ci-fixes-28-dec-2026).

Environment variables are listed by **name only**. Never commit values.

## Summary

| WP | Blocker | Status on our side | Engineering still needed |
|---|---|---|---|
| WP1 | Vulnerable dependencies | Code done; **CI green on MySQL** | Rebuild images |
| WP2 | Client IP from forged `X-Forwarded-For` | **Done locally** (A); staging check pending (B) | Set `TRUST_PROXY_HOPS`, confirm on Cloud Run |
| WP3 | Email delivery | **Done** (A, fake relay); outbox MySQL tests **pass in CI**; real relay pending (B) | Workspace relay, SPF/DKIM/DMARC, rebuild worker |
| WP4 | Malware scanning | **Done locally** (A, fake clamd); real ClamAV pending (B) | ClamAV service on GCP |
| WP5 | Shared state (Upstash) | **Done locally** (A, fake Upstash); real Upstash pending (B) | Upstash database (Mumbai), vendor approval, set `REDIS_DRIVER=upstash` |
| WP6 | Capacity for 200 learners | **Code done**; 50/80/100/200 burst tests **pass in CI** | Cloud load test at 200, Cloud SQL sizing |
| WP7 | Proctoring privacy | **Code done** (A); migration applied and DB tests **pass in CI** | Apply migration, legal notice text, data-request owner, GCS lifecycle backstop |
| WP8 | Operations | **Code and runbooks done** (A); cloud setup pending (B) | Backups/PITR, restore drill, ops-check job, alert policies, on-call names |

---

## WP1: Upgrade vulnerable dependencies

**Status:** code done. Quick checks pass. MySQL integration tests are **pending (DB)**.

### Implemented
| Commit | Change |
|---|---|
| `7409c3a` | Next.js and eslint-config-next 16.3.6 → **16.5.3** (exact) |
| `5b9fcf6` | Prisma, @prisma/client and @prisma/adapter-mariadb → **7.10.1** (exact); mariadb driver 3.4.x → **3.5.4** |
| `fb7a045` | Vitest → **5.0.5** (exact; Vite 8.4.5 through Vitest) |
| `aad7b23` | shadcn → **4.24.1** (exact), moved to `devDependencies`. It is only used at build time through `@import "shadcn/tailwind.css"` |
| `8346727` | Lockfile-only refresh within declared ranges: cross-spawn 7.1.2, fast-uri 3.1.9, systeminformation 5.33.40, ip-address 10.7.8, postcss-selector-parser 7.2.1, semver 6.3.2 / 7.8.6, typescript-eslint 8.77.0 |

Files changed: `package.json` and `package-lock.json` only. No application code, schema or migrations changed. The lockfile was produced with npm 11.6.2, the version the Dockerfile pins.

### Audit result
| | Before WP1 | After WP1 |
|---|---|---|
| `npm audit` (whole tree) | 36 | **4** (4 high) |
| `npm audit --omit=dev` | 26 (2 critical, 14 high) | **4** (4 high), all accepted below |

### Accepted risk: Prisma CLI findings
Decision taken by the project owner during WP1 (December 2026). Revisit at every Prisma release.

| Package (version) | Advisory | Why it is accepted |
|---|---|---|
| mysql2 3.24.4 | GHSA-f763-mv98-7rv9 (SQL injection under `NO_BACKSLASH_ESCAPES`) | prisma 7.10.1 pins it exactly. It is used only by Prisma Studio (`prisma studio`), never by the app, worker or migrations. The app uses `@prisma/adapter-mariadb`. MySQL 8.4's default `sql_mode` does not include `NO_BACKSLASH_ESCAPES`. It is not in the web or worker images (the Dockerfile refuses `mysql2` in the worker image). |
| effect 3.20.0 | GHSA-7589-6fvf-x4pw (ReDoS in `Schema.TemplateLiteral`) | @prisma/config 7.10.1 pins it exactly. It only parses our own `prisma.config.ts` at CLI time and never handles untrusted input. |
| prisma 7.10.1, @prisma/config 7.10.1 | Through the two above | The only fix is Prisma 8, a major version. Prisma 8 has no `@prisma/adapter-mariadb` release for MySQL. |

The `migrate` image contains the Prisma CLI, so these packages are in that image. They only run `prisma migrate deploy` against our own schema.

**Revisit trigger:** a Prisma 7.x release that unpins mysql2 or effect, or a Prisma 8 adapter for MySQL.

### Tests executed
| Check | Result |
|---|---|
| `npx next typegen` + `npm run typecheck` | Pass, 0 errors |
| `npm run lint` | 0 errors. There are 127 warnings: 125 in the generated `dist/scripts/*.mjs` (not ignored by `eslint.config.mjs`) and 2 pre-existing in `tests/integration/attempts.test.ts` |
| `npm run test:unit` (1,373 tests) | Passed in full after steps 1–4. After step 6, two full runs on a memory-starved laptop (~0.7 GB free) each had 2 tests time out at 5 s, and the failing tests were different each time. All affected files (82 tests) pass when run on their own in 2.7 s. **Re-run the full suite on a normal machine or in CI.** |
| Clean `npm run build` (74 routes) | Pass; compiled CSS byte-identical before and after the upgrades |
| `npm run build:scripts` | Pass |
| MySQL 8.4 integration suite (725 tests) | **Pending (DB)** |

### Engineering actions
- Rebuild the web, worker and migrate images from the final tagged commit (`cloudbuild.yaml`). The existing images predate these upgrades.
- Add `npm audit --omit=dev` to the release checklist and CI. The expected result is the 4 accepted findings above; anything new needs review.

### Known risks
- The mariadb driver 3.5 changes connection and authentication behaviour (refusal of cleartext passwords, `caching_sha2_password` first sign-in, `maxAllowedPacket` default). **It must pass the MySQL integration suite and a Cloud SQL restart test on staging before release.**

---

## WP2: Trust only the real client address

**Status:** done locally (A). Cloud Run confirmation pending (B).

### Implemented
- `src/server/auth/client-ip.ts`: new `clientIpFromForwardedFor(header, hops)`. It takes the `X-Forwarded-For` entry `hops` positions from the **right** (the address our own outermost proxy saw). Entries to its left are client-supplied and ignored. It returns null when the header has fewer entries than trusted hops, or when the chosen entry isn't a valid IP address.
- `src/server/auth/current-user.ts`: `getRequestMeta` uses it. Previously it took the **first** entry, which the client controls. `X-Real-IP` is now used only when `X-Forwarded-For` is absent.
- `src/server/env.ts`: new `TRUST_PROXY_HOPS` setting (whole number 1–10, default 1), validated with a clear error.
- Behaviour with `TRUST_PROXY=false` is unchanged: no IP is taken from headers.
- No schema or migration changes.

### Files changed
`src/server/auth/client-ip.ts`, `src/server/auth/current-user.ts`, `src/server/env.ts`, `tests/unit/client-ip.test.ts`, `tests/unit/security-phase2.test.ts`, `.env.example`, `docs/deployment/DOCKER.md`, `docs/deployment/HANDOVER.md`, `docs/security.md`.

### Environment variables
| Name | Required | Notes |
|---|---|---|
| `TRUST_PROXY` | yes (production) | Unchanged: `true` only behind a proxy that adds `X-Forwarded-For` |
| `TRUST_PROXY_HOPS` | no (default 1) | Number of proxies that append to `X-Forwarded-For` |

### Tests executed
| Check | Result |
|---|---|
| New unit tests (`client-ip.test.ts`, `security-phase2.test.ts`) | Pass. Covered: forged prefix ignored; rotating forged prefixes always give the same address; 2 hops; IPv6; too few entries; malformed, empty or port-suffixed right-most entry; invalid hop counts; X-Real-IP ignored when X-Forwarded-For is present; env validation of `TRUST_PROXY_HOPS` |
| `npm run typecheck` | Pass, 0 errors |
| `npm run lint` | 0 errors (127 baseline warnings, unchanged) |
| `npm run test:unit` | **1,392 / 1,392 pass** (75 files) |
| `npm run build` | Pass |
| Sign-in throttle integration tests (`security-hardening`, `auth-actions`, `security-phase2`) | **Pending (DB)**. They send a single `X-Forwarded-For` entry, which still resolves to the same address with 1 hop |

### Engineering actions (B)
1. Decide the hop count for the deployment:
   - Cloud Run alone (`*.run.app` or a domain mapping): expected `1`.
   - External Application Load Balancer in front of Cloud Run: expected `2`. Google documents that load balancer's header as `<client-supplied>, <client IP>, <load-balancer IP>`.
2. On staging, send `curl -H "X-Forwarded-For: 1.2.3.4" https://<staging>/login`, sign in once, and check that the audit log and session record **your real public IP**, not `1.2.3.4` and not a Google address. Adjust `TRUST_PROXY_HOPS` if it doesn't.
3. Repeat the throttle check: several failed sign-ins with different forged headers must hit the same per-IP limit.

### Known risks
- A wrong hop count means the app records the wrong IP: too low records a Google proxy address (all users share one throttle bucket), too high records a client-supplied value. The staging check above is required before launch.

---

## WP6: Exam capacity for 200 simultaneous learners

**Status:** code done; unit tests pass. The 80/100/200-learner burst tests are **pending (DB)**. Cloud proof is pending (B).

### Root cause (from the review)
Each start or submit holds one of the process's 5 pooled connections for about 0.1 s. Prisma gave up after waiting **2 s** for a connection (`P2028`), so bursts of 80–100 failed for some learners.

### Implemented
- **Longer, configurable transaction waits** (`src/server/db.ts`, `src/server/env.ts`): every interactive transaction now defaults to `maxWait` 10 s (`DB_TX_MAX_WAIT_MS`, equal to the pool's acquire timeout) and `timeout` 10 s (`DB_TX_TIMEOUT_MS`). Calls that set their own options (imports, batch password resets) are unchanged.
- **"Busy" detection** (`src/server/db-busy.ts`): `P2028` and `P2024` mean nothing was written and the request can be repeated.
  - Server actions (`src/server/action-result.ts`) return a plain "very busy, try again in a few seconds" message with `retryable: true`, instead of "Something went wrong".
  - Exam routes (autosave, submit; `src/server/files/http.ts`) answer **503** with `Retry-After: 2`. The exam screen already retries 5xx: 4 submit tries with backoff.
  - Logs record `{"evt":"db.busy","code":…}` with no query text or connection details.
- **Automatic Start retry** (`src/lib/learner/busy-retry.ts`, `exam-intro.tsx`): a busy start is repeated up to 4 times (2 s, 4 s, 8 s, jittered) with "Retrying automatically…" shown. Start is idempotent: a repeated start resumes the attempt the first one created.
- **Transactions reviewed:** content loading and the exam-opening status change already run outside the start transaction. The remaining reads run after the candidate row lock on purpose (correctness of "one attempt per learner"), so they were not moved.
- **Burst tests extended to 200 learners** (`tests/integration/exam-start-concurrency.test.ts`, `submission-reliability.test.ts`).
- Sizing rule and analysis: `docs/implementation/phase-3a/DATABASE_CONNECTION_CAPACITY.md` §7.

### Files changed
`src/server/db.ts`, `src/server/db-busy.ts` (new), `src/server/env.ts`, `src/server/action-result.ts`, `src/server/files/http.ts`, `src/lib/learner/busy-retry.ts` (new), `src/app/learner/(portal)/assessment/[id]/exam-intro.tsx`, `tests/unit/db-busy.test.ts` (new), `tests/unit/security-phase2.test.ts`, `tests/integration/exam-start-concurrency.test.ts`, `tests/integration/submission-reliability.test.ts`, `.env.example`, `docs/deployment/DOCKER.md`, `docs/implementation/phase-3a/DATABASE_CONNECTION_CAPACITY.md`. No schema or migration changes.

### Environment variables
| Name | Required | Notes |
|---|---|---|
| `DB_POOL_MAX` | no (5) | Unchanged. Connections per process; size per the rule below |
| `DB_TX_MAX_WAIT_MS` | no (10000) | 1000–10000 |
| `DB_TX_TIMEOUT_MS` | no (10000) | 1000–120000 |

### Tests executed
| Check | Result |
|---|---|
| New unit tests (`db-busy.test.ts`; env bounds in `security-phase2.test.ts`) | Pass. Covered: busy classification; retryable action result with no leaked connection text; 503 + Retry-After; unchanged 500 and refusals; Start retry succeeds after busy, gives up after 4 tries, never retries a refusal, jittered and bounded delays |
| `npm run typecheck` / `npm run lint` | Pass, 0 errors (127 baseline lint warnings) |
| `npm run test:unit` | **1,410 / 1,410 pass** (76 files) |
| `npm run build` | Pass |
| Burst integration tests at 50/80/100/**200** (start; start + autosave + submit) | **Pending (DB)**. Expected to pass with the 10 s wait; this is the local proof of WP6 |

### Engineering actions
- **Sizing:** `(web instances × DB_POOL_MAX) + (worker × its DB_POOL_MAX) + migrate + ≥ 10 headroom < Cloud SQL max_connections`. Choose the Cloud SQL tier for that number.
- **Cloud proof (B):** k6 test on staging (`loadtest/`) with 200 simultaneous starts, autosaves, then 200 simultaneous submits, with several web instances (needs WP5). Pass mark (open decision, proposed): 0 failed starts or submits; p95 start and submit under 3 s.
- Alert on frequent `db.busy` log entries during exams (WP8).

### Known risks
- A longer wait means a learner can wait up to about 10 s before a busy answer, and Start retries add up to about 14 s more. This is preferable to failing, but the cloud test must confirm p95 stays within the agreed target.
- Not yet proven against a real database: the burst tests and the k6 test are the evidence still needed.

---

## WP4: Scan uploads with self-hosted ClamAV

**Status:** done locally (A), tested against a fake `clamd` over real TCP. Validation against a real ClamAV container and the cloud service is pending (B/C). A real ClamAV needs about 1.5–2 GB of RAM, too much for the development laptop.

**Decision applied:** scanner outage → **refuse the upload** with "try again in a few minutes" (project owner, 28 Dec 2026).

### Implemented
- `src/server/files/clamav.ts` (new): `ClamdScanner`. It streams the file to clamd with `zINSTREAM` in 64 KiB length-prefixed chunks over Node's built-in `net` (**no new dependency**), with a connect timeout and a whole-scan timeout.
  - `stream: OK` → `CLEAN`.
  - `stream: <sig> FOUND` → `INFECTED`; the signature is capped at 200 characters.
  - Anything else (connection refused, timeout, size limit, error or unexpected reply, early close) → `ScannerUnavailable`.
- `src/server/files/scan.ts`: `MALWARE_SCANNER=clamav` selects it.
- `src/server/services/files.ts` (`scanFile`, shared by proxied and direct uploads):
  - Infected → refused and audited (`FILE_REJECTED`), unchanged.
  - Scanner unavailable → `ServiceUnavailableError` (HTTP **503**), logged as `{"evt":"malware_scan.unavailable","reason":…}` with no file name or content. **Nothing is stored.**
  - Direct uploads keep the pending object on an outage, so completing the upload can simply be retried.
- `src/lib/errors.ts`: new `ServiceUnavailableError` (code `UNAVAILABLE` → 503 in `src/server/files/http.ts`).
- `src/server/env.ts`: `MALWARE_SCANNER` accepts `clamav`; new `CLAMD_HOST` (required with clamav), `CLAMD_PORT` (3310), `CLAMD_CONNECT_TIMEOUT_MS` (3000), `CLAMD_SCAN_TIMEOUT_MS` (60000), all validated.

### Files changed
`src/server/files/clamav.ts` (new), `src/server/files/scan.ts`, `src/server/services/files.ts`, `src/server/files/http.ts`, `src/lib/errors.ts`, `src/server/env.ts`, `tests/unit/clamav-scanner.test.ts` (new), `tests/unit/security-phase2.test.ts`, `.env.example`, `docs/security.md`, `docs/deployment/DOCKER.md`. No schema or migration changes (`CLEAN`, `INFECTED` and `NOT_SCANNED` already exist).

### Environment variables
| Name | Required | Notes |
|---|---|---|
| `MALWARE_SCANNER` | yes (production) | Set to `clamav` for real learners |
| `CLAMD_HOST` | with `clamav` | clamd host name or IP, reachable from the **web** service (the worker never scans) |
| `CLAMD_PORT` | no (3310) | |
| `CLAMD_CONNECT_TIMEOUT_MS` | no (3000) | 100–30000 |
| `CLAMD_SCAN_TIMEOUT_MS` | no (60000) | 1000–300000; keep below the upload request's own limit |

### Tests executed
| Check | Result |
|---|---|
| `tests/unit/clamav-scanner.test.ts` (fake clamd on 127.0.0.1) | Pass. Covered: clean file delivered byte-exact; EICAR → INFECTED with signature; 3 MB multi-chunk framing; empty file; size-limit, error and unexpected replies; clamd closing without an answer; clamd never answering (timeout); clamd down (connect); reply parsing; signature cap; `scanFile` outage → 503-type refusal with no audit entry and no file name in logs |
| Env validation (`security-phase2.test.ts`) | Pass |
| `npm run typecheck` / `npm run lint` | Pass, 0 errors (127 baseline warnings) |
| `npm run test:unit` | **1,426 / 1,426 pass** (77 files) |
| `npm run build` | Pass |
| Real ClamAV: EICAR refused, clean 50 MB file within the upload limit | **Pending (B).** Needs a machine with about 2 GB free, or the cloud service |

### Engineering actions
1. **Run clamd** (official `clamav/clamav` image). On Cloud Run, clamd's raw TCP port can't be a normal public service:
   - **Recommended:** a separate internal service reachable only from the web service's VPC (e.g. Cloud Run with Direct VPC egress and an internal TCP endpoint, or a small GCE/GKE instance), minimum 1 instance so signatures stay loaded.
   - **Alternative:** clamd as a sidecar container in the web service (`CLAMD_HOST=127.0.0.1`), which adds about 1.5–2 GB of memory per web instance.
2. **clamd configuration:** `StreamMaxLength` ≥ **60M** (answer files can be 50 MB; check the image's default), `MaxFileSize`/`MaxScanSize` likewise, `TCPSocket 3310`, and no public exposure.
3. **Signatures:** freshclam updates at least daily (the official image runs freshclam). Alert if signatures are older than 2 days.
4. **Validate on staging:** upload the EICAR test file (refused, `FILE_REJECTED` audit entry with the signature); upload a clean 50 MB file (stored, `CLEAN`); stop clamd and upload (refused with the "try again" message; `malware_scan.unavailable` in logs).
5. Set `MALWARE_SCANNER=clamav` in production. The app still accepts `none` so staging can run without a scanner; **do not launch with `none`.**

### Known risks
- While clamd is down, all uploads are refused (by design). Alert on `malware_scan.unavailable` (WP8).
- ClamAV detection is signature-based; it lowers but doesn't eliminate the risk of malicious documents. Downloads keep their existing safe headers.
- Existing files uploaded before scanning was enabled stay `NOT_SCANNED`; rescanning them is not implemented.

---

## WP3: Send email through Google Workspace SMTP relay

**Status:** done locally (A), tested with the real nodemailer client against a fake SMTP server. The outbox MySQL tests are **pending (DB)**. Real relay delivery is pending (B/C).

**Decision applied:** `nodemailer` added as a runtime dependency (project owner, 28 Dec 2026).

### Implemented
- `src/server/email/smtp.ts` (new): `SmtpEmailProvider` implementing the existing `EmailProvider` interface.
  - **Sender:** every email goes From `SMTP_FROM`, so SPF, DKIM and DMARC align on the Workspace domain. The template's display name is kept, and its own address becomes Reply-To (an explicit reply-to wins).
  - **Encryption:** STARTTLS **required** by default (`requireTLS`, TLS 1.2+, certificate verified, no plaintext fallback). Port 465 uses implicit TLS. `none` is for local mail catchers only and is refused in production.
  - **Connections and limits:** one connection per email (nothing left open between passes); connection, greeting and inactivity limit `SMTP_TIMEOUT_MS` (20 s), far below the 5-minute outbox lease.
  - **Outcomes:** accepted → `SENT` with the relay's message id. 4xx, network, TLS, timeout and authentication failures → retried with the existing backoff (1, 2, 4, 8 min; 5 attempts). 5xx refusals (unknown recipient, message refused) or a rejected recipient → `FAILED` **at once** (`permanent`). Stored errors are single-line, at most 500 characters, and never contain the password.
- `src/server/email/index.ts`: `EMAIL_PROVIDER=smtp` selects it. `DeliveryOutcome` failures can be `permanent`.
- `src/server/email/outbox.ts`: a permanent failure is `FAILED` immediately instead of being retried.
- `src/server/env.ts`: `SMTP_HOST`, `SMTP_PORT`, `SMTP_TLS`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`, `SMTP_TIMEOUT_MS`, validated. Host and sender are required with smtp; user and password must be set together; `SMTP_TLS=none` is refused in production; the password is never echoed.
- Dependencies: `nodemailer` **11.4.1** (exact, no transitive dependencies) and `@types/nodemailer` 8.0.2 (dev). `npm audit --omit=dev` is unchanged (the 4 accepted Prisma findings). The worker bundle lists `nodemailer` in `dist/scripts/runtime-dependencies.json`, so the worker image includes it.

### Files changed
`src/server/email/smtp.ts` (new), `src/server/email/index.ts`, `src/server/email/outbox.ts`, `src/server/env.ts`, `package.json`, `package-lock.json`, `tests/unit/smtp-provider.test.ts` (new), `tests/unit/outbox-lease.test.ts`, `tests/unit/security-phase2.test.ts`, `tests/unit/clamav-scanner.test.ts` (longer limit for one module-reloading test), `.env.example`, `docs/security.md`, `docs/deployment/DOCKER.md`. No schema or migration changes.

### Environment variables
| Name | Required | Notes |
|---|---|---|
| `EMAIL_PROVIDER` | yes (production) | `smtp` for real learners |
| `SMTP_HOST` | with smtp | `smtp-relay.gmail.com` |
| `SMTP_PORT` | no (587) | |
| `SMTP_TLS` | no (`starttls`) | `implicit` for 465; `none` refused in production |
| `SMTP_USER`, `SMTP_PASSWORD` | if the relay requires SMTP authentication | **Secret.** Set together. Needed by both web and worker |
| `SMTP_FROM` | with smtp | e.g. `noreply@<domain>`, allowed by the relay |
| `SMTP_TIMEOUT_MS` | no (20000) | 1000–60000 |

### Tests executed
| Check | Result |
|---|---|
| `tests/unit/smtp-provider.test.ts` (nodemailer → fake SMTP server on 127.0.0.1) | Pass (20). Covered: SENT with message id; From/Reply-To headers; 550 → permanent; 451 → retried; relay down → retried; relay silent → retried within the time limit; **STARTTLS required: nothing sent to a relay without STARTTLS**; rejected recipient; password absent from errors; failure classification table; error length |
| `tests/unit/outbox-lease.test.ts` | Pass. New: transient → PENDING with 1 min backoff; permanent → FAILED at once; last attempt → FAILED |
| Env validation (`security-phase2.test.ts`) | Pass |
| `npm run typecheck` / `npm run lint` | Pass, 0 errors (127 baseline warnings) |
| `npm run test:unit` | Full run on the loaded laptop: **10 timeouts at 5 s** (plus 1 knock-on assertion from a timed-out test) in 8 files that this change doesn't touch, except one new test that reloads modules (now given 20 s). **All 8 files (164 tests) pass when run on their own** (3.3 s). Re-run the full suite on a normal machine or in CI |
| `npm run build` / `npm run build:scripts` | Pass; `nodemailer` in the worker runtime manifest |
| Outbox MySQL tests (`tests/integration-mysql-outbox`, never run before) | **Pending (DB)**. Needs MySQL at `127.0.0.1:3309/outbox_it` |
| Real relay to Gmail and Outlook inboxes | **Pending (B)** |

### Engineering actions
1. **Workspace admin** (Admin console → Apps → Google Workspace → Gmail → Routing → SMTP relay service):
   - allowed senders: only addresses in your domains;
   - authentication: require SMTP authentication (use a dedicated account with an app password) and/or restrict to the egress IPs of Cloud Run (needs a static egress IP via Cloud NAT);
   - require TLS encryption.
2. **DNS for the sender domain:** SPF `include:_spf.google.com`; enable DKIM signing in the Admin console and publish the key; DMARC record (start with `p=none` and reporting, then tighten).
3. Store `SMTP_PASSWORD` in Secret Manager; mount it on **web and worker**. Decide who owns and rotates the relay account (open decision).
4. **Rebuild the worker image** and run the outbox worker as a Cloud Run Job on a schedule, or a worker pool. Images built before this change lack the SMTP provider and the outbox graceful shutdown.
5. **Validate:**
   - each email type (exam credentials, staff invitation, password reset, result notice) arrives in Gmail and Outlook inboxes, not spam, with SPF, DKIM and DMARC "pass" in the headers;
   - block the relay (wrong host or firewall), send, then restore: messages stay PENDING and are delivered after recovery;
   - stop the worker normally during a pass: no duplicates.

### Known risks
- Delivery is at-least-once (existing outbox design): a worker killed after the relay accepted an email but before `SENT` was recorded sends it again.
- Workspace relay limits (per user, per day) apply. Check that a full cohort's credential emails fit; split sends across the day if not.
- Templates' own from-addresses are no longer used as the sender (they become Reply-To). Senders who expect replies to a different address should set the template's reply-to.

---

## WP7: Proctoring privacy (consent, 24-hour snapshot deletion, data requests)

**Status:** code done (A). The new table's migration was **written but not applied**. Database tests are **pending (DB)**. The notice text is a **draft** awaiting legal (C).

**Decisions applied:**
- learner who declines can't take the exam;
- snapshots deleted 24 h after the attempt ends;
- **snapshots only** are purged; violation events, logs and proctor notes are kept (28 Dec 2026);
- data requests handled manually by runbook.

### Implemented
- **Consent before a proctored start:**
  - The exam intro page of any assessment with proctoring on shows the privacy notice and an "I agree" checkbox. Start stays disabled until it is ticked.
  - "I don't agree" explains that the learner can't take the exam and should contact their exam coordinator.
  - The server (`startOrResumeAttempt` → `consentProblem`) **refuses** to start a proctored attempt without agreement to the **current** notice version. It records the agreement (`proctoring_consents`: learner, assessment, attempt, notice version, server time, IP, browser) **in the same transaction** that creates the attempt, so no proctored attempt exists without one.
  - Resuming a running attempt needs no new consent. Exams without proctoring are unchanged.
- **Privacy notice:**
  - `src/lib/proctoring/privacy-notice.ts` holds a versioned (`2026-12-28-draft`) text written from what the platform actually collects: still photos at random moments (no video/audio), face presence, window/fullscreen/clipboard events (never clipboard content), proctor notes; who sees it; 24 h snapshot deletion; data stays in India; how to make data requests.
  - Shown on the exam page and publicly at **`/privacy`**. Marked "draft, pending legal review" until `PROCTORING_NOTICE_IS_DRAFT` is set to false.
- **Snapshot deletion:**
  - New recurring job `proctoring.evidence_purge` (every 15 min, in the existing job worker) calls `purgeExpiredEvidence`. It deletes snapshots of attempts **submitted, auto-submitted or terminated** at least `EVIDENCE_RETENTION_HOURS` (default 24) before the claim's database time.
  - Each snapshot's **stored image first, then its row**; batches of 200.
  - A snapshot whose image can't be deleted keeps its row and is retried next run. The failure is logged with id and driver only.
  - The job stops between snapshots on worker shutdown; the next run continues.
  - Idempotent. One audit entry per run that did anything (`proctoring.evidence_purged`, counts only).
  - Snapshots of running attempts are never touched.
- **Data-request runbook:** `docs/operations/DATA-REQUESTS.md`: identity check, read-only queries per table, what to send, correction and deletion rules (no ad-hoc `DELETE`), deadlines.

### Files changed
- `prisma/schema.prisma` (+ `ProctoringConsent`, back-relations).
- **New:** `prisma/migrations/20261228120000_proctoring_consents/migration.sql` (CREATE TABLE + 3 foreign keys; nothing existing is altered), `src/lib/proctoring/privacy-notice.ts`, `src/components/privacy/proctoring-notice.tsx`, `src/app/privacy/page.tsx`, `src/server/jobs/handlers/proctoring-evidence-purge.ts`, `docs/operations/DATA-REQUESTS.md`, `tests/unit/proctoring-privacy.test.ts`.
- **Changed:** `src/server/services/attempts.ts`, `src/server/actions/attempts.ts`, `src/app/learner/(portal)/assessment/[id]/exam-intro.tsx`, `src/server/services/proctoring-evidence.ts`, `src/server/jobs/scheduler.ts`, `src/server/jobs/worker.ts`, `src/server/audit.ts`, `src/server/env.ts`.
- **Tests:** `tests/unit/job-worker.test.ts`, `tests/unit/security-phase2.test.ts`, `tests/integration/helpers.ts` (`TEST_CONSENT`), five proctored integration test files now pass consent.
- **Docs:** `.env.example`, `docs/deployment/DOCKER.md`, `docs/security.md`.

### Environment variables
| Name | Required | Notes |
|---|---|---|
| `EVIDENCE_RETENTION_HOURS` | no (24) | 1–8760. Set on the **worker**, which also needs the evidence storage settings (`STORAGE_DRIVER`, `STORAGE_READ_DRIVERS`, bucket and credentials) to delete images |

### Tests executed
| Check | Result |
|---|---|
| `tests/unit/proctoring-privacy.test.ts` (new, 17) | Pass. Covered: consent rule (not proctored / missing / old version / current); 24 h boundary (25 h and exactly 24 h deleted, 23 h and running kept); where clause uses submitted or terminated time; image deleted before row; storage failure keeps row, log has no key, retried next run; unconfigured driver counted as failure; multiple batches; stop between snapshots; idempotent; audit has counts only; other retention values; job period 15 min, uses claim time, stops on interrupt |
| `job-worker`, `security-phase2`, `batch-extension`, `attempt-ownership`, `camera`, `job-scheduler` unit files | Pass (137 tests across the 7 files) |
| `npm run typecheck` / `npm run lint` | Pass, 0 errors. Source warnings unchanged (2); the generated `dist/` bundle has 2 more since WP3 added nodemailer (ignored files) |
| `npm run build` / `npm run build:scripts` | Pass; `/privacy` built |
| Full `npm run test:unit` | First run (with WP5/WP8) found 3 `mysql-schema-parity` failures from this WP: column type and table collation. Fixed in a follow-up commit (`VARCHAR(191)`, `utf8mb4_0900_as_ci`, `userAgent` documented). Then **1,480/1,480 passed** |
| Migration on MySQL 8.4; integration tests (5 proctored files use `TEST_CONSENT`) | **Pending (DB)** |

### Engineering actions
1. **Apply the migration** (`npx prisma migrate deploy`) on staging, then production, **before** deploying this web image. The new code writes `proctoring_consents` when a proctored exam starts.
2. **Deploy the worker** with the evidence storage settings; check for `proctoring.evidence_purge` log lines every 15 minutes and alert on repeated `proctoring.evidence_purge_failed`.
3. **Backstop:** add a GCS lifecycle rule on the evidence bucket prefix `proctoring/` to delete objects older than **3 days**. It catches anything the job misses (worker down). The app tolerates an already-missing image.
4. **Legal:** approve or replace the notice text in `privacy-notice.ts`, then bump `PROCTORING_NOTICE_VERSION` and set `PROCTORING_NOTICE_IS_DRAFT = false`.
5. **Name the data-request owner** and the response deadline (open decisions) in `DATA-REQUESTS.md`.
6. **Validate on staging:**
   - a proctored start without ticking → refused;
   - with ticking → consent row created;
   - set `EVIDENCE_RETENTION_HOURS=1`, finish an attempt with snapshots, and after about 75 minutes the images are gone from the bucket and the rows from `proctoring_evidence`, with an audit entry.

### Known risks and limitations
- Learners who already have a proctored attempt **running when this is deployed** have no consent row; resuming doesn't ask. Deploy outside exam windows.
- Consent is per attempt: a second attempt asks again (intended).
- Snapshots of attempts that never ended (still `IN_PROGRESS` long after the exam) aren't deleted until the time sweep closes them. The time sweep closes expired attempts every 30 s, so this only matters if the worker is down.

---

## WP5: Shared state across instances (Upstash)

**Status:** done locally (A), tested against a fake Upstash REST API with the real `@upstash/redis` SDK. Real Upstash on staging pending (B).

### What already existed (Task 3.1c) and was re-checked
With `REDIS_DRIVER=upstash`, these are shared by every instance through Upstash:
- sign-in throttle (hashed keys, no emails or IPs);
- learner presence;
- live proctor updates (realtime fan-out);
- exam content cache.

If Upstash fails, each instance falls back to its own memory, with a 500 ms timeout and a 30 s circuit breaker. Covered by `redis-backed-stores` (61 tests), `redis-realtime` (cross-instance delivery) and `redis-foundation`. Audit de-duplication stays per instance, which is harmless: at most one duplicate "viewed" row per instance.

### Implemented now
- **Production fails closed without a choice:** `REDIS_DRIVER` is now **required in production**, with the same pattern as `EMAIL_PROVIDER` and `MALWARE_SCANNER`. Before, it silently defaulted to `memory`. With two Cloud Run instances that would have made the sign-in throttle per instance and live proctor updates and presence incomplete. `memory` stays allowed for a deliberate single instance. Development and tests still default to `memory`.
- **New tests:**
  - two instances (two separate Upstash clients and stores on one database) share one sign-in lock; a success on one clears it for the other;
  - with memory stores the lock is **not** shared (why production must not run several instances on memory);
  - production without `REDIS_DRIVER` is refused; upstash needs URL and token; the token is never echoed.

### Files changed
`src/server/env.ts`, `tests/unit/security-phase2.test.ts`, `tests/unit/redis-backed-stores.test.ts`, `tests/unit/storage-registry.test.ts` and `tests/unit/storage-supabase.test.ts` (production fixtures name `REDIS_DRIVER`), `.env.example`, `docs/deployment/DOCKER.md`, `docs/deployment/HANDOVER.md` (also corrected two stale rows that still said `EMAIL_PROVIDER=outbox` and `MALWARE_SCANNER=none` were the only production values).

### Tests executed
| Check | Result |
|---|---|
| `redis-backed-stores` (63), `redis-foundation`, `security-phase2` (20), `storage-registry`, `storage-supabase`, `db-config` | Pass (218 across the 6 files before the 2 new throttle tests; 63/63 after) |
| typecheck, lint, build | Pass (source lint warnings: the 2 baseline ones) |

### Engineering actions
1. **Vendor approval** for Upstash (open decision). Create a database in the **Mumbai (ap-south-1)** region (data residency); TLS only.
2. Put `UPSTASH_REDIS_REST_TOKEN` in Secret Manager; set `REDIS_DRIVER=upstash`, `UPSTASH_REDIS_REST_URL` and `REDIS_KEY_PREFIX=aap:prod` (`aap:staging` on staging) on **web**. The **worker and ops-check job** also need `REDIS_DRIVER` set (any value; `memory` is fine there).
3. **Existing deployments must add `REDIS_DRIVER` before deploying this image**, or the container refuses to start with a clear message.
4. **Validate on staging with 2+ instances:**
   - 6 wrong passwords spread across instances lock the account;
   - a proctor on instance A sees a learner on instance B go online and raise events live;
   - block Upstash (wrong token): sign-in and exams keep working, and `redis.fallback` is logged;
   - check command volume against the plan (`REDIS_STORES.md`, "Still to verify").

---

## WP8: Operations (backups, health checks, monitoring, exam-day runbook)

**Status:** app-side signals and runbooks done (A). Everything on GCP (backups, PITR, drill, alert policies, scheduler) is engineering work (B). On-call names are needed (C).

### Implemented
- **Ops health check** for background work that has no HTTP endpoint:
  - `src/server/ops/ops-check.ts` and `scripts/ops-check.ts`, built into the worker image as `dist/scripts/ops-check.mjs` (`npm run ops:check` / `ops:check:start`).
  - Read-only, indexed queries, counts only. Prints one `{"evt":"ops.check","ok":…,"problems":[…],"metrics":{…}}` line.
  - **Exit 1** on a critical problem: time sweep stale > 5 min (worker down); snapshot purge stale > 60 min; jobs stuck RUNNING with an expired lease; emails > 15 min overdue; snapshots past retention + 2 h.
  - Warnings: jobs DEAD or emails FAILED in the last hour.
  - **Exit 2** if the check itself can't run (database unreachable, configuration).
- **Runbooks** in `docs/operations/`:
  - `BACKUP-AND-RESTORE.md`: Cloud SQL daily backups + PITR, deletion protection, file bucket versioning/soft delete (none on the evidence bucket, on purpose), point-in-time clone, whole-instance and single-file restore, quarterly restore drill with pass criteria (RPO ≤ 5 min, RTO ≤ 1 h, proposed).
  - `MONITORING-AND-ALERTS.md`: every signal the app emits, the ops-check job set-up, 14 alert policies with thresholds, exam-day dashboard.
  - `EXAM-DAY-RUNBOOK.md`: roles, T-7d/T-1d/T-30m checklists, symptom → check → action table (busy, sign-in, scanner, Redis, worker, email, database down, mass mistake), after-exam checks.
  - Plus `DATA-REQUESTS.md` (WP7).

### Files changed
**New:** `src/server/ops/ops-check.ts`, `scripts/ops-check.ts`, `tests/unit/ops-check.test.ts`, `docs/operations/BACKUP-AND-RESTORE.md`, `docs/operations/MONITORING-AND-ALERTS.md`, `docs/operations/EXAM-DAY-RUNBOOK.md`.
**Changed:** `scripts/build-scripts.mjs` (entry point), `tests/unit/build-config.test.ts`, `package.json` (2 npm scripts; no dependency changes).

### Tests executed
| Check | Result |
|---|---|
| `tests/unit/ops-check.test.ts` (new) + `build-config` | Pass (29). Covered: healthy → ok; each threshold at and past its boundary; never-succeeded job; warnings don't fail; query filters, which are read-only (only `findFirst`/`count`); log line has counts and ages only |
| `npm run build:scripts` | Pass; `ops-check.mjs` built |
| typecheck, lint, build | Pass |
| Full `npm run test:unit` (all WPs) | **1,480/1,480 passed**, 80 files, 15.5 s (exit 0) |
| ops-check against MySQL | **Pending (DB)** |

### Engineering actions
1. Configure Cloud SQL backups, PITR and deletion protection, and bucket versioning (`BACKUP-AND-RESTORE.md` §1); run the **restore drill** before go-live and record the RTO achieved.
2. Create the `ops-check` Cloud Run Job + Cloud Scheduler (every 5 min) and the alert policies in `MONITORING-AND-ALERTS.md`; build the dashboard.
3. Name the on-call engineer, backup and coordinator in `EXAM-DAY-RUNBOOK.md`; agree the alert channel.
4. Confirm the proposed RPO/RTO and thresholds after the staging load test.

---

## Gate A: development items before staging (P1 items 10, 11, 14, 18)

**Status:** done locally (A). CI runs once the branch is pushed.

- **CI (item 10):** `.github/workflows/ci.yml`, on every push and pull request:
  - quality job: type check, lint, unit tests, production build, worker scripts build, `npm audit --omit=dev` (fails on any high/critical advisory except the 4 accepted Prisma CLI findings);
  - **integration** job: the full MySQL 8.4 integration suite, including the 50/80/100/200-learner burst tests, against a throwaway `mysql:8.4` service container (`assessment_test` on port 3310);
  - **outbox** job: the outbox lease tests against a second throwaway container (`outbox_it` on port 3309).

  The CI database passwords belong to containers that only exist for one run. **This is how the database tests deferred above get run**, without Docker on this laptop.
- **Error reporting (item 11):**
  - `src/server/observability/error-report.ts` plus `onRequestError` in `src/instrumentation.ts`: unexpected server errors become one JSON line in Cloud Error Reporting's format.
  - No vendor SDK, no new dependency.
  - The path is logged without its query string; headers and bodies are never included.
  - Expected refusals and redirects are skipped.
- **Per-user request limits (item 14):**
  - `src/server/security/request-limits.ts` covers autosave, submit, uploads, downloads and reports, each per user. Limits are shared through Upstash, and a limiter fault always allows the request.
  - Over the limit: **429 + Retry-After**, which the exam client already retries (answers are never lost).
  - Allowances are far above human use; autosave allows 2 per second sustained. See `docs/security.md`.
- **Docs (item 18):** DOCKER.md no longer says MySQL has no TLS option; `MYSQL_TLS` / `MYSQL_TLS_CA` are documented, with a settings row.

| Check | Result |
|---|---|
| `tests/unit/error-report.test.ts` (9), `tests/unit/request-limits.test.ts` (6), `answer-sync` (exam client retries 429) | Pass |
| Full unit suite | **1,495/1,495 passed** (82 files) |
| typecheck, lint, build | Pass (2 baseline lint warnings; only the known Edge `process.exit` build warning) |
| CI on GitHub | **All green** (run 52291071093, `c0fdadc`): quality, integration 720/720 + worker 7/7, outbox lease suite |

### Found by CI: MySQL 8.4 login without TLS (check on staging)
MySQL 8.4 accounts use `caching_sha2_password`. Over an **unencrypted** connection the server accepts a user's password only after that user has logged in once over TLS since the server started; otherwise the driver fails with `ER_CANNOT_RETRIEVE_RSA_KEY`. The app connects with `MYSQL_TLS=off` (the default), so on a freshly started server its first login can fail. CI now logs in once over TLS before the integration suite.

On staging, **restart Cloud SQL and check that web and worker reconnect without any other login first** (the Auth Proxy normally makes the server treat the connection as encrypted, so it should work, but this is unproven). If it fails, the fix is `MYSQL_TLS=verify` on a direct private-IP connection, or a decision to allow public-key retrieval over the local proxy hop. Don't change the driver setting without that test.

### Production safety switch (owner decision, 28 Dec 2026)
Production now **refuses** `EMAIL_PROVIDER=outbox` (no email sent) and `MALWARE_SCANNER=none` (no scanning): the container exits with a clear message. Staging may still use them, but only when it says so with `DEPLOYMENT_STAGE=staging` (unset means production). Unit tests in `tests/unit/security-phase2.test.ts`.

---

## CI fixes (28 Dec 2026)
The first CI runs found these. None was a defect in application code.

| Found | Fix |
|---|---|
| `npm ci` refused the lockfile on Linux (`@emnapi/core`, `@emnapi/runtime` missing; already wrong on `main`) | Entries added from the npm registry (`d996a4c`) |
| MySQL 8.4 refuses a user's first unencrypted login after server start | CI logs in once over TLS first. **Staging must test a Cloud SQL restart** (see Gate A) |
| Vitest 5 crashes while formatting any error in integration global setup, hiding it | `tests/integration/global-setup.ts` prints the error and uses Node's stack formatting during setup |
| CI set `DATABASE_URL` to the test database; the guard correctly refused | `DATABASE_URL` not set in the integration job |
| Worker test expected 1 recurring job; since WP7 there are 2 (time sweep, snapshot purge) | Test expects both and checks both succeed |
| `focus-monitoring` started proctored attempts without consent (missed in WP7) | Uses `TEST_CONSENT` |
| Outbox concurrency: one email can be skipped by every worker in a round (SKIP LOCKED) and goes out next pass | Test drains once more, then asserts each email sent exactly once |
| Pool test asserted an old mariadb bug (minimumIdle 0) that the WP1 upgrade fixed | Regression half removed; minimumIdle 1 still asserted |
| Locking test needs `performance_schema.data_locks` | CI grants SELECT on it to the test user |

Still not covered by CI: ops-check against MySQL, real Upstash, real relay, real ClamAV, Cloud Run behaviour (stage B).

---

## Deferred validation

Run these when a MySQL 8.4 server is available: **the CI workflow runs the integration and outbox suites automatically once the branch is pushed**; otherwise Docker on a machine with ≥ 8 GB of free RAM or a native MySQL 8.4 install.

| Item | Command / procedure | Owner |
|---|---|---|
| WP1 driver upgrade | `npm run test:integration` against a disposable MySQL 8.4 database (`MYSQL_TEST_DATABASE_URL`) | Dev |
| Full unit suite in CI | `npm run test:unit`: 1,480/1,480 passed locally on 28 Dec 2026 after WP8; repeat in CI | Dev / CI |
| WP6 burst tests (50/80/100/200) | `npx vitest run --project integration tests/integration/exam-start-concurrency.test.ts tests/integration/submission-reliability.test.ts` | Dev |
| WP4 real ClamAV | EICAR, clean 50 MB, clamd stopped (see WP4 engineering step 4) | Dev / DevOps |
| WP3 outbox on MySQL | `tests/integration-mysql-outbox` against `127.0.0.1:3309/outbox_it` (see `docs/deployment/HANDOVER.md`) | Dev |
| WP3 real relay | Step 5 of WP3 engineering actions | DevOps |
| WP7 migration + consent | Apply `20261228120000_proctoring_consents` to the test database; run the 5 proctored integration files and `attempt-actions` | Dev |
| WP7 purge on real storage | WP7 engineering step 6 | Dev / DevOps |
| WP5 real Upstash, 2+ instances | WP5 engineering step 4 | Dev / DevOps |
| WP8 ops-check on MySQL | `npm run ops:check` against a test database with a running and a stopped worker | Dev |
| WP8 restore drill | `docs/operations/BACKUP-AND-RESTORE.md` §5 | DevOps |
| WP2 throttle tests | `security-hardening`, `auth-actions`, `security-phase2` integration files | Dev |
