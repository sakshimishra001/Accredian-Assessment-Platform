import { describe, expect, it, vi } from "vitest";
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from "@/lib/errors";
import { ERROR_REPORTING_TYPE, errorReportEntry, pathOnly, reportServerError } from "@/server/observability/error-report";

/* P1 item 11: server errors reported in Google Cloud Error Reporting's format, without personal data. */

const req = { path: "/set-password?token=SECRET-ONE-TIME-TOKEN#x", method: "POST" };
const ctx = { routePath: "/set-password", routeType: "action" };

describe("errorReportEntry", () => {
  it("formats an unexpected error for Error Reporting: @type, severity, stack trace in message, service", () => {
    const err = new TypeError("Cannot read properties of undefined");
    const e = errorReportEntry(err, req, ctx, { K_SERVICE: "assessment-web", K_REVISION: "assessment-web-00042" })!;
    expect(e["@type"]).toBe(ERROR_REPORTING_TYPE);
    expect(e.severity).toBe("ERROR");
    expect(e.message.startsWith("TypeError: Cannot read properties of undefined\n")).toBe(true);
    expect(e.message).toMatch(/\n\s+at /);
    expect(e.serviceContext).toEqual({ service: "assessment-web", version: "assessment-web-00042" });
    expect(e.context).toEqual({ httpRequest: { method: "POST", url: "/set-password" }, reportLocation: { functionName: "action /set-password" } });
  });

  it("never includes the query string, fragment or anything secret from the URL", () => {
    const e = errorReportEntry(new Error("boom"), req, ctx, {})!;
    expect(JSON.stringify(e)).not.toContain("SECRET-ONE-TIME-TOKEN");
    expect(pathOnly("/a/b?x=1")).toBe("/a/b");
    expect(pathOnly("?x=1")).toBe("/");
  });

  it("defaults the service name outside Cloud Run", () => {
    expect(errorReportEntry(new Error("x"), req, {}, {})!.serviceContext).toEqual({ service: "accredian-assessment-web" });
  });

  it("does not report expected outcomes (validation, forbidden, not found, conflict, unavailable)", () => {
    for (const err of [new ValidationError("bad"), new NotFoundError("gone"), new ConflictError("taken"), new ServiceUnavailableError("later")]) {
      expect(errorReportEntry(err, req, ctx, {})).toBeNull();
    }
  });

  it("does not report Next.js redirect / not-found signals", () => {
    expect(errorReportEntry(Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" }), req, ctx, {})).toBeNull();
    expect(errorReportEntry(Object.assign(new Error("x"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" }), req, ctx, {})).toBeNull();
  });

  it("does report database and network faults (Prisma P-codes, Node E-codes)", () => {
    expect(errorReportEntry(Object.assign(new Error("Unable to start a transaction"), { code: "P2028" }), req, ctx, {})).not.toBeNull();
    expect(errorReportEntry(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }), req, ctx, {})).not.toBeNull();
  });

  it("keeps a React digest and handles thrown non-errors", () => {
    expect(errorReportEntry(Object.assign(new Error("render failed"), { digest: "1234567" }), req, ctx, {})!.digest).toBe("1234567");
    expect(errorReportEntry("plain string", req, ctx, {})!.message).toMatch(/^Error: plain string/);
  });

  it("caps very long messages", () => {
    expect(errorReportEntry(new Error("x".repeat(20_000)), req, ctx, {})!.message.length).toBe(8000);
  });
});

describe("reportServerError", () => {
  it("prints one JSON line to stderr, and never throws", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    reportServerError(new Error("boom"), req, ctx);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(spy.mock.calls[0][0] as string).evt).toBe("server.error");
    spy.mockImplementation(() => {
      throw new Error("stderr closed");
    });
    expect(() => reportServerError(new Error("boom"), req, ctx)).not.toThrow();
    spy.mockRestore();
  });
});
