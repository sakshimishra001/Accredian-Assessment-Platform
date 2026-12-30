/*
 * Server error reporting (P1 item 11), with no vendor SDK: each unexpected server error is written to
 * stderr as one JSON line in the format Google Cloud Error Reporting recognises on Cloud Run (the
 * ReportedErrorEvent @type plus the stack trace in `message`). Error Reporting then groups the errors,
 * counts them and can notify. Locally the same line is simply printed.
 *
 * Privacy: only the request method, the path WITHOUT its query string (queries can hold one-time
 * tokens), the route and the error. Never headers, cookies, bodies or query values.
 *
 * Expected outcomes (DomainError: validation, forbidden, not found, conflict, unavailable) are not
 * reported: they are answers, not faults.
 */

export const ERROR_REPORTING_TYPE = "type.googleapis.com/google.devtools.clouderrorreporting.v1beta1.ReportedErrorEvent";

/** Longest message kept (Error Reporting accepts more, but a huge message is never useful). */
const MAX_MESSAGE = 8_000;

export interface ErrorRequest {
  path: string;
  method: string;
}

export interface ErrorContext {
  routePath?: string;
  routeType?: string;
}

const DOMAIN_CODES = new Set(["VALIDATION", "FORBIDDEN", "NOT_FOUND", "CONFLICT", "UNAVAILABLE"]);

function isExpected(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const name = (err as { name?: unknown }).name;
  const code = (err as { code?: unknown }).code;
  // DomainError subclasses (src/lib/errors.ts): their names, or the domain codes (never Prisma's P-codes
  // or Node's E-codes, which are real faults).
  return (typeof name === "string" && /^(Domain|Validation|Forbidden|NotFound|Conflict|ServiceUnavailable)Error$/.test(name)) || (typeof code === "string" && DOMAIN_CODES.has(code));
}

/** Next.js control-flow signals (redirect(), notFound()) that pass through error handling. */
function isFrameworkSignal(err: unknown): boolean {
  const digest = typeof err === "object" && err !== null ? (err as { digest?: unknown }).digest : undefined;
  return typeof digest === "string" && /^(NEXT_REDIRECT|NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK)/.test(digest);
}

/** The path without query string or fragment. */
export function pathOnly(path: string): string {
  return path.split(/[?#]/, 1)[0] || "/";
}

/** The log entry for one server error, or null when it should not be reported. Pure. */
export function errorReportEntry(err: unknown, request: ErrorRequest, context: ErrorContext, env: Record<string, string | undefined> = process.env) {
  if (isExpected(err) || isFrameworkSignal(err)) return null;
  const e = err instanceof Error ? err : new Error(typeof err === "string" ? err : "Non-error value thrown");
  // Error Reporting reads the stack trace from `message`; it must start with "<Name>: <message>".
  const stack = e.stack && e.stack.startsWith(e.name) ? e.stack : `${e.name}: ${e.message}\n${e.stack ?? ""}`;
  const digest = typeof err === "object" && err !== null && typeof (err as { digest?: unknown }).digest === "string" ? (err as { digest: string }).digest : undefined;
  return {
    severity: "ERROR",
    "@type": ERROR_REPORTING_TYPE,
    evt: "server.error",
    message: stack.slice(0, MAX_MESSAGE),
    serviceContext: { service: env.K_SERVICE || "accredian-assessment-web", ...(env.K_REVISION ? { version: env.K_REVISION } : {}) },
    context: {
      httpRequest: { method: request.method, url: pathOnly(request.path) },
      ...(context.routePath ? { reportLocation: { functionName: `${context.routeType ?? "request"} ${context.routePath}` } } : {}),
    },
    ...(digest ? { digest } : {}),
  };
}

/** Report one error (prints one JSON line to stderr). Never throws. */
export function reportServerError(err: unknown, request: ErrorRequest, context: ErrorContext): void {
  try {
    const entry = errorReportEntry(err, request, context);
    if (entry) console.error(JSON.stringify(entry));
  } catch {
    // Reporting must never break the request.
  }
}
