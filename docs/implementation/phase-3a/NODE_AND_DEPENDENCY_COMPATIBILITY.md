# Phase 3A — Node.js and Dependency Compatibility

<!-- architecture-alignment-notice 2026-11-26 -->
> **Notice — historical feasibility evidence (2026-11-26).** This report was produced for an earlier PostgreSQL 16 design (pg-boss queue, Redis Streams fan-out) that the approved [ARCHITECTURE_DESIGN.md](../../ARCHITECTURE_DESIGN.md) revision 3 has superseded: MySQL 8.4 on Cloud SQL as the final database (PostgreSQL only as the intermediate baseline), an application-owned jobs table, a Cloud Run worker, Upstash Redis pub/sub, Google Cloud Storage, Vercel and Node.js 24.x.
>
> **PostgreSQL-specific findings in this report do not establish MySQL compatibility.** MySQL 8.4 compatibility must be demonstrated separately, before the application migrates ([IMPLEMENTATION_STEPS.md](../../IMPLEMENTATION_STEPS.md) Stage 8A).
>
> **In this report:** pg-boss engine requirements are no longer relevant. **Still applicable:** the Node.js 24.x recommendation, adopted as ADR-009, and the finding that `>=20.9` is too low. The results below are unchanged.

**Labels:**
- **[TEST]** verified by test
- **[DOC]** verified from official documentation
- **[CODE]** code-verified (repository or library source)
- **[MOCK]** mocked
- **[ASSUMPTION]**
- **[UNVERIFIED]**
- **[REC]** recommendation

Date: 2026-11-23. Nothing was upgraded.

## 1. Current declarations [CODE]
| Item | Value |
|---|---|
| `package.json` engines | `"node": ">=20.9"` (`package.json:36-38`) |
| `.nvmrc` / `.node-version` / `vercel.json` / CI workflows | **None present** |
| Next.js | 16.3.6 (engines `>=20.9.0`) |
| Prisma / @prisma/client | 7.10.0 (engines `^20.19 \|\| ^22.12 \|\| >=24.0`) |
| @prisma/adapter-pg | 7.10.0 (no engines field) |
| Local runtime | Node **v24.13.0**, npm 11.6.2 |

## 2. Lockfile analysis (617 packages with an engines field) [CODE]
Evaluated against Node 20.9.0, 22.12.0, 22.18.0 and 24.13.0 (`package-lock.json`, lockfile v3). Packages that **reject** a version:

| Package (version) | Requires | 20.9 | 22.12 | 22.18 | 24.13 |
|---|---|---|---|---|---|
| `@supabase/storage-js` 2.117.2 | `>=22.0.0` | ✗ | ✓ | ✓ | ✓ |
| `prisma`, `@prisma/client` 7.10.0 | `^20.19 \|\| ^22.12 \|\| >=24.0` | ✗ | ✓ | ✓ | ✓ |
| `vitest` 5.0.1 | `^22.12 \|\| ^24 \|\| >=26` | ✗ | ✓ | ✓ | ✓ |
| `vite` 8.3.1, `rolldown` 1.2.11 | `^20.19 \|\| >=22.12` | ✗ | ✓ | ✓ | ✓ |
| `@napi-rs/wasm-runtime` 1.2.4 | `^20.19 \|\| ^22.13 \|\| >=23.5` | ✗ | **✗** | ✓ | ✓ |
| `eslint-visitor-keys` 5.0.1 (via typescript-eslint) | `^20.19 \|\| ^22.13 \|\| >=24` | ✗ | **✗** | ✓ | ✓ |
| `@prisma/streams-local` 0.1.11 | `>=22.0.0` | ✗ | ✓ | ✓ | ✓ |
| `chokidar`, `readdirp` 5.x, `shadcn` 4.21, `undici` 7.29, `validate-npm-package-name` 7 | `>=20.17–20.19` | ✗ | ✓ | ✓ | ✓ |
| `@img/sharp-win32-ia32` (optional, 32-bit Windows only) | `^20.9.0` | ✓ | ✗ | ✗ | ✗ (irrelevant: not installed on x64) |

