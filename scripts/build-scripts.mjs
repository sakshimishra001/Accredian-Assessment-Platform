/**
 * Compile the production command-line scripts into self-contained ES modules in dist/scripts, for the
 * database target DB_PROVIDER selects (config/database-target.cjs; read like `next build` reads it) —
 * the same Prisma client and driver adapter as `next build` in the same environment. Run at image build time, next to `npm run build`:
 *
 *   npm run build:scripts                     (DB_PROVIDER=mysql for a MySQL image)
 *   node dist/scripts/job-worker.mjs          (npm run jobs:start)
 *   node dist/scripts/outbox-worker.mjs       (npm run outbox:start)
 *   node dist/scripts/create-admin.mjs …      (npm run staff:create-admin:start -- --email … --name …)
 *
 * Application code is bundled; npm packages stay external and must be production `dependencies` —
 * the build fails otherwise, so a production install (npm ci --omit=dev) can run the output without
 * tsx, dotenv or the Prisma CLI. Builds for MySQL must not reach the PostgreSQL driver, and the reverse.
 */
import { createRequire, builtinModules } from "node:module";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { databaseTarget, databaseTargetTsconfig } = require("../config/database-target.cjs");

const root = fileURLToPath(new URL("..", import.meta.url));

/** The scripts a production image runs. */
export const ENTRY_POINTS = { "job-worker": "scripts/job-worker.ts", "outbox-worker": "scripts/outbox-worker.ts", "create-admin": "scripts/create-admin.ts" };
export const OUT_DIR = "dist/scripts";
/**
 * Written next to the scripts: the npm packages they load at run time, with the version ranges from
 * package.json. The worker image installs exactly these (from the lockfile) and nothing else.
 */
export const RUNTIME_MANIFEST = "runtime-dependencies.json";

/** The manifest's content: each runtime package with its declared range (package.json dependencies). */
export function runtimeManifest(packages, dependencies) {
  const missing = packages.filter((name) => !Object.hasOwn(dependencies, name));
  if (missing.length) throw new Error(`not production dependencies: ${missing.join(", ")}`);
  return { dependencies: Object.fromEntries([...packages].sort().map((name) => [name, dependencies[name]])) };
}

/** Packages bundled into the output instead of being required at run time. */
export const BUNDLED_PACKAGES = new Set([
  // Loads .env when one exists (development parity); a devDependency, so it must be bundled.
  "dotenv",
  // React-server import guard; replaced by an empty module (these scripts are server code).
  "server-only",
]);

/** Packages that must never be reachable from a build for the other database. */
export const FORBIDDEN_PACKAGES = {
  mysql: ["pg", "@prisma/adapter-pg"],
  postgresql: [],
};

const builtins = new Set([...builtinModules, ...builtinModules.map((m) => `node:${m}`)]);

/** The npm package a bare import specifier belongs to ("@scope/name/sub" → "@scope/name"). */
export function packageName(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** True for specifiers resolved inside the project (relative, absolute, or the `@/` source alias). */
export function isProjectSpecifier(specifier) {
  return specifier.startsWith(".") || specifier.startsWith("/") || specifier.startsWith("@/") || /^[A-Za-z]:[\\/]/.test(specifier);
}

/**
 * The specifier to emit for an external import. Node's ES-module loader resolves a package subpath
 * only through the package's `exports` map; packages without one (e.g. `next`: `next/server`) need the
 * real file, so the subpath is rewritten to what Node's CommonJS resolver finds (`next/server.js`).
 */
export function externalSpecifier(specifier, from = root) {
  const name = packageName(specifier);
  if (specifier === name || builtins.has(specifier)) return specifier;
  const pkgDir = path.join(from, "node_modules", name);
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  } catch {
    return specifier; // not installed here: reported by dependencyProblems if it matters
  }
  if (manifest.exports !== undefined) return specifier;
  const resolved = require.resolve(specifier, { paths: [from] });
  return `${name}/${path.relative(pkgDir, resolved).split(path.sep).join("/")}`;
}

/**
 * What the output requires at run time that a production install wouldn't provide, and any package
 * that is forbidden for this target. `externals` are the bare specifiers esbuild left external.
 */
export function dependencyProblems(externals, { dependencies, target }) {
  const problems = [];
  for (const specifier of externals) {
    if (builtins.has(specifier)) continue;
    const name = packageName(specifier);
    if (FORBIDDEN_PACKAGES[target].includes(name)) problems.push(`${name} is reachable from a ${target} build`);
    else if (!(name in dependencies)) problems.push(`${name} is required at run time but is not a production dependency in package.json`);
  }
  return [...new Set(problems)];
}

/** esbuild options for one target (exported for tests; no I/O). */
export function buildOptions(target, externalSpecifiers) {
  return {
    absWorkingDir: root,
    entryPoints: Object.fromEntries(Object.entries(ENTRY_POINTS).map(([name, file]) => [name, path.join(root, file)])),
    outdir: path.join(root, OUT_DIR),
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node22",
    sourcemap: true,
    // `@/…` (including the target's Prisma client and driver adapter) resolves through these paths.
    tsconfig: path.join(root, databaseTargetTsconfig(target)),
    logLevel: "warning",
    metafile: true,
    // CommonJS code bundled into an ES module (dotenv) calls require() for Node built-ins.
    banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
    plugins: [
      {
        name: "production-externals",
        setup(build) {
          build.onResolve({ filter: /.*/ }, (args) => {
            if (args.kind === "entry-point" || isProjectSpecifier(args.path)) return undefined;
            if (args.path === "server-only") return { path: "server-only", namespace: "empty-module" };
            if (BUNDLED_PACKAGES.has(packageName(args.path))) return undefined;
            externalSpecifiers.add(args.path);
            return { path: externalSpecifier(args.path), external: true };
          });
          build.onLoad({ filter: /.*/, namespace: "empty-module" }, () => ({ contents: "export {};", loader: "js" }));
        },
      },
    ],
  };
}

async function main() {
  // Read DB_PROVIDER exactly as `next build` does (environment, then .env.production.local, .env.local,
  // .env.production, .env), so the scripts and the web build always target the same database.
  require("@next/env").loadEnvConfig(root, false, { info: () => {}, error: console.error });
  const target = databaseTarget();
  const { build } = await import("esbuild");
  const { dependencies = {} } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
  rmSync(path.join(root, OUT_DIR), { recursive: true, force: true });
  const externals = new Set();
  await build(buildOptions(target, externals));
  const problems = dependencyProblems(externals, { dependencies, target });
  if (problems.length) {
    console.error(`build:scripts (${target}) failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
    process.exit(1);
  }
  const packages = [...new Set([...externals].filter((s) => !builtins.has(s)).map(packageName))].sort();
  writeFileSync(path.join(root, OUT_DIR, RUNTIME_MANIFEST), `${JSON.stringify(runtimeManifest(packages, dependencies), null, 2)}\n`);
  console.log(`build:scripts: ${Object.keys(ENTRY_POINTS).join(", ")} → ${OUT_DIR} for ${target}; runtime packages: ${packages.join(", ")}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
