# Security Audit

> Part of the [Architecture Review](EXECUTIVE_ARCHITECTURE_PROPOSAL.md). Audit date: 2026-11-19, `main@eedafa7` + working tree.
> Method: read-only code review of `src/`, `prisma/`, `scripts/`, configuration files, and `docs/security.md`. No penetration testing, no dependency-advisory scan (`npm audit` not run), no access to the Vercel or Supabase dashboards. Findings that depend on dashboard settings are marked **[Open question]**.
> No secret values were read into this report.

## 1. Summary

The application layer is **well defended**: every Server Action and route checks the role, services re-check authorisation and ownership, SQL is parameterised, uploads are content-validated, CSP uses per-request nonces, and production configuration fails closed. The serious risks are at the **platform boundary** (Supabase Row Level Security / Data API exposure, brute-force throttling that does not survive serverless scaling) and in **data governance** (no retention for proctoring images, no malware scanning, raw error logging).

| Severity | Count | Items |
|---|---|---|
| High | 2 | H-1 Supabase RLS / Data API exposure (Critical if Data API enabled); H-2 in-memory login throttle |
| Medium | 5 | M-1 no malware scanning; M-2 no evidence retention; M-3 raw error logging; M-4 audit log mutable; M-5 legacy 6-char exam codes |
| Low | 4 | L-1 CSP `unsafe-inline` styles; L-2 password-link token in URL; L-3 IP attribution header; L-4 PII in audit metadata |
| Info | 4 | I-1 in-process realtime bus; I-2 no email provider; I-3 plaintext credentials shown once to admins; I-4 cookie `secure` tied to `NODE_ENV` |

## 2. Verified controls

| Area | Control | Evidence |
|---|---|---|
| Sessions | 256-bit random tokens, SHA-256 hash stored; server-side revocation | `src/server/auth/tokens.ts:4-11`, `session.ts:70-79`, `auth/actions.ts:143-162` |
| Cookie | `__Host-aap_session` in production; `httpOnly`, `secure` (prod), `SameSite=Lax`, `Path=/` | `src/lib/auth/constants.ts:7`, `src/server/auth/current-user.ts:12-20` |
| Session policy | Role-specific idle and absolute limits enforced on every request; disabled users and expired sessions deleted | `src/server/env.ts:9-24`, `session.ts:134-145` |
| Passwords | bcrypt cost 12; staff min 12 chars / max 72 bytes; dummy hash for unknown accounts (anti-enumeration) | `src/server/auth/password.ts`, `src/lib/validation/staff.ts:20-30`, `auth/service.ts:17-35` |
| Password links | 256-bit, hashed, single use (atomic consume), 72 h / 24 h expiry, reissue voids old | `src/server/services/staff.ts:23-41, ~193-199` |
| Learner credentials | CSPRNG generation; stored as bcrypt only; plaintext shown once to admin | `src/server/auth/exam-code.ts:9-13`, `learner-passwords.ts` |
| Authorisation | `requireRole` in every Server Action; `assertRole`/`assertAdmin` in services; learner ownership via `ownAttemptWhere`; proctor access via assignment (`assertCanProctor`); file access scoped per role (`files.canRead`) | `src/server/authz.ts`, `src/lib/learner/ownership.ts:11-13`, `proctor-assignments.ts:30-41`, `files.ts:234-265` |
| CSRF | Next.js Origin check for Server Actions; `assertSameOrigin` on every state-changing route | `src/server/files/http.ts:44-56`, `src/server/attempt-api/http.ts` |
| XSS / headers | No `dangerouslySetInnerHTML`; nonce CSP with `strict-dynamic`, `object-src 'none'`, `frame-ancestors 'none'`; HSTS, nosniff, COOP, Permissions-Policy (camera/screen only on exam pages) | `src/lib/security/csp.ts:44-60`, `src/proxy.ts`, `next.config.ts` |
| Injection | Only tagged-template `$queryRaw`/`$executeRaw` (parameterised); no `*Unsafe` variants; CSV export neutralises formulas | `email/outbox.ts:62`, `assessments.ts:51`, `attempt-termination.ts:102`, `learner-passwords.ts:60`, `reports.ts:239-244` |
| Uploads / downloads | Streaming size limit; extension allow-list + magic bytes; macros/ActiveX refused; SVG retired; server-generated keys; downloads with server-chosen type, `nosniff`, `no-store`, sandbox CSP for text/SVG | `src/server/files/validate.ts:41-104`, `files/http.ts:66-135`, `storage/index.ts:34-81` |
| Storage secrets | Supabase only server-side; `NEXT_PUBLIC_*SERVICE_ROLE*` refused at startup | `src/server/storage/index.ts:1`, `src/server/env.ts:139-140` |
| Evidence access | Upload only to own running attempt, JPEG only, rate-limited, capped; viewing only for admin/assigned proctor via 60 s signed URL | `proctoring-evidence.ts:36,44-78,112-120` |
| Answer secrecy | Learners receive option ids/text only, never correctness | `attempts.ts` `loadExamContent` (~L239, L352) |
| Audit | ~70 audited actions incl. login success/failure/throttle, attempt lifecycle, file access; written in the same transaction as the change | `src/server/audit.ts:5-80` |
| Production config | Refuses to start with missing/unsafe settings; dev DB commands refuse production | `src/server/env.ts:94-115`, `scripts/db-guard.ts`, `docs/security.md` |
| Secrets in git | `.env*` ignored except `.env.example`; no tracked secret files found | `.gitignore` |

