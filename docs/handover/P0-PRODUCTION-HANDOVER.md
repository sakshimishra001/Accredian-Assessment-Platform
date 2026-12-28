# P0 production-readiness handover

Audience: the engineering team that will connect the Accredian Assessment Platform to production infrastructure.

Source documents: *Production Readiness Review* and *P0 Blocker Remediation Plan* (both 21 December 2026, based on commit `411bfd6`). This document records what the application team implemented for each P0 work package (WP1–WP8), what was tested, and what engineering still has to do.

**Status legend**
- **A**: implemented and validated locally, with no engineering dependency.
- **B**: implemented; validation needs cloud access (engineering).
- **C**: engineering-owned (infrastructure, permissions, approvals or operations).
- **Pending (DB)**: the code is done, but the MySQL 8.4 integration tests have not been run yet. No Docker or MySQL server was available on the development laptop; see [Deferred validation](#deferred-validation).

Environment variables are listed by **name only**. Never commit values.

## Summary

| WP | Blocker | Status on our side | Engineering still needed |
|---|---|---|---|
| WP1 | Vulnerable dependencies | Code done; quick checks pass; **DB tests pending** | Rebuild images |
| WP2 | Client IP from forged `X-Forwarded-For` | **Done locally** (A); staging check pending (B) | Set `TRUST_PROXY_HOPS`, confirm on Cloud Run |
| WP3 | Email delivery | _not started_ | Workspace relay, SPF/DKIM/DMARC |
| WP4 | Malware scanning | _not started_ | ClamAV service on GCP |
| WP5 | Shared state (Upstash) | _not started_ | Upstash databases, vendor approval |
| WP6 | Capacity for 200 learners | _not started_ | Cloud load test, Cloud SQL sizing |
| WP7 | Proctoring privacy | _not started_ | GCS lifecycle rule, legal text |
| WP8 | Operations | _not started_ | Backups/PITR, monitoring, alerts |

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

## Deferred validation

Run these when a MySQL 8.4 server is available: Docker on a machine with ≥ 8 GB of free RAM, a native MySQL 8.4 install, or CI.

| Item | Command / procedure | Owner |
|---|---|---|
| WP1 driver upgrade | `npm run test:integration` against a disposable MySQL 8.4 database (`MYSQL_TEST_DATABASE_URL`) | Dev |
| Full unit suite on a normal machine | `npm run test:unit` (expect all to pass; 1,392 after WP2) | Dev / CI |
| WP2 throttle tests | `security-hardening`, `auth-actions`, `security-phase2` integration files | Dev |
