/**
 * Build-target selection: which generated Prisma client and driver adapter each tool resolves for
 * DB_PROVIDER (config/database-target.cjs), and the database commands and scripts built on it.
 * Static configuration only: nothing is built, run or connected.
 */
import { readFileSync, readdirSync, existsSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DATABASE_TARGETS,
  GENERATED_CLIENT_MODULES,
  databaseTarget,
  databaseTargetAliases,
  databaseTargetBuildTsconfig,
  databaseTargetTsconfig,
} from "../../config/database-target.cjs";
import { configuredProvider, tsxInvocation } from "../../scripts/run-ts.mjs";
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

describe("DB_PROVIDER → build target", () => {
  it("unset, empty or blank → postgresql; otherwise exactly postgresql or mysql", () => {
    expect(databaseTarget({})).toBe("postgresql");
    expect(databaseTarget({ DB_PROVIDER: "" })).toBe("postgresql");
    expect(databaseTarget({ DB_PROVIDER: "  " })).toBe("postgresql");
    expect(databaseTarget({ DB_PROVIDER: " mysql " })).toBe("mysql");
    expect(databaseTarget({ DB_PROVIDER: "postgresql" })).toBe("postgresql");
    expect(() => databaseTarget({ DB_PROVIDER: "MySQL" })).toThrow(/must be one of postgresql, mysql/);
    expect(() => databaseTarget({ DB_PROVIDER: "mariadb" })).toThrow(/got "mariadb"/);
  });

  it("agrees with the runtime parser (src/server/db-provider.ts)", async () => {
    const { parseDatabaseProvider, DATABASE_PROVIDERS } = await import("@/server/db-provider");
    expect([...DATABASE_TARGETS]).toEqual([...DATABASE_PROVIDERS]);
    for (const v of [undefined, "", " mysql ", "postgresql"]) expect(databaseTarget({ DB_PROVIDER: v })).toBe(parseDatabaseProvider(v));
  });
});

