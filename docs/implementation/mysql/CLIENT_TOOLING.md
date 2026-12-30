# Prisma client and database configuration

**MySQL 8.4 is the application's only database.** Stage 1 (2026-12-17) made it canonical; Stage 2
(2026-12-17) removed the PostgreSQL schema, migrations, generated client, driver (`pg`,
`@prisma/adapter-pg`), the `DB_PROVIDER` switch and the build-target aliases
(`config/database-target.cjs`, `scripts/run-ts.mjs`, `tsconfig.postgresql.json`,
`vitest.postgresql.config.mts`).

## Files and commands

| | |
|---|---|
| Schema | `prisma/schema.prisma` |
| Migrations | `prisma/migrations` (`provider = "mysql"`) |
| Prisma config | `prisma.config.ts` (reads only `MYSQL_DIRECT_URL`) |
| Generated client | `src/generated/prisma` (git-ignored) |
| Generate | `npm run db:generate` (also runs on `postinstall`) |
| Driver module | `src/server/db-driver.ts` (`@prisma/adapter-mariadb` + `mariadb`) |
| Type-check | `npm run typecheck` (`tsconfig.json`); `next build` uses `tsconfig.build.json` |
| Unit tests | `npm run test:unit` (`vitest.config.mts`, project `unit`) |
| Integration tests | `npm run test:integration` (disposable MySQL `assessment_test`, `MYSQL_TEST_DATABASE_URL`) |
| Migrations / seed | `npm run db:deploy`, `db:status`, `db:migrate`, `db:seed`, `db:reset` |
| Local database | `npm run db:up` / `db:down` (the `mysql` service of `docker/compose.mysql.yml`) |

TypeScript scripts run with `tsx` directly; `@/generated/prisma/…` and `@/server/db-driver` resolve
through the ordinary `@/*` path. No module aliases exist.

## Environment variables

| Variable | Used by | Notes |
|---|---|---|
| `DATABASE_URL` | The app, seed | `mysql://user:password@host:3306/database`, no query parameters. Any other scheme is refused at startup |
| `MYSQL_DIRECT_URL` | Prisma CLI only (`prisma.config.ts`; `npm run db:*`; the `migrate` image) | An account allowed to change the schema. Never read by the app. The CLI never falls back to `DATABASE_URL` or `DIRECT_URL` |
| `MYSQL_TEST_DATABASE_URL` | Integration tests | Must be the local disposable `assessment_test` (checked by `tests/integration/test-database-guard.ts`) |
| `DB_POOL_MAX`, `MYSQL_TLS`, `MYSQL_TLS_CA` | The app | See `src/server/db-mysql-config.ts` |
| `CLOUD_SQL_INSTANCE_CONNECTION_NAME` | Reserved | Refused until the Cloud SQL connector is implemented |
| `DB_PROVIDER`, `DIRECT_URL`, `TEST_DATABASE_URL` | Nothing | Former PostgreSQL settings; ignored if still set. Remove them from local `.env` files |

---

**The sections below are historical (Task 2.6, when PostgreSQL was the active database and the
MySQL client lived in `src/generated/prisma-mysql`); the PostgreSQL code they mention no longer exists.** Commands and file names in them refer to that
layout; use the tables above for the current one.

## Results of the first real type-check (`npm run typecheck:mysql`)

- **Application code (`src/`, `scripts/`): 0 errors.** The Task 2.3 helpers already absorb the
  differences: `insensitive()`, `toStringArray()`, and the explicit `[]` writers.
- **Unit tests: 0 errors.**
- **The 5 errors in `docs/implementation/phase-3a/spikes/*.mts`** are the same as with the PostgreSQL
  client.
- **Integration tests: 29 errors**, to fix with the MySQL test infrastructure (Task 2.8):

  | Kind | Count | Where | Fix |
  |---|---|---|---|
  | Reading `attemptResponse.selectedOptionIds` straight from Prisma as `string[]`. On MySQL it is `JsonValue` (possibly null) | 27 | `attempt-actions`, `attempt-concurrency`, `attempt-termination`, `attempts`, `deadline-answers`, `learner-password`, `option-tokens`, `section-rules`, `submission-reliability` | Read through `toStringArray()` |
  | A fixture creates an `AttemptResponse` without `selectedOptionIds`, which is required on MySQL (no database default) | 1 | `attempts.test.ts:277` | Pass `selectedOptionIds: []` |
  | A JSON-path filter in PostgreSQL syntax, `metadata: { path: ["resultsOnly"], equals: true }`. MySQL's client expects a JSON-path string such as `"$.resultsOnly"` | 1 | `evaluation-actions.test.ts:381` | A small dialect-aware helper, or a check in JavaScript. The application has no JSON-path filters |

## Provider detection bug (found in Task 2.6, fixed in Task 2.7)

`db-provider.ts` and `db-filters.ts` used to infer the provider from whether the client exports
`QueryMode`. The MySQL client exports it too, for JSON filters, so MySQL would have been treated as
PostgreSQL: wrong SQL dialect, and `mode` sent on string filters.

**Fixed:** the provider now comes only from `DB_PROVIDER`.
- `tests/unit/prisma-client-target.test.ts` checks both paths. Each run checks the loaded client, the
  provider, the SQL dialect and the string-filter behaviour.
- `db-filters`, `sql-dialect` and `db-config` tests have per-provider expectations.

**Three unit test files are excluded from `test:unit:mysql`:** `attempt-ownership`, `batch-extension`
and `learner-auth`. They stub `DATABASE_URL` with a `postgresql://` URL and reach `env()`, which
correctly refuses that URL when `DB_PROVIDER=mysql`. Make their stubs provider-aware in Task 2.8.

## Installing the adapter (what was done)

```sh
npm install @prisma/adapter-mariadb@7.10.0 --ignore-scripts --prefer-offline
```

- **`--ignore-scripts`:** the project's `postinstall` runs `prisma generate`, which would regenerate
  the active PostgreSQL client. `mariadb` is pure JavaScript and has no install scripts.
- **`package.json`:** one dependency, `"@prisma/adapter-mariadb": "^7.10.0"`, in the same style as
  `@prisma/adapter-pg`.
- **`package-lock.json`:**
  - adds `@prisma/adapter-mariadb` 7.10.0, `mariadb` 3.4.5, and its private `iconv-lite` and
    `lru-cache`;
  - `denque` and `@types/geojson` lose `devOptional`, because they're now runtime dependencies of
    `mariadb`;
  - nothing else changed.
- **Versions:** all Prisma packages are 7.10.0, with one shared `@prisma/driver-adapter-utils`.
- **`node_modules`:** npm also removed two packages that weren't required by the lockfile on this
  platform (`@napi-rs/wasm-runtime`, `@tybys/wasm-util`, WebAssembly fallbacks) and added the
  missing `@emnapi/wasi-threads`.
