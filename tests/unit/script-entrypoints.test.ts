import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { builtFor } from "@/server/db-driver";

/*
 * Startup of the compiled production scripts in the worker image: the outbox worker and the
 * first-admin bootstrap (scripts/outbox-worker.ts, scripts/create-admin.ts). Each test imports the
 * real entry point (it runs main() as it loads) with process.exit recorded instead of exiting.
 * The work functions (deliverPendingEmails, createAccountWithInvite) are spies: nothing is sent or
 * written. dotenv is mocked so a local .env can't fill in what a test leaves unset.
 *
 * Runs under both unit configurations: builtFor is "postgresql" under vitest.config.mts and "mysql"
 * under vitest.mysql.config.mts, so "the other provider" covers both mismatch directions.
 */

const other = builtFor === "mysql" ? "postgresql" : "mysql";
const urlFor = (provider: string) => (provider === "mysql" ? "mysql://app:secret@127.0.0.1:1/assessment" : "postgresql://app:secret@127.0.0.1:1/assessment");

const EMPTY_RUN = { claimed: 0, sent: 0, notDelivered: 0, retrying: 0, failed: 0, handedBack: 0, leaseLost: 0 };
type Deliver = (options?: { signal?: AbortSignal }) => Promise<typeof EMPTY_RUN>;
const defaultDeliver: Deliver = async () => EMPTY_RUN;
const deliver = vi.fn<Deliver>(defaultDeliver);
const createAccount = vi.fn(async (input: { email: string }) => ({
  user: { email: input.email },
  link: { url: "https://assessment.example.invalid/set-password?token=t", expiresAt: new Date("2030-01-01T00:00:00Z") },
}));
const sessionCheck = vi.fn(async () => "checked" as const);

let errors: string[];
let logs: string[];
const originalArgv = process.argv;
/** Signal listeners present before a test (vitest's own); the ones a script adds are removed after it. */
let signalListeners: Record<"SIGTERM" | "SIGINT", NodeJS.SignalsListener[]>;

/** db.ts keeps the client on globalThis outside production (hot reload); each test needs a fresh one. */
function forgetCachedClient() {
  delete (globalThis as { prisma?: unknown }).prisma;
}

beforeEach(() => {
  vi.resetModules();
  forgetCachedClient();
  deliver.mockClear();
  deliver.mockImplementation(defaultDeliver);
  signalListeners = { SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") };
  createAccount.mockClear();
  sessionCheck.mockClear();
  errors = [];
  logs = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void errors.push(a.map(String).join(" ")));
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(" ")));
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  vi.doMock("dotenv/config", () => ({}));
  vi.doMock("@/server/email/outbox", () => ({ deliverPendingEmails: deliver }));
  vi.doMock("@/server/services/staff", () => ({ createAccountWithInvite: createAccount }));
  vi.doMock("@/server/db-session-check", () => ({ verifyDatabaseSession: sessionCheck }));
  vi.stubEnv("DATABASE_URL", undefined);
  vi.stubEnv("DB_PROVIDER", undefined);
  vi.stubEnv("OUTBOX_POLL_SECONDS", undefined);
});

afterEach(() => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    for (const l of process.listeners(signal)) if (!signalListeners[signal].includes(l)) (process as NodeJS.EventEmitter).off(signal, l as (...args: unknown[]) => void);
  }
  forgetCachedClient();
  process.argv = originalArgv;
  vi.doUnmock("dotenv/config");
  vi.doUnmock("@/server/email/outbox");
  vi.doUnmock("@/server/services/staff");
  vi.doUnmock("@/server/db-session-check");
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const SCRIPTS = {
  "outbox worker": { path: "../../scripts/outbox-worker.ts", argv: ["--once"] },
  "first-admin bootstrap": { path: "../../scripts/create-admin.ts", argv: ["--email", "ops@example.org", "--name", "Ops Admin"] },
} as const;

/** Run an entry point to its process.exit call; returns the exit code. */
async function run(script: keyof typeof SCRIPTS, argv: readonly string[] = SCRIPTS[script].argv): Promise<number | undefined> {
  const { path } = SCRIPTS[script];
  process.argv = ["node", path, ...argv];
  await import(/* @vite-ignore */ path);
  await vi.waitFor(() => expect(process.exit).toHaveBeenCalled(), { timeout: 10_000 });
  expect(process.exit).toHaveBeenCalledTimes(1);
  return vi.mocked(process.exit).mock.calls[0][0] as number | undefined;
}

function expectConciseFailure(fragment: string) {
  const output = errors.join("\n");
  expect(output).toContain(fragment);
  expect(output).not.toMatch(/\n\s+at /); // no stack frames
  expect(output).not.toContain("secret"); // never the URL's password
}

function expectNoWork() {
  expect(deliver).not.toHaveBeenCalled();
  expect(createAccount).not.toHaveBeenCalled();
  expect(sessionCheck).not.toHaveBeenCalled(); // stopped before the database is contacted
}