**Finding:** the declared `>=20.9` is already **incorrect**. The installed dependencies need **Node ≥ 22.13** (or ≥ 20.19 on the 20 line, which Vercel no longer offers). Nothing in the tree blocks Node 22.13+ or 24.

## 3. Proposed new libraries (isolated spike install, not added to the app) [CODE]
| Package | Version | Engines |
|---|---|---|
| `pg-boss` | 12.39.0 | `>=22.12.0` |
| `@google-cloud/cloud-sql-connector` | 1.13.0 | `>=22` |
| `google-auth-library` | 11.3.4 | `>=22` |
| `@vercel/oidc` | 4.0.9 | `>= 20` |
| `@upstash/redis` | 1.41.0 | — |
| `@upstash/ratelimit` | 2.2.1 | — |
| `pg` | 8.23.1 | `>= 16` |

## 4. Vercel runtime [DOC https://vercel.com/docs/functions/runtimes/node-js/node-js-versions ; https://vercel.com/changelog/node-js-20-is-being-deprecated]
- Available majors: **26.x (default), 24.x, 22.x**. Node 20 was deprecated for builds and functions on **2026-10-01**; new deployments set to 20 fail.
- Only the **major** is selectable. Minor and patch versions update automatically and may differ between build and runtime.
- `package.json` `engines.node` **overrides** the project setting. Open-ended `>=` ranges resolve to the **newest** major.
- **Consequence:** with `">=20.9"`, deployments currently resolve to **Node 26.x** [ASSUMPTION, inferred from the documented `>=22.0.0 → 26.x` rule; check the deployment log or `process.version`]. The application has **not been tested on Node 26 locally** [UNVERIFIED].
- No Node 22 deprecation date was found on Vercel [UNVERIFIED].

## 5. Evidence on this project
| Version | Result | Label |
|---|---|---|
| Node 24.13.0 | Typecheck clean, **686/686 unit tests**, lint clean (Phase 1 baseline, this branch); production build compiled earlier on the same runtime | [TEST] |
| Node 24.13.0 | pg-boss 12.39 + Prisma 7.10 + adapter-pg spike: 7 of 9 checks passed on the first run. The 2 failures were configuration. On re-run, de-duplication passed with the documented queue policy; for abandoned-job recovery the job was observed back in `retry` state, but the script's stricter `retry_count ≥ 1` check did not pass. Details: [PGBOSS_PRISMA_COMPATIBILITY.md](PGBOSS_PRISMA_COMPATIBILITY.md) | [TEST] |
| Node 22.x | Not installed locally; not tested | [UNVERIFIED] |
| Node 26.x | Not tested; possibly what Vercel runs today | [UNVERIFIED] |

## 6. Recommendation [REC]
1. **Target Node 24.x** for the web app (Vercel) and the worker image (`node:24` base). Reasons:
   - It is the version every check in this project has run on.
   - It satisfies every dependency.
   - Vercel supports it.
   - It is an LTS line [ASSUMPTION: Node 24 Active LTS since Oct 2025, maintenance into 2028].
2. **Pin it explicitly:** `"engines": { "node": "24.x" }` and Vercel Project Settings → Node.js Version → 24.x, so `>=` no longer floats to 26. Add `.nvmrc` with `24` for local consistency. *(A code change: Phase 3B, needs approval.)*
3. **Before pinning, check which version production currently runs.** It is likely 26; if so, pinning to 24 changes the runtime, so run the full test suite on 24 and keep a rollback ready.
4. **Node 22** is acceptable (≥ 22.13), but it has the shorter remaining support window and has not been tested here.
5. Keep local, CI and Vercel on the same major. Vercel's automatic minor updates mean the exact minor can differ, which is acceptable.
