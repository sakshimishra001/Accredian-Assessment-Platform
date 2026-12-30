/**
 * Build and database configuration for the MySQL-only application: the npm database commands, the
 * Prisma CLI configuration, next.config.ts, the build tsconfig, which modules load the database
 * drivers, and the compiled production scripts (scripts/build-scripts.mjs). Static configuration only:
 * nothing is built, run or connected.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BUNDLED_PACKAGES, ENTRY_POINTS, FORBIDDEN_PACKAGES, RUNTIME_MANIFEST, buildOptions, dependencyProblems, externalSpecifier, isProjectSpecifier, packageName, runtimeManifest } from "../../scripts/build-scripts.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const packageJson = JSON.parse(read("package.json")) as { scripts: Record<string, string>; dependencies: Record<string, string>; devDependencies: Record<string, string> };

/** tsconfig files are JSON with comments. */
const readJsonc = (file: string) => JSON.parse(read(file).replace(/^\s*\/\/.*$/gm, ""));

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(path.join(root, dir))) {
    const rel = path.posix.join(dir, entry);
    if (["node_modules", ".next", "generated", "dist"].includes(entry)) continue;
    if (statSync(path.join(root, rel)).isDirectory()) sourceFiles(rel, out);
    else if (/\.(c|m)?tsx?$/.test(entry)) out.push(rel);
  }
  return out;
}
const codeFiles = ["src", "scripts", "prisma", "tests"].flatMap((d) => sourceFiles(d));
const importsOf = (file: string) => [...read(file).matchAll(/(?:from\s+|import\s*\(\s*|vi\.mock\(\s*)["']([^"']+)["']/g)].map((m) => m[1]);

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// Loading real config modules (next, prisma/config) can be slow on a busy machine.
const LOADS_CONFIG = { timeout: 30_000 };

describe("MySQL is the only database", () => {
  it("no PostgreSQL driver is a dependency", () => {
    for (const name of ["pg", "@prisma/adapter-pg", "@types/pg"]) {
      expect(packageJson.dependencies[name], name).toBeUndefined();
      expect(packageJson.devDependencies[name], name).toBeUndefined();
    }
    expect(packageJson.dependencies["@prisma/adapter-mariadb"]).toBeDefined();
  });

  it("no PostgreSQL schema, migrations or build-target configuration remain", () => {
    for (const file of ["prisma/postgresql", "config/database-target.cjs", "tsconfig.postgresql.json", "vitest.postgresql.config.mts", "src/server/db-driver.postgresql.ts", "src/server/db-provider.ts", "docker-compose.yml"]) {
      expect(existsSync(path.join(root, file)), file).toBe(false);
    }
    expect(read("prisma/migrations/migration_lock.toml")).toMatch(/provider = "mysql"/);
    expect(read("prisma/schema.prisma")).toMatch(/datasource db \{\s*provider = "mysql"/);
  });

  it("nothing imports a PostgreSQL driver", () => {
    const offenders = codeFiles.filter((f) => importsOf(f).some((s) => s === "pg" || s.startsWith("pg/") || s === "@prisma/adapter-pg"));
    expect(offenders).toEqual([]);
  });

  it("the MariaDB adapter is imported only by the driver module and the MySQL session check", () => {
    const importers = codeFiles.filter((f) => !f.startsWith("tests/") && importsOf(f).includes("@prisma/adapter-mariadb")).sort();
    expect(importers).toEqual(["src/server/db-driver.ts", "src/server/db-session-check.ts"]);
    expect(importsOf("src/server/db.ts")).toEqual(expect.arrayContaining(["@/generated/prisma/client", "@/server/db-driver"]));
  });

  it("the generated client is imported only as `@/generated/prisma/…`", () => {
    const offenders: string[] = [];
    for (const file of codeFiles) {
      for (const s of importsOf(file)) if (/generated\/prisma(-\w+)?(\/|$)/.test(s) && !s.startsWith("@/generated/prisma/")) offenders.push(`${file}: ${s}`);
    }
    expect(offenders).toEqual([]);
  });
});

describe("TypeScript configuration", () => {
  it("tsconfig.json maps only `@/*`", () => {
    expect(readJsonc("tsconfig.json").compilerOptions.paths).toEqual({ "@/*": ["./src/*"] });
  });

  it("the build tsconfig is tsconfig.json without the integration suite and load-test tooling", () => {
    const build = readJsonc("tsconfig.build.json");
    expect(build.extends).toBe("./tsconfig.json");
    expect(build.compilerOptions).toBeUndefined();
    const base: string[] = readJsonc("tsconfig.json").exclude;
    // Every base exclusion is kept; the only additions are these two (never production code).
    expect(base.every((entry) => build.exclude.includes(entry))).toBe(true);
    expect(build.exclude.filter((entry: string) => !base.includes(entry)).sort()).toEqual(["scripts/loadtest", "tests/integration"]);
  });
});

describe("next.config.ts", LOADS_CONFIG, () => {
  it("type-checks with the build tsconfig and adds no module aliases", async () => {
    const config = (await import("../../next.config")).default;
    expect(config.typescript?.tsconfigPath).toBe("tsconfig.build.json");
    expect(config.turbopack).toBeUndefined();
    expect(config.webpack).toBeUndefined();
  });
});

describe("database commands (package.json, Prisma config)", LOADS_CONFIG, () => {
  const scripts = packageJson.scripts;

  it("the database commands use the MySQL Prisma config (prisma.config.ts)", () => {
    expect(scripts["db:generate"]).toBe("prisma generate");
    expect(scripts["db:deploy"]).toBe("prisma migrate deploy");
    expect(scripts["db:status"]).toBe("prisma migrate status");
    expect(scripts["db:seed"]).toBe("prisma db seed");
    expect(scripts["db:up"]).toMatch(/^docker compose -f docker\/compose\.mysql\.yml .* up -d --wait mysql$/);
    expect(scripts["db:down"]).toMatch(/^docker compose -f docker\/compose\.mysql\.yml .* stop mysql$/);
    for (const name of Object.keys(scripts)) expect(name, name).not.toMatch(/:(mysql|postgresql)$/);
  });

  it("no start, build or postinstall command applies migrations (a separate deployment step)", () => {
    for (const name of ["build", "build:scripts", "start", "jobs:start", "outbox:start", "staff:create-admin:start", "prebuild", "postinstall"]) {
      expect(scripts[name], name).toBeDefined();
      expect(scripts[name]).not.toMatch(/migrate|db push|db seed/);
    }
  });

  it("production commands run compiled output with node — no tsx, dotenv or Prisma CLI", () => {
    expect(scripts["jobs:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/job-worker.mjs");
    expect(scripts["jobs:work"]).toBe("tsx --conditions=react-server scripts/job-worker.ts");
    expect(scripts["outbox:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/outbox-worker.mjs");
    expect(scripts["staff:create-admin:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/create-admin.mjs");
    expect(scripts["build:scripts"]).toBe("node scripts/build-scripts.mjs");
  });

  it("development scripts run TypeScript with tsx directly (no build-target wrapper)", () => {
    for (const [name, command] of Object.entries(scripts)) expect(command, name).not.toMatch(/run-ts\.mjs/);
  });

  it("the build tooling it relies on is declared: esbuild and tsx as devDependencies", () => {
    expect(packageJson.devDependencies.esbuild).toBeDefined();
    expect(packageJson.devDependencies.tsx).toBeDefined();
  });

  async function loadPrismaConfig() {
    vi.resetModules();
    vi.doMock("dotenv/config", () => ({}));
    const config = (await import(/* @vite-ignore */ path.join(root, "prisma.config.ts"))).default as { schema: string; migrations: { path: string; seed?: string }; datasource: { url?: string } };
    vi.doUnmock("dotenv/config");
    return config;
  }

  it("the Prisma config reads only MYSQL_DIRECT_URL, uses the MySQL schema and migrations, and seeds with tsx", async () => {
    vi.stubEnv("MYSQL_DIRECT_URL", "mysql://migrator:unit@mysql.invalid:3306/app");
    vi.stubEnv("DIRECT_URL", "postgresql://migrator:unit@pg.invalid:5432/app");
    vi.stubEnv("DATABASE_URL", "mysql://app:unit@mysql.invalid:3306/app");
    const config = await loadPrismaConfig();
    expect(config.datasource.url).toBe("mysql://migrator:unit@mysql.invalid:3306/app");
    expect(path.resolve(root, config.schema)).toBe(path.resolve(root, "prisma/schema.prisma"));
    expect(path.resolve(root, config.migrations.path)).toBe(path.resolve(root, "prisma/migrations"));
    expect(config.migrations.seed).toBe("tsx --conditions=react-server prisma/seed.ts");
  });

  it("has no URL when MYSQL_DIRECT_URL is unset (the CLI refuses; it never falls back to DATABASE_URL or DIRECT_URL)", async () => {
    vi.stubEnv("MYSQL_DIRECT_URL", undefined as unknown as string);
    vi.stubEnv("DIRECT_URL", "mysql://migrator:unit@mysql.invalid:3306/app");
    vi.stubEnv("DATABASE_URL", "mysql://app:unit@mysql.invalid:3306/app");
    const config = await loadPrismaConfig();
    expect(config.datasource.url).toBeUndefined();
  });
});

describe("scripts/build-scripts.mjs (compiled production scripts)", () => {
  it("compiles the worker and admin bootstrap with tsconfig.json", () => {
    expect(Object.keys(ENTRY_POINTS).sort()).toEqual(["create-admin", "job-worker", "ops-check", "outbox-worker"]);
    const options = buildOptions(new Set()) as { tsconfig: string; format: string; platform: string; bundle: boolean };
    expect(path.basename(options.tsconfig)).toBe("tsconfig.json");
    expect(options).toMatchObject({ format: "esm", platform: "node", bundle: true });
  });

  it("classifies specifiers", () => {
    expect(packageName("@prisma/client/runtime/client")).toBe("@prisma/client");
    expect(packageName("next/server")).toBe("next");
    expect(isProjectSpecifier("@/server/db")).toBe(true);
    expect(isProjectSpecifier("../src/server/env")).toBe(true);
    expect(isProjectSpecifier("C:\\repo\\x.ts")).toBe(true);
    expect(isProjectSpecifier("@prisma/client")).toBe(false);
    expect([...BUNDLED_PACKAGES].sort()).toEqual(["dotenv", "server-only"]);
  });

  it("external subpaths are emitted so Node's ES-module loader can resolve them (packages without an exports map get the file)", () => {
    expect(externalSpecifier("next/server")).toBe("next/server.js"); // next has no exports map
    expect(externalSpecifier("next")).toBe("next");
    expect(externalSpecifier("@prisma/client/runtime/client")).toBe("@prisma/client/runtime/client"); // has an exports map
    expect(externalSpecifier("node:fs")).toBe("node:fs");
    expect(externalSpecifier("not-installed-package/sub")).toBe("not-installed-package/sub");
  });

  it("fails when the output needs a package a production install lacks, or a PostgreSQL driver", () => {
    const dependencies = { "@prisma/client": "1", "@prisma/adapter-pg": "1", pg: "1", next: "1" };
    expect(dependencyProblems(["node:fs", "fs", "@prisma/client/runtime/client", "next/server"], { dependencies })).toEqual([]);
    expect(dependencyProblems(["tsx"], { dependencies })).toEqual(["tsx is required at run time but is not a production dependency in package.json"]);
    expect(dependencyProblems(["@prisma/adapter-pg", "pg/lib"], { dependencies })).toEqual([
      "@prisma/adapter-pg is reachable from the scripts (MySQL is the only database)",
      "pg is reachable from the scripts (MySQL is the only database)",
    ]);
    expect(FORBIDDEN_PACKAGES).toEqual(["pg", "@prisma/adapter-pg"]);
  });

  it("writes the runtime manifest the worker image installs: each package with its declared range, nothing else", () => {
    expect(RUNTIME_MANIFEST).toBe("runtime-dependencies.json");
    const declared = { zod: "^4.1.0", next: "16.3.6", "@prisma/client": "^7.10.0", react: "19.2.0" };
    expect(runtimeManifest(["zod", "@prisma/client", "next"], declared)).toEqual({
      dependencies: { "@prisma/client": "^7.10.0", next: "16.3.6", zod: "^4.1.0" },
    });
    expect(() => runtimeManifest(["zod", "tsx"], declared)).toThrow(/not production dependencies: tsx/);
  });
});