describe.each(Object.keys(SCRIPTS) as (keyof typeof SCRIPTS)[])("%s startup", (script) => {
  it("invalid DB_PROVIDER: exit 1 with one concise message; nothing runs", async () => {
    vi.stubEnv("DB_PROVIDER", "oracle");
    vi.stubEnv("DATABASE_URL", urlFor(builtFor));
    expect(await run(script)).toBe(1);
    expectConciseFailure('DB_PROVIDER: must be one of postgresql, mysql (got "oracle")');
    expect(errors.join("\n").match(/must be one of/g)).toHaveLength(1);
    expectNoWork();
  });

  it("missing DATABASE_URL: exit 1 with the reason; nothing runs", async () => {
    vi.stubEnv("DB_PROVIDER", builtFor);
    expect(await run(script)).toBe(1);
    expectConciseFailure("DATABASE_URL is required");
    expectNoWork();
  });

  it(`DB_PROVIDER for another build (${other} on a ${builtFor} build): exit 1 before the database is contacted`, async () => {
    vi.stubEnv("DB_PROVIDER", other);
    vi.stubEnv("DATABASE_URL", urlFor(other));
    expect(await run(script)).toBe(1);
    expectConciseFailure(`DB_PROVIDER="${other}", but this build of the application is for ${builtFor}`);
    expectNoWork();
  });

  it(`valid ${builtFor} configuration: selects the ${builtFor} client, checks the session, then does its work`, async () => {
    vi.stubEnv("DB_PROVIDER", builtFor);
    vi.stubEnv("DATABASE_URL", urlFor(builtFor));
    expect(await run(script)).toBe(0);
    expect(errors).toEqual([]);
    expect(sessionCheck).toHaveBeenCalledTimes(1);
    const { databaseProvider } = await import("@/server/db");
    expect(databaseProvider).toBe(builtFor);
    if (script === "outbox worker") {
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(createAccount).not.toHaveBeenCalled();
    } else {
      expect(createAccount).toHaveBeenCalledWith({ name: "Ops Admin", email: "ops@example.org", role: "ADMIN" }, null);
      expect(deliver).not.toHaveBeenCalled();
      expect(logs.join("\n")).toContain("Created administrator ops@example.org.");
    }
  });
});

describe("module loading has no database side effects", () => {
  it("loading the database client and the modules the scripts use opens no connection", async () => {
    vi.doUnmock("@/server/email/outbox");
    vi.doUnmock("@/server/services/staff");
    vi.stubEnv("DB_PROVIDER", builtFor);
    vi.stubEnv("DATABASE_URL", urlFor(builtFor));
    const connect = vi.fn(async () => {
      throw new Error("no connection expected while modules load");
    });
    vi.doMock("@/server/db-driver", () => ({
      builtFor,
      createDriverAdapter: () => ({ provider: builtFor === "mysql" ? "mysql" : "postgres", adapterName: "test-recorder", connect }),
    }));
    try {
      const { db } = await import("@/server/db");
      await import("@/server/email/outbox");
      await import("@/server/services/staff");
      expect(db).toBeDefined();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@/server/db-driver");
    }
  });
});

describe("outbox worker: OUTBOX_POLL_SECONDS", () => {
  /** db.ts caches its client on globalThis outside production: absent means the client was never created. */
  const clientCreated = () => (globalThis as { prisma?: unknown }).prisma !== undefined;

  describe.each([
    ["--once", ["--once"]],
    ["continuous", []],
  ] as const)("%s mode", (_mode, argv) => {
    it.each(["abc", "", "Infinity", "4", "0", "-30", "86401"])("invalid %j: exit 1 before the database client is created; nothing runs", async (raw) => {
      vi.stubEnv("DB_PROVIDER", builtFor);
      vi.stubEnv("DATABASE_URL", urlFor(builtFor));
      vi.stubEnv("OUTBOX_POLL_SECONDS", raw);
      expect(await run("outbox worker", argv)).toBe(1);
      expectConciseFailure("OUTBOX_POLL_SECONDS must be a number of seconds from 5 to 86400");
      expect(errors).toHaveLength(1);
      expectNoWork();
      expect(clientCreated()).toBe(false);
      expect(logs.join("\n")).not.toContain("polling every");
    });
  });

  it("the interval is checked before the rest of the configuration", async () => {
    vi.stubEnv("OUTBOX_POLL_SECONDS", "abc"); // and no DATABASE_URL / DB_PROVIDER at all
    expect(await run("outbox worker")).toBe(1);
    expectConciseFailure("OUTBOX_POLL_SECONDS must be");
    expect(errors.join("\n")).not.toContain("DATABASE_URL");
    expectNoWork();
  });

  it("a valid explicit value is accepted (one --once pass)", async () => {
    vi.stubEnv("DB_PROVIDER", builtFor);
    vi.stubEnv("DATABASE_URL", urlFor(builtFor));
    vi.stubEnv("OUTBOX_POLL_SECONDS", "5");
    expect(await run("outbox worker")).toBe(0);
    expect(errors).toEqual([]);
    expect(deliver).toHaveBeenCalledTimes(1);
  });
});

