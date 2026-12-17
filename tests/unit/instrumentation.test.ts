import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Server-start checks (src/instrumentation.ts). instrumentation-db.ts is always mocked;
 * instrumentation-node.ts is mocked for the valid path and real for the invalid DATABASE_URL path.
 */

const nodeLoaded = vi.fn();
const sessionCheck = vi.fn(async () => {});

class ExitCalled extends Error {
  constructor(readonly code: number | string | null | undefined) {
    super(`process.exit(${code})`);
  }
}

let errors: string[];

beforeEach(() => {
  vi.resetModules();
  nodeLoaded.mockReset();
  sessionCheck.mockReset();
  errors = [];
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  });
  vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new ExitCalled(code);
  });
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NEXT_PHASE", "");
  vi.doMock("@/instrumentation-db", () => ({ checkDatabaseSessionOrExit: sessionCheck }));
});

afterEach(() => {
  vi.doUnmock("@/instrumentation-node");
  vi.doUnmock("@/instrumentation-db");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function register() {
  const mod = await import("@/instrumentation");
  return mod.register();
}

function mockEnvironmentCheckPasses() {
  vi.doMock("@/instrumentation-node", () => {
    nodeLoaded();
    return {};
  });
}

describe("server start (instrumentation register)", () => {
  it("valid configuration: runs the environment check, then the MySQL session check, and keeps running", async () => {
    mockEnvironmentCheckPasses();
    await expect(register()).resolves.toBeUndefined();
    expect(nodeLoaded).toHaveBeenCalledTimes(1);
    expect(sessionCheck).toHaveBeenCalledTimes(1);
    expect(process.exit).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it("a PostgreSQL DATABASE_URL (real modules): exits with code 1 and a one-line reason, no stack, no session check", async () => {
    vi.stubEnv("DATABASE_URL", "postgresql://u:p@localhost:5432/assessment_dev");
    await expect(register()).rejects.toBeInstanceOf(ExitCalled);
    expect(process.exit).toHaveBeenNthCalledWith(1, 1);
    const output = errors.join("\n");
    expect(output).toContain("DATABASE_URL must be a mysql:// connection string");
    expect(output).toContain("The server will not start until this is fixed.");
    expect(output).not.toMatch(/\n\s+at /); // no stack frames
    expect(output).not.toContain("u:p@"); // never the credentials
    expect(sessionCheck).not.toHaveBeenCalled(); // nothing else runs
  });

  it("not a server start (next build, or the edge runtime): no checks run", async () => {
    mockEnvironmentCheckPasses();
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await register();
    vi.stubEnv("NEXT_PHASE", "");
    vi.stubEnv("NEXT_RUNTIME", "edge");
    await register();
    expect(nodeLoaded).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
  });
});
