# MySQL Prisma client and two-client development workflow (Task 2.6)

Status: the MySQL client is **generated, type-checked and unit-tested with a mocked database**. Since
Task 2.7 the client factory (`src/server/db.ts`) can use it: `DB_PROVIDER` selects the adapter. The
**active environment is still PostgreSQL**, and no MySQL database has been connected to.

## The two clients

|  | PostgreSQL (active) | MySQL (prepared) |
|---|---|---|
| Schema | `prisma/schema.prisma` | `prisma/mysql/schema.prisma` |
| Prisma config | `prisma.config.ts` | `prisma/mysql/prisma.config.ts` |
| Generated client | `src/generated/prisma` | `src/generated/prisma-mysql` |
| Generate | `npm run db:generate` (also runs on `postinstall`) | `npm run db:generate:mysql` |
| Driver adapter | `@prisma/adapter-pg` + `pg` | `@prisma/adapter-mariadb` 7.10.0 + `mariadb` 3.4.5 (selected with `DB_PROVIDER=mysql`) |
| Type-check | `npm run typecheck` (`tsconfig.json`) | `npm run typecheck:mysql` (`tsconfig.mysql.json`) |
| Unit tests | `npm run test:unit` (`vitest.config.mts`) | `npm run test:unit:mysql` (`vitest.mysql.config.mts`) |
| Integration tests | `npm run test:integration` (PostgreSQL test database) | not yet: needs a MySQL test database (Tasks 2.8 and 2.9) |

Both generated folders are git-ignored. Each is regenerated from its schema.

**After a fresh clone or `npm install`:** `postinstall` regenerates only the PostgreSQL client. Run
`npm run db:generate:mysql` before using any of the MySQL commands.

## How the application is checked against MySQL without changing imports

Application code imports the client through the alias `@/generated/prisma/…`:
`@/generated/prisma/client` (29 imports) and `@/generated/prisma/enums` (105 imports).
- `tsconfig.mysql.json` and `vitest.mysql.config.mts` map that one alias to
  `src/generated/prisma-mysql`. Everything else resolves as usual.
- Production imports don't change.
- **Exception:** files that import the client by relative path still use the PostgreSQL client:
  - `prisma/seed.ts` (the PostgreSQL seed, which builds its own `PrismaPg`);
  - `scripts/dev-exam-password.ts` (enums only, identical in both clients).

## Provider selection at runtime (Task 2.7)

- **`DB_PROVIDER`** (`postgresql` by default, or `mysql`) is the only source of truth. It's read by
  `src/server/db-provider.ts`, re-exported by the client factory `src/server/db.ts`, and used by the
  SQL dialect (`sql-dialect/index.ts`) and the filter helper (`db-filters.ts`). Nothing infers the
  provider from the generated client's exports.
- **The factory picks the adapter:** `PrismaPg` (unchanged) or `PrismaMariaDb` with the settings in
  `src/server/db-mysql-config.ts`.
- **The generated client still comes from the build.** `@/generated/prisma` resolves to the
  PostgreSQL client with `tsconfig.json` and to the MySQL client with `tsconfig.mysql.json`.
- **A mismatch fails at startup.** Prisma refuses an adapter whose database differs from the compiled
  client's schema ("… is not compatible with the provider …"). The factory adds a hint naming
  `DB_PROVIDER` and the generate command. So `DB_PROVIDER=mysql` with today's PostgreSQL build stops
  at startup rather than misbehaving.
- **Running the app itself on MySQL (cutover):**
  - build with `@/generated/prisma` resolved to the MySQL client;
  - set `DB_PROVIDER=mysql` and a `mysql://` `DATABASE_URL`.

  How the Next.js build selects the alias (for example `typescript.tsconfigPath`) still has to be
  decided and verified. That isn't done yet.

## Environment variables

| Variable | Needed for | Notes |
|---|---|---|
| `DB_PROVIDER` | The app | `postgresql` (default) or `mysql`. Must match the client the app is built with. `test:unit:mysql` sets it to `mysql` |
| `DATABASE_URL` | The app | PostgreSQL: `postgresql://…` (unchanged). MySQL: `mysql://user:password@host:3306/database`, with no query parameters (driver settings are fixed in code) |
| `DB_POOL_MAX` | The app, MySQL only | Connections per process, 1–50. Default 5 (web instance); set 10 for the outbox worker (capacity analysis) |
| `CLOUD_SQL_INSTANCE_CONNECTION_NAME` | Reserved | For the future Cloud SQL connector with IAM authentication. **Setting it is refused** until that's implemented |
| — | `db:generate:mysql`, `typecheck:mysql`, `test:unit:mysql` | None needed. Generation reads only the schema |
| `MYSQL_DIRECT_URL` | Future MySQL migration commands (`prisma migrate …` with `prisma/mysql/prisma.config.ts`) | Read only by the MySQL Prisma config, never by the app. Don't set it to a shared or hosted database |
| `DIRECT_URL`, `TEST_DATABASE_URL` | PostgreSQL, unchanged | — |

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