describe("outbox worker: SIGTERM / SIGINT and database disconnection", () => {
  const disconnect = vi.fn(async () => {});

  /** Valid configuration, with the database client replaced by one whose $disconnect is recorded. */
  function validOutbox() {
    vi.stubEnv("DB_PROVIDER", builtFor);
    vi.stubEnv("DATABASE_URL", urlFor(builtFor));
    disconnect.mockClear();
    vi.doMock("@/server/db", () => ({ db: { $disconnect: disconnect }, databaseProvider: builtFor }));
  }

  /** A pass that stays "sending" until released, recording the signal it was given. */
  function blockingPass() {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const seen: AbortSignal[] = [];
    deliver.mockImplementation(async (options?: { signal?: AbortSignal }) => {
      seen.push(options!.signal!);
      await gate;
      return { ...EMPTY_RUN, claimed: 3, notDelivered: 1, handedBack: 2 };
    });
    return { release, seen };
  }

  async function start(argv: string[]) {
    const path = SCRIPTS["outbox worker"].path;
    process.argv = ["node", path, ...argv];
    await import(/* @vite-ignore */ path);
  }
  const exitCodes = () => vi.mocked(process.exit).mock.calls.map((c) => c[0]);
  const events = () => logs.concat(errors).filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as { evt: string; worker?: string });

  afterEach(() => vi.doUnmock("@/server/db"));

  it("continuous: SIGTERM during a pass claims nothing more, lets the pass finish, disconnects, exits 0", async () => {
    validOutbox();
    const { release, seen } = blockingPass();
    await start([]);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    process.emit("SIGTERM", "SIGTERM");
    expect(seen[0].aborted).toBe(true); // the pass starts no further email and hands the rest back
    await new Promise((r) => setTimeout(r, 30));
    expect(process.exit).not.toHaveBeenCalled(); // still waiting for the email being sent
    expect(disconnect).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([0]);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1); // no new pass after the signal
    expect(events().map((e) => e.evt)).toEqual(expect.arrayContaining(["worker.signal", "worker.stopping", "worker.stopped"]));
    expect(events().every((e) => e.worker === "outbox")).toBe(true);
    expect(errors.filter((l) => !l.startsWith("{"))).toEqual([]);
  });

  it("--once: SIGINT during the pass is handled the same way (exit 0 after the pass, disconnected)", async () => {
    validOutbox();
    const { release, seen } = blockingPass();
    await start(["--once"]);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    process.emit("SIGINT", "SIGINT");
    expect(seen[0].aborted).toBe(true);
    release();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([0]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["--once", ["--once"]],
    ["continuous", []],
  ])("%s: a pass still sending when the 8 s grace runs out ends the process with exit 1 (disconnected)", async (_mode, argv) => {
    validOutbox();
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warnings.push(a.map(String).join(" ")));
    const { release } = blockingPass();
    await start(argv);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      process.emit("SIGTERM", "SIGTERM");
      await vi.advanceTimersByTimeAsync(7_999);
      expect(process.exit).not.toHaveBeenCalled(); // still within the grace
      await vi.advanceTimersByTimeAsync(1);
    } finally {
      vi.useRealTimers();
    }
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([1]);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(warnings.map((l) => JSON.parse(l).evt)).toContain("outbox.pass_abandoned");
    release(); // (in production the process has ended) let the test's pass settle
    await new Promise((r) => setTimeout(r, 20));
    expect(process.exit).toHaveBeenCalledTimes(1);
  });

  it("a second signal exits 1 at once (the pass is not waited for)", async () => {
    validOutbox();
    const warnings: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...a: unknown[]) => void warnings.push(a.map(String).join(" ")));
    const { release } = blockingPass();
    await start([]);
    await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1));
    process.emit("SIGTERM", "SIGTERM");
    process.emit("SIGTERM", "SIGTERM");
    expect(exitCodes()).toEqual([1]);
    expect(warnings.map((l) => JSON.parse(l))).toEqual([expect.objectContaining({ evt: "worker.forced_exit", worker: "outbox", signal: "SIGTERM" })]);
    // (In production the process ends here.) Let the test's script finish so nothing exits later.
    release();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalledTimes(2));
  });

  it("a signal during startup, before any pass: no email is claimed; exit 0, disconnected", async () => {
    validOutbox();
    let releaseSession!: () => void;
    sessionCheck.mockImplementationOnce(() => new Promise((r) => (releaseSession = () => r("checked"))));
    await start([]);
    await vi.waitFor(() => expect(sessionCheck).toHaveBeenCalled());
    process.emit("SIGTERM", "SIGTERM");
    releaseSession();
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([0]);
    expect(deliver).not.toHaveBeenCalled();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("--once normal exit disconnects the database", async () => {
    validOutbox();
    await start(["--once"]);
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([0]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("--once pass error: exit 1 with the message, and the database is still disconnected", async () => {
    validOutbox();
    deliver.mockImplementation(async () => {
      throw new Error("Outbox claim failed");
    });
    await start(["--once"]);
    await vi.waitFor(() => expect(process.exit).toHaveBeenCalled());
    expect(exitCodes()).toEqual([1]);
    expect(errors).toEqual(["Outbox claim failed"]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
