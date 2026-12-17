import { describe, expect, it } from "vitest";
import { packagesToRemove, resolveKey, runtimeClosure } from "../../scripts/prune-runtime-deps.mjs";

// A small lockfile shaped like the real one: an app package with a nested copy, an optional platform
// binary (one installed, one for another platform), an optional peer (the CLI) and a required peer.
const lock = {
  packages: {
    "": { dependencies: { app: "1" }, devDependencies: { cli: "1", testtool: "1" } },
    "node_modules/app": { version: "1.0.0", dependencies: { shared: "^2", util: "1" }, optionalDependencies: { "bin-linux": "1", "bin-win": "1" }, peerDependencies: { react: "*", cli: "*" }, peerDependenciesMeta: { cli: { optional: true } } },
    "node_modules/app/node_modules/shared": { version: "2.0.0" },
    "node_modules/shared": { version: "1.0.0" },
    "node_modules/util": { version: "1.0.0", dependencies: { shared: "^1" } },
    "node_modules/bin-linux": { version: "1.0.0", optional: true },
    "node_modules/bin-win": { version: "1.0.0", optional: true },
    "node_modules/react": { version: "19.0.0" },
    "node_modules/cli": { version: "1.0.0", dev: true, dependencies: { "cli-engine": "1" } },
    "node_modules/cli-engine": { version: "1.0.0", dev: true },
    "node_modules/testtool": { version: "1.0.0", dev: true },
    "node_modules/testtool/node_modules/shared": { version: "3.0.0", dev: true },
  },
};
const notOnDisk = new Set(["node_modules/bin-win"]); // another platform's binary
const installed = (key: string) => !notOnDisk.has(key);

describe("scripts/prune-runtime-deps.mjs (worker / migrate image dependencies)", () => {
  it("resolves like Node: the nearest node_modules folder first, then outward", () => {
    expect(resolveKey(lock.packages, "node_modules/app", "shared", installed)).toBe("node_modules/app/node_modules/shared");
    expect(resolveKey(lock.packages, "node_modules/util", "shared", installed)).toBe("node_modules/shared");
    expect(resolveKey(lock.packages, "", "app", installed)).toBe("node_modules/app");
    expect(resolveKey(lock.packages, "node_modules/app", "bin-win", installed)).toBeUndefined();
  });

  it("keeps the manifest's packages, their dependencies, installed optional ones and required peers — nothing else", () => {
    const keep = runtimeClosure(lock, { app: "1" }, installed);
    expect([...keep].sort()).toEqual([
      "node_modules/app",
      "node_modules/app/node_modules/shared",
      "node_modules/bin-linux",
      "node_modules/react",
      "node_modules/shared",
      "node_modules/util",
    ]);
    // An optional peer (the CLI) and dev-only packages are not kept, even though they are installed.
    expect(keep.has("node_modules/cli")).toBe(false);
    expect(keep.has("node_modules/testtool")).toBe(false);
  });

  it("removes the rest, outermost folders only (nested copies go with them)", () => {
    const keep = runtimeClosure(lock, { app: "1" }, installed);
    expect(packagesToRemove(lock, keep, installed)).toEqual(["node_modules/cli", "node_modules/testtool", "node_modules/cli-engine"].sort((a, b) => a.length - b.length));
  });

  it("fails when a required dependency is not installed, instead of producing a broken image", () => {
    const broken = (key: string) => key !== "node_modules/util";
    expect(() => runtimeClosure(lock, { app: "1" }, broken)).toThrow(/required packages are not installed: util \(needed by node_modules\/app\)/);
    expect(() => runtimeClosure(lock, { nothere: "1" }, installed)).toThrow(/nothere \(needed by the manifest\)/);
  });

  it("an optional peer that a manifest asks for directly is kept (e.g. the migrate image's Prisma CLI)", () => {
    const keep = runtimeClosure(lock, { cli: "1" }, installed);
    expect([...keep].sort()).toEqual(["node_modules/cli", "node_modules/cli-engine"]);
  });
});
