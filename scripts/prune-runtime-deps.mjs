/**
 * Docker build helper: reduce an installed node_modules (from `npm ci`) to exactly the packages a
 * manifest needs at run time, using package-lock.json. Deterministic and offline: nothing is
 * installed or downloaded, every kept package is the locked version already on disk.
 *
 *   node scripts/prune-runtime-deps.mjs <manifest.json> [appDir]
 *
 * The manifest is `{ "dependencies": { name: range } }` (dist/scripts/runtime-dependencies.json for
 * the worker). From those packages it follows, the way Node/npm resolve them (nearest node_modules
 * folder first):
 *   - dependencies: always (a missing one fails the build);
 *   - optionalDependencies: when installed (platform-specific binaries for other platforms are not);
 *   - peerDependencies: when required; optional peers are NOT followed (e.g. @prisma/client's
 *     optional peers `prisma` and `typescript`, which would pull in the Prisma CLI).
 * Everything else under node_modules is deleted. Used instead of `npm prune`, which leaves orphans
 * and may install packages.
 */
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The lockfile key a package `name` resolves to from the package at `fromKey` ("" = the root). */
export function resolveKey(packages, fromKey, name, installed) {
  let dir = fromKey;
  for (;;) {
    const key = dir ? `${dir}/node_modules/${name}` : `node_modules/${name}`;
    if (Object.hasOwn(packages, key) && installed(key)) return key;
    if (!dir) return undefined;
    const i = dir.lastIndexOf("/node_modules/");
    dir = i === -1 ? "" : dir.slice(0, i);
  }
}

/**
 * The lockfile keys to keep. `installed(key)` says whether the package is on disk.
 * Throws when a required dependency is missing.
 */
export function runtimeClosure(lock, rootDependencies, installed) {
  const packages = lock.packages ?? {};
  const keep = new Set();
  const queue = [];
  const missing = [];
  const need = (fromKey, name, required) => {
    const key = resolveKey(packages, fromKey, name, installed);
    if (!key) {
      if (required) missing.push(`${name} (needed by ${fromKey || "the manifest"})`);
      return;
    }
    if (!keep.has(key)) {
      keep.add(key);
      queue.push(key);
    }
  };
  for (const name of Object.keys(rootDependencies)) need("", name, true);
  while (queue.length) {
    const key = queue.shift();
    const entry = packages[key];
    for (const name of Object.keys(entry.dependencies ?? {})) need(key, name, true);
    for (const name of Object.keys(entry.optionalDependencies ?? {})) need(key, name, false);
    for (const name of Object.keys(entry.peerDependencies ?? {})) {
      if (!entry.peerDependenciesMeta?.[name]?.optional) need(key, name, true);
    }
  }
  if (missing.length) throw new Error(`required packages are not installed: ${missing.join(", ")}`);
  return keep;
}

/** Lockfile keys of installed packages that are not kept (outermost first; nested ones go with them). */
export function packagesToRemove(lock, keep, installed) {
  return Object.keys(lock.packages ?? {})
    .filter((key) => key.startsWith("node_modules/") && !keep.has(key) && installed(key))
    .sort((a, b) => a.length - b.length)
    .filter((key, i, all) => !all.slice(0, i).some((outer) => key.startsWith(`${outer}/`)));
}

function main() {
  const [manifestPath, appDir = process.cwd()] = process.argv.slice(2);
  if (!manifestPath) throw new Error("usage: node scripts/prune-runtime-deps.mjs <manifest.json> [appDir]");
  const { dependencies = {} } = JSON.parse(readFileSync(manifestPath, "utf8"));
  const lock = JSON.parse(readFileSync(path.join(appDir, "package-lock.json"), "utf8"));
  const installed = (key) => existsSync(path.join(appDir, key, "package.json"));
  const keep = runtimeClosure(lock, dependencies, installed);
  const remove = packagesToRemove(lock, keep, installed);
  for (const key of remove) rmSync(path.join(appDir, key), { recursive: true, force: true });
  // npm's hidden lockfile describes the old tree; the .bin links of removed packages are dangling.
  rmSync(path.join(appDir, "node_modules", ".package-lock.json"), { force: true });
  rmSync(path.join(appDir, "node_modules", ".bin"), { recursive: true, force: true });
  console.log(`prune-runtime-deps: kept ${keep.size} packages for ${Object.keys(dependencies).length} runtime dependencies; removed ${remove.length}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  try {
    main();
  } catch (err) {
    console.error(`prune-runtime-deps: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
