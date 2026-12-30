/**
 * Runs once when a server instance starts, before it handles requests. On the Node.js runtime it
 * validates the environment (see instrumentation-node.ts), so a misconfigured production server
 * stops at startup with a clear message instead of failing on the first request.
 */
export async function register() {
  // `next build` is not a server start: the runtime environment is checked when the server starts.
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    try {
      // Loading it can itself throw (a module that validates configuration as it loads): that must
      // stop the server too, not leave Next.js running without it.
      await import("./instrumentation-node");
    } catch (err) {
      exitOnStartupError(err);
    }
    // Then check the database sessions (READ COMMITTED, UTC).
    const { checkDatabaseSessionOrExit } = await import("./instrumentation-db");
    await checkDatabaseSessionOrExit();
  }
}

/** Print the reason (the message only: no stack trace; configuration messages never hold values) and exit. */
function exitOnStartupError(err: unknown): never {
  console.error(err instanceof Error ? err.message : String(err));
  console.error("The server will not start until this is fixed.");
  return process.exit(1);
}

/**
 * Every server error Next.js captures (rendering, route handlers, server actions, proxy) is reported
 * as one JSON line that Google Cloud Error Reporting groups (src/server/observability/error-report.ts).
 * No headers, cookies, bodies or query strings are included.
 */
export async function onRequestError(err: unknown, request: { path: string; method: string }, context: { routePath?: string; routeType?: string }) {
  const { reportServerError } = await import("./server/observability/error-report");
  reportServerError(err, request, context);
}