describe("aliases", () => {
  it("PostgreSQL needs none: `@/*` already reaches src/generated/prisma and src/server/db-driver.ts", () => {
    expect(databaseTargetAliases("postgresql")).toEqual({});
    expect(existsSync(path.join(root, "src/server/db-driver.ts"))).toBe(true);
  });

  it("MySQL maps every generated-client module and the driver to files that exist", () => {
    const aliases = databaseTargetAliases("mysql");
    for (const name of GENERATED_CLIENT_MODULES) expect(aliases[`@/generated/prisma/${name}`]).toBe(`src/generated/prisma-mysql/${name}.ts`);
    expect(aliases["@/server/db-driver"]).toBe("src/server/db-driver.mysql.ts");
    expect(Object.keys(aliases)).toHaveLength(GENERATED_CLIENT_MODULES.length + 1);
    expect(existsSync(path.join(root, "src/server/db-driver.mysql.ts"))).toBe(true);
    // The PostgreSQL client exposes the same module names.
    for (const name of GENERATED_CLIENT_MODULES) expect(existsSync(path.join(root, `src/generated/prisma/${name}.ts`)) || !existsSync(path.join(root, "src/generated/prisma"))).toBe(true);
  });

  it("every `@/generated/prisma/…` import in the code is a module the MySQL aliases cover", () => {
    const used = new Set(codeFiles.flatMap(importsOf).filter((s) => s.startsWith("@/generated/prisma")));
    expect(used.size).toBeGreaterThan(0);
    for (const specifier of used) expect(GENERATED_CLIENT_MODULES.map((m) => `@/generated/prisma/${m}`)).toContain(specifier);
  });

  it("nothing imports a generated client or the driver adapters by a path that bypasses the target", () => {
    const offenders: string[] = [];
    for (const file of codeFiles) {
      for (const s of importsOf(file)) {
        if (/generated\/prisma(-mysql)?(\/|$)/.test(s) && !s.startsWith("@/generated/prisma/")) offenders.push(`${file}: ${s}`);
        if (/db-driver/.test(s) && s !== "@/server/db-driver") offenders.push(`${file}: ${s}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the driver packages are imported only by their driver module (and the MySQL session check / tests)", () => {
    const importers = (pkg: string) => codeFiles.filter((f) => !f.startsWith("tests/") && importsOf(f).includes(pkg)).sort();
    expect(importers("@prisma/adapter-pg")).toEqual(["src/server/db-driver.ts"]);
    expect(importers("pg")).toEqual([]);
    expect(importers("@prisma/adapter-mariadb")).toEqual(["src/server/db-driver.mysql.ts", "src/server/db-session-check.ts"]);
    expect(importsOf("src/server/db.ts")).toEqual(expect.arrayContaining(["@/generated/prisma/client", "@/server/db-driver"]));
  });

  it("tsconfig.mysql.json expresses exactly the same mapping", () => {
    const { paths } = readJsonc("tsconfig.mysql.json").compilerOptions as { paths: Record<string, string[]> };
    expect(paths["@/generated/prisma/*"]).toEqual(["./src/generated/prisma-mysql/*"]);
    expect(paths["@/server/db-driver"]).toEqual(["./src/server/db-driver.mysql.ts"]);
    expect(paths["@/*"]).toEqual(["./src/*"]);
    expect(Object.keys(paths).sort()).toEqual(["@/*", "@/generated/prisma/*", "@/server/db-driver"]);
    expect(readJsonc("tsconfig.json").compilerOptions.paths).toEqual({ "@/*": ["./src/*"] });
  });

  it("the MySQL build tsconfig is tsconfig.mysql.json without the PostgreSQL-only integration suite and load-test tooling", () => {
    const build = readJsonc("tsconfig.mysql.build.json");
    expect(build.extends).toBe("./tsconfig.mysql.json");
    expect(build.compilerOptions).toBeUndefined();
    const base: string[] = readJsonc("tsconfig.json").exclude;
    // Every base exclusion is kept; the only additions are these two (never production code).
    expect(base.every((entry) => build.exclude.includes(entry))).toBe(true);
    expect(build.exclude.filter((entry: string) => !base.includes(entry)).sort()).toEqual(["scripts/loadtest", "tests/integration"]);
  });

  it("tsconfig per target", () => {
    expect(databaseTargetTsconfig("postgresql")).toBe("tsconfig.json");
    expect(databaseTargetTsconfig("mysql")).toBe("tsconfig.mysql.json");
    expect(databaseTargetBuildTsconfig("postgresql")).toBe("tsconfig.json");
    expect(databaseTargetBuildTsconfig("mysql")).toBe("tsconfig.mysql.build.json");
  });
});

// Loading real config modules (next, prisma/config) can be slow on a busy machine.
const LOADS_CONFIG = { timeout: 30_000 };

describe("next.config.ts", LOADS_CONFIG, () => {
  async function load(provider: string | undefined) {
    vi.resetModules();
    vi.stubEnv("DB_PROVIDER", provider as string);
    return (await import("../../next.config")).default;
  }
  const webpackAliasesOf = (config: Awaited<ReturnType<typeof load>>) => {
    const out = config.webpack!({ resolve: { alias: { existing: "x" } } } as never, {} as never) as { resolve: { alias: Record<string, string> } };
    return out.resolve.alias;
  };

  it("PostgreSQL (DB_PROVIDER unset): default tsconfig, no aliases", async () => {
    const config = await load(undefined);
    expect(config.typescript?.tsconfigPath).toBe("tsconfig.json");
    expect(config.turbopack?.resolveAlias).toEqual({});
    expect(webpackAliasesOf(config)).toEqual({ existing: "x" });
  });

  it("MySQL: MySQL build tsconfig, and Turbopack and webpack resolve the client and driver to the MySQL files", async () => {
    const config = await load("mysql");
    expect(config.typescript?.tsconfigPath).toBe("tsconfig.mysql.build.json");
    const turbopack = config.turbopack?.resolveAlias as Record<string, string>;
    for (const [specifier, file] of Object.entries(databaseTargetAliases("mysql"))) expect(turbopack[specifier]).toBe(`./${file}`);
    const webpack = webpackAliasesOf(config);
    expect(webpack.existing).toBe("x");
    for (const [specifier, file] of Object.entries(databaseTargetAliases("mysql"))) {
      expect(path.normalize(webpack[`${specifier}$`])).toBe(path.normalize(path.join(process.cwd(), file)));
    }
  });

  it("an invalid DB_PROVIDER stops the build", async () => {
    await expect(load("oracle")).rejects.toThrow(/DB_PROVIDER must be one of/);
  });
});

describe("Vitest MySQL configs resolve the same files", LOADS_CONFIG, () => {
  for (const file of ["vitest.mysql.config.mts", "tests/integration-mysql/vitest.config.mts"]) {
    it(file, async () => {
      const config = (await import(/* @vite-ignore */ path.join(root, file))).default as { resolve: { alias: { find: RegExp; replacement: string }[] } };
      const resolve = (specifier: string) => {
        for (const { find, replacement } of config.resolve.alias) if (find.test(specifier)) return path.normalize(specifier.replace(find, replacement));
        return specifier;
      };
      for (const [specifier, target] of Object.entries(databaseTargetAliases("mysql"))) {
        expect(resolve(specifier).replace(/\.ts$/, "")).toBe(path.normalize(path.join(root, target)).replace(/\.ts$/, ""));
      }
    });
  }
});

describe("database commands (package.json, Prisma configs)", LOADS_CONFIG, () => {
  const scripts = packageJson.scripts;

  it("MySQL migrate deploy / status / generate / seed use the MySQL Prisma config", () => {
    expect(scripts["db:deploy:mysql"]).toBe("prisma migrate deploy --config prisma/mysql/prisma.config.ts");
    expect(scripts["db:status:mysql"]).toBe("prisma migrate status --config prisma/mysql/prisma.config.ts");
    expect(scripts["db:generate:mysql"]).toBe("prisma generate --config prisma/mysql/prisma.config.ts");
    expect(scripts["db:seed:mysql"]).toBe("prisma db seed --config prisma/mysql/prisma.config.ts");
  });

  it("no start, build or postinstall command applies migrations (a separate deployment step)", () => {
    for (const name of ["build", "build:scripts", "start", "jobs:start", "outbox:start", "staff:create-admin:start", "prebuild", "postinstall"]) {
      expect(scripts[name], name).toBeDefined();
      expect(scripts[name]).not.toMatch(/migrate|db push|db seed/);
    }
  });

  it("production commands run compiled output with node — no tsx, dotenv or Prisma CLI", () => {
    expect(scripts["jobs:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/job-worker.mjs");
    expect(scripts["jobs:work"]).toBe("node scripts/run-ts.mjs --conditions=react-server scripts/job-worker.ts");
    expect(scripts["outbox:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/outbox-worker.mjs");
    expect(scripts["staff:create-admin:start"]).toBe("node --conditions=react-server --enable-source-maps dist/scripts/create-admin.mjs");
    expect(scripts["build:scripts"]).toBe("node scripts/build-scripts.mjs");
  });

  it("development scripts that use the database client run through scripts/run-ts.mjs (target-aware), never bare tsx", () => {
    for (const [name, command] of Object.entries(scripts)) {
      if (/scripts\/(?!db-guard)[\w/-]+\.ts|prisma\/seed\.ts/.test(command)) expect(command, name).toMatch(/^node scripts\/run-ts\.mjs /);
    }
  });

  it("the build tooling it relies on is declared: esbuild as a devDependency, @next/env via next", () => {
    expect(packageJson.devDependencies.esbuild).toBeDefined();
    expect(packageJson.dependencies.next).toBeDefined();
  });

  async function loadPrismaConfig(file: string) {
    vi.resetModules();
    vi.doMock("dotenv/config", () => ({}));
    vi.stubEnv("MYSQL_DIRECT_URL", "mysql://migrator:unit@mysql.invalid:3306/app");
    vi.stubEnv("DIRECT_URL", "postgresql://migrator:unit@pg.invalid:5432/app");
    vi.stubEnv("DATABASE_URL", "postgresql://app:unit@pg.invalid:5432/app");
    const config = (await import(/* @vite-ignore */ path.join(root, file))).default as { schema: string; migrations: { path: string; seed?: string }; datasource: { url?: string } };
    vi.doUnmock("dotenv/config");
    return config;
  }

  it("the MySQL Prisma config reads only MYSQL_DIRECT_URL, uses the MySQL schema and migrations, and seeds only a MySQL target", async () => {
    const config = await loadPrismaConfig("prisma/mysql/prisma.config.ts");
    expect(config.datasource.url).toBe("mysql://migrator:unit@mysql.invalid:3306/app");
    expect(path.normalize(config.schema)).toBe(path.normalize(path.join(root, "prisma/mysql/schema.prisma")));
    expect(path.normalize(config.migrations.path)).toBe(path.normalize(path.join(root, "prisma/mysql/migrations")));
    expect(config.migrations.seed).toBe("node scripts/run-ts.mjs --expect-target=mysql --conditions=react-server prisma/seed.ts");
  });

  it("the root (PostgreSQL) Prisma config is unchanged except its seed, which refuses a MySQL target", async () => {
    const config = await loadPrismaConfig("prisma.config.ts");
    expect(config.datasource.url).toBe("postgresql://migrator:unit@pg.invalid:5432/app");
    expect(config.schema).toBe("prisma/schema.prisma");
    expect(config.migrations.seed).toBe("node scripts/run-ts.mjs --expect-target=postgresql --conditions=react-server prisma/seed.ts");
  });

  it("the MySQL config has no URL when MYSQL_DIRECT_URL is unset (the CLI refuses; it never falls back to DATABASE_URL)", async () => {
    vi.resetModules();
    vi.doMock("dotenv/config", () => ({}));
    vi.stubEnv("MYSQL_DIRECT_URL", undefined as unknown as string);
    vi.stubEnv("DATABASE_URL", "mysql://app:unit@mysql.invalid:3306/app");
    const config = (await import(/* @vite-ignore */ path.join(root, "prisma/mysql/prisma.config.ts"))).default as { datasource: { url?: string } };
    vi.doUnmock("dotenv/config");
    expect(config.datasource.url).toBeUndefined();
  });
});

describe("scripts/run-ts.mjs (tsx development runner)", () => {
  it("DB_PROVIDER from the environment wins; otherwise the .env value (quoted, commented or exported)", () => {
    expect(configuredProvider({ DB_PROVIDER: "postgresql" }, "DB_PROVIDER=mysql")).toBe("postgresql");
    expect(configuredProvider({ DB_PROVIDER: "" }, "DB_PROVIDER=mysql")).toBe("");
    expect(configuredProvider({}, 'X=1\nDB_PROVIDER="mysql"\n')).toBe("mysql");
    expect(configuredProvider({}, "export DB_PROVIDER='mysql'")).toBe("mysql");
    expect(configuredProvider({}, "DB_PROVIDER=mysql # local MySQL\r\n")).toBe("mysql");
    expect(configuredProvider({}, "# DB_PROVIDER=mysql\nOTHER=1")).toBeUndefined();
    expect(configuredProvider({}, undefined)).toBeUndefined();
  });

  it("passes the target's tsconfig to tsx, keeping every other argument in order", () => {
    expect(tsxInvocation(["--conditions=react-server", "scripts/outbox-worker.ts", "--once"], undefined)).toEqual({
      target: "postgresql",
      args: ["--tsconfig", "tsconfig.json", "--conditions=react-server", "scripts/outbox-worker.ts", "--once"],
    });
    expect(tsxInvocation(["scripts/create-admin.ts", "--email", "a@b.c"], "mysql").args).toEqual(["--tsconfig", "tsconfig.mysql.json", "scripts/create-admin.ts", "--email", "a@b.c"]);
  });

  it("--expect-target refuses a different configured database (the MySQL seed can't reach PostgreSQL)", () => {
    expect(() => tsxInvocation(["--expect-target=mysql", "prisma/seed.ts"], undefined)).toThrow(/for mysql, but DB_PROVIDER selects postgresql/);
    expect(() => tsxInvocation(["--expect-target=postgresql", "prisma/seed.ts"], "mysql")).toThrow(/for postgresql, but DB_PROVIDER selects mysql/);
    expect(tsxInvocation(["--expect-target=mysql", "prisma/seed.ts"], "mysql").args).toEqual(["--tsconfig", "tsconfig.mysql.json", "prisma/seed.ts"]);
    expect(() => tsxInvocation(["--expect-target=oracle", "x.ts"], "mysql")).toThrow(/--expect-target must be one of/);
  });

  it("refuses an invalid DB_PROVIDER or a missing script", () => {
    expect(() => tsxInvocation(["x.ts"], "sqlite")).toThrow(/DB_PROVIDER must be one of/);
    expect(() => tsxInvocation(["--conditions=react-server"], "mysql")).toThrow(/No script given/);
  });
});

describe("scripts/build-scripts.mjs (compiled production scripts)", () => {
  it("compiles the worker and admin bootstrap with the target's tsconfig", () => {
    expect(Object.keys(ENTRY_POINTS).sort()).toEqual(["create-admin", "job-worker", "outbox-worker"]);
    for (const target of DATABASE_TARGETS) {
      const options = buildOptions(target, new Set()) as { tsconfig: string; format: string; platform: string; bundle: boolean };
      expect(path.basename(options.tsconfig)).toBe(databaseTargetTsconfig(target));
      expect(options).toMatchObject({ format: "esm", platform: "node", bundle: true });
    }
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

  it("fails when the output needs a package a production install lacks, or the other database's driver", () => {
    const dependencies = { "@prisma/client": "1", "@prisma/adapter-pg": "1", pg: "1", next: "1" };
    expect(dependencyProblems(["node:fs", "fs", "@prisma/client/runtime/client", "next/server"], { dependencies, target: "mysql" })).toEqual([]);
    expect(dependencyProblems(["tsx"], { dependencies, target: "mysql" })).toEqual(["tsx is required at run time but is not a production dependency in package.json"]);
    expect(dependencyProblems(["@prisma/adapter-pg", "pg/lib"], { dependencies, target: "mysql" })).toEqual([
      "@prisma/adapter-pg is reachable from a mysql build",
      "pg is reachable from a mysql build",
    ]);
    expect(dependencyProblems(["@prisma/adapter-pg"], { dependencies, target: "postgresql" })).toEqual([]);
    expect(FORBIDDEN_PACKAGES.mysql).toEqual(["pg", "@prisma/adapter-pg"]);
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