## 3. Findings

### H-1 — Row Level Security is not enabled on application tables (Supabase)
- **Severity:** High; **Critical** if the Supabase Data API (PostgREST) exposes the `public` schema. **[Open question]**
- **Evidence:** Prisma uses the default `public` schema (`prisma/schema.prisma:12-13`); no migration enables RLS, creates policies, or revokes grants (0 matches in `prisma/migrations/**`). Tables include `users` (password hashes), `sessions` (token hashes), `password_tokens`, `exam_credentials`, `attempt_responses`, `audit_logs`, `proctoring_evidence`.
- **Impact:** Supabase's Data API serves `public` tables to the `anon`/`authenticated` roles; the anon key is public by design. If the API is on and default grants remain, the entire database could be read or modified directly, bypassing all application authorisation.
- **Fix (P0):** In the Supabase dashboard, confirm the Security Advisor result. Then either disable the Data API / remove `public` from exposed schemas, or enable RLS on every table with no policies (deny-all; Prisma's role bypasses RLS) and `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated`. Ship as a migration so new tables inherit the rule.

### H-2 — Login throttling is per serverless instance
- **Severity:** High
- **Evidence:** `src/server/security/login-throttle.ts:20` (`new MemoryRateLimitStore(20_000)`), `rate-limit.ts:27-60`; acknowledged in `docs/security.md:117-118`.
- **Impact:** Counters reset on cold starts and are not shared between instances, so lockouts can be bypassed by volume. Most exposed: legacy 6-character exam codes (~8.9×10⁸ combinations) and staff passwords.
- **Fix (P1):** Implement the existing `RateLimitStore` interface on a shared store (Redis or a Postgres table). Add edge rate limiting (Vercel Firewall or Cloud Armor) on login endpoints.

### M-1 — No malware scanning of uploaded files
- **Evidence:** `src/server/files/scan.ts:9-48` (only `none`/`test`); production must use `none` (`env.ts:57-58,111-112`); files are recorded `NOT_SCANNED`.
- **Impact:** Examiners/admins open learner PDFs and Office files that were never scanned (partly mitigated by content checks and macro rejection).
- **Fix (P1):** Integrate a scanner behind `MalwareScanner` (ClamAV service, or a cloud scanning API); block or warn on `NOT_SCANNED` downloads.

### M-2 — No retention or deletion of proctoring evidence
- **Evidence:** `src/server/services/proctoring-evidence.ts:30-33` ("nothing deletes it automatically yet"); no scheduler exists.
- **Impact:** Face images and screen captures accumulate indefinitely — conflicts with DPDP purpose limitation/erasure (from ~May 2027) and enlarges breach impact.
- **Fix (P1):** Approve a retention period (legal input needed — see §5), implement a scheduled job that deletes the object then the row, and state the period in the learner notice.

### M-3 — Raw error objects are logged
- **Evidence:** `src/server/action-result.ts:16`, `src/server/files/http.ts:29` (`console.error(err)`).
- **Impact:** Some Prisma errors embed query arguments (possible answer text, emails) in their message; these would land in hosting logs.
- **Fix (P1):** Log error name/code plus a request id only; restrict log access and retention.

### M-4 — Audit log is not tamper-resistant
- **Evidence:** `AuditLog` (`prisma/schema.prisma:176-188`), actor `onDelete: SetNull`; no triggers or restricted grants; the app role has full DML.
- **Impact:** Anyone with the application database credentials can edit or delete audit history — relevant for exam disputes.
- **Fix (P2):** Trigger blocking UPDATE/DELETE on `audit_logs` (or an INSERT-only role); optionally export to append-only log storage; store actor email in metadata.

### M-5 — Legacy 6-character exam codes still accepted
- **Evidence:** `src/server/auth/exam-code.ts:5-9`; fallback in `exam-login.ts:79-82`; valid until results access expires (`RESULTS_ACCESS_DAYS`, default 30).
- **Fix (P2):** Move all learners to learner passwords, then disable the fallback (combine with H-2 fix first).

### Low / Info
| Id | Finding | Evidence | Fix |
|---|---|---|---|
| L-1 | CSP allows inline styles | `src/lib/security/csp.ts:50` | Replace inline styles over time |
| L-2 | Password-link token in query string | `staff.ts:41` (`/set-password?token=`) | Exchange token for a short cookie on first load; exclude path from request logs |
| L-3 | Client IP from first `X-Forwarded-For` hop when `TRUST_PROXY=true` | `current-user.ts:33` | Use the platform's trusted header (`x-vercel-forwarded-for` / load-balancer header) |
| L-4 | Email addresses in failed-login audit metadata; no audit retention policy | `service.ts:194`, `actions.ts:34`, `exam-login.ts:92,161` | Define audit retention; hash unknown-account emails |
| I-1 | Realtime bus is in-process | `src/server/realtime/bus.ts` | See target architecture (shared pub/sub) |
| I-2 | No email provider — credentials handed over manually | `src/server/email/index.ts` | Connect a provider (SES/SendGrid/etc.) |
| I-3 | Learner passwords shown once in plaintext to admins (by design) | `learner-passwords.ts` | Ensure no caching/export of that screen |
| I-4 | Cookie `secure` depends on `NODE_ENV` (prefix `__Host-` already enforces Secure in production) | `current-user.ts:15`, `constants.ts:7` | Make `secure: true` unconditional |

### Availability findings with security relevance
| Finding | Evidence | Note |
|---|---|---|
| Uploads above the platform body limit fail | Answer files ≤50 MB (`src/lib/files/types.ts:64`), materials ≤25 MB (`:52`); bodies buffered in the function (`files/http.ts:98,108`); Vercel body limit 4.5 MB | A learner can be unable to submit a required file. Fix with direct-to-storage signed upload URLs or a lower limit. |
| No monitoring/alerting | No error tracking, no health endpoint | Incidents (and breaches) may go unnoticed — conflicts with CERT-In 6-hour reporting. |

## 4. Open questions for the infrastructure owner

1. Supabase: is the Data API enabled; is `public` exposed; Security Advisor output (H-1)?
2. Are both Supabase buckets private; any Storage policies for `anon`?
3. Which database role does `DATABASE_URL` use; is SSL enforced; is `DIRECT_URL` used only for migrations?
4. Production values of `STORAGE_DRIVER`, `MALWARE_SCANNER`, `TRUST_PROXY`, `EMAIL_PROVIDER`, `SUPABASE_EVIDENCE_BUCKET`, session overrides.
5. Vercel: deployment protection on preview URLs; do previews share production secrets/DB; log retention and access; firewall rules.
6. Who holds the Supabase service-role key; rotation procedure.
7. Backups: plan, PITR, restore test history; data region(s).
8. Dependency advisory status (`npm audit`) — not run in this audit.

## 5. India data-protection and security-incident considerations

Sources checked 2026-11-19: DPDP Act 2023 (https://www.meity.gov.in/static/uploads/2024/06/2bf1f0e9f04e6fb4f8fef35e82c42aa5.pdf), DPDP Rules 2025 G.S.R. 846(E) (https://www.meity.gov.in/static/uploads/2025/11/53450e6e5dc0bfa85ebd78686cadad39.pdf), PIB backgrounder 17 Nov 2025 (https://static.pib.gov.in/WriteReadData/specificdocs/documents/2025/nov/doc20251117695301.pdf), CERT-In FAQs May 2022 (https://www.cert-in.org.in/PDF/FAQs_on_CyberSecurityDirections_May2022.pdf), CERT-In Directions 28 Apr 2022 (https://www.cert-in.org.in/PDF/CERT-In_Directions_70B_28.04.2022.pdf). Secondary timeline: AZB & Partners (https://www.azbpartners.com/?p=87799). **This is engineering research, not legal advice; legal counsel must confirm.**

### Legal requirements (as researched)
| Requirement | Source | In force |
|---|---|---|
| Report cyber incidents incl. data breaches to CERT-In within **6 hours**; keep ICT logs **180 days**; sync clocks; designate a point of contact | CERT-In Directions 2022 (FAQ Q25–42) | **Now** |
| "Reasonable security practices" for sensitive personal data (SPDI Rules 2011, incl. biometric information) | IT Act s.43A / SPDI Rules | Now, until DPDP s.44(2) commences (~May 2027 per secondary source) |
| Itemised notice + consent (or s.7 legitimate use); security safeguards incl. encryption, access control, logging, backups, **1-year log retention**; breach intimation to the Board and affected people (detailed report within **72 h**); erasure when purpose served (after the Rule 8(3) one-year minimum); grievance response ≤90 days; published contact | DPDP Act ss.5–8, 11–14; Rules 3, 6–9, 14 | ~13–14 May 2027 (18 months after notification on 13/14 Nov 2025) |
| Under-18 learners: verifiable parental consent; ban on tracking/behavioural monitoring unless the educational-institution exemption applies | DPDP s.9; Rule 10; Fourth Schedule Part A item 3 | ~May 2027 |
| Cross-border transfer allowed unless the country is restricted by notification (none found) | DPDP s.16; Rule 15 | ~May 2027 |

### Engineering controls recommended (not legal requirements by themselves)
Retention schedule for evidence/answers/audit logs; data inventory and itemised learner notice for proctoring; consent capture before camera/screen access; deletion tooling for data-principal requests; breach runbook covering CERT-In (6 h) and DPDP (Board + learners); 180-day+ log retention in an accessible store; restricted access to evidence with access auditing (already audited); encryption at rest (provider default — confirm); data-residency decision (prefer an India region).

### Points for legal counsel
Exact DPDP commencement dates; whether the one-year minimum retention applies to proctoring images; whether Accredian qualifies as an "educational institution" for the children exemption; consent vs legitimate use for mandatory proctoring; SPDI biometric status of webcam images until 2027; CERT-In log location for overseas cloud; Data Fiduciary vs Processor roles when corporate/university clients enrol learners.
