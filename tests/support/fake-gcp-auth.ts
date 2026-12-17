/**
 * Local stand-ins for Google's token services (Task 3.2d), on 127.0.0.1, so the Vercel OIDC →
 * Workload Identity Federation → impersonation → signBlob chain runs end to end with the real
 * google-auth-library and no Google account or network:
 *
 *   POST /v1/token                                                    STS token exchange (RFC 8693)
 *   POST /v1/projects/-/serviceAccounts/<email>:generateAccessToken    impersonation
 *   POST /v1/projects/-/serviceAccounts/<email>:signBlob               signing as the service account
 *
 * Each checks what Google would (grant and token types, audience, the accepted subject token,
 * bearer tokens it issued, the service account) and refuses otherwise — with error bodies that echo
 * the secrets they received, so tests can prove the app never passes them on. Faults and delays can
 * be injected; every request is recorded.
 *
 * Also: a fake GCE metadata server (for the ADC mode and for proving vercel-oidc never asks it).
 */
import { sign, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export type FakeAuthRequest = { path: string; authorization: string | null; body: Record<string, unknown> };
type Fault = { status: number } | null;

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>) {
  const server: Server = createServer((req, res) => {
    handler(req, res).catch((err) => {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(String(err));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

const send = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export async function startFakeGcpAuth(opts: { audience: string; serviceAccount: string; privateKey: KeyObject; now?: () => number }) {
  const now = opts.now ?? (() => Date.now());
  const requests: FakeAuthRequest[] = [];
  /** Subject tokens STS accepts (the Vercel OIDC tokens the test issues). */
  const acceptedSubjectTokens = new Set<string>();
  const stsTokens = new Set<string>();
  const saTokens = new Set<string>();
  const counts = { sts: 0, impersonate: 0, sign: 0 };
  const fail: { sts: Fault; impersonate: Fault; sign: Fault } = { sts: null, impersonate: null, sign: null };
  const settings = { saTokenLifetimeMs: 3_600_000, stsDelayMs: 0 };

  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const raw = await readBody(req);
    const authorization = req.headers.authorization ?? null;
    const body: Record<string, unknown> = req.headers["content-type"]?.includes("application/x-www-form-urlencoded") ? Object.fromEntries(new URLSearchParams(raw)) : raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    requests.push({ path: url.pathname, authorization, body });

    if (req.method === "POST" && url.pathname === "/v1/token") {
      counts.sts++;
      if (settings.stsDelayMs) await new Promise((r) => setTimeout(r, settings.stsDelayMs));
      const subject = String(body.subject_token ?? "");
      if (fail.sts) return send(res, fail.sts.status, { error: "invalid_grant", error_description: `Rejected subject token ${subject} for audience ${String(body.audience)}` });
      const valid =
        body.grant_type === "urn:ietf:params:oauth:grant-type:token-exchange" &&
        body.requested_token_type === "urn:ietf:params:oauth:token-type:access_token" &&
        body.subject_token_type === "urn:ietf:params:oauth:token-type:jwt" &&
        body.audience === opts.audience &&
        body.scope === "https://www.googleapis.com/auth/cloud-platform" &&
        acceptedSubjectTokens.has(subject);
      if (!valid) return send(res, 400, { error: "invalid_grant", error_description: `The audience or subject token ${subject} is invalid` });
      const token = `sts-access-${counts.sts}`;
      stsTokens.add(token);
      return send(res, 200, { access_token: token, issued_token_type: "urn:ietf:params:oauth:token-type:access_token", token_type: "Bearer", expires_in: 3600 });
    }

    const m = /^\/v1\/projects\/-\/serviceAccounts\/([^/:]+):(generateAccessToken|signBlob)$/.exec(url.pathname);
    if (req.method === "POST" && m) {
      const bearer = authorization?.replace(/^Bearer /, "") ?? "";
      if (m[2] === "generateAccessToken") {
        counts.impersonate++;
        if (fail.impersonate) return send(res, fail.impersonate.status, { error: { code: fail.impersonate.status, message: `Permission denied for ${m[1]} using ${bearer}`, status: "PERMISSION_DENIED" } });
        if (!stsTokens.has(bearer) || decodeURIComponent(m[1]) !== opts.serviceAccount) return send(res, 403, { error: { code: 403, message: `Permission 'iam.serviceAccounts.getAccessToken' denied using ${bearer}` } });
        const token = `sa-access-${counts.impersonate}`;
        saTokens.add(token);
        return send(res, 200, { accessToken: token, expireTime: new Date(now() + settings.saTokenLifetimeMs).toISOString() });
      }
      counts.sign++;
      if (fail.sign) return send(res, fail.sign.status, { error: { code: fail.sign.status, message: `signBlob denied for ${m[1]} using ${bearer}` } });
      if (!saTokens.has(bearer) || decodeURIComponent(m[1]) !== opts.serviceAccount) return send(res, 403, { error: { code: 403, message: "Permission 'iam.serviceAccounts.signBlob' denied" } });
      const signature = sign("RSA-SHA256", Buffer.from(String(body.payload), "base64"), opts.privateKey);
      return send(res, 200, { keyId: "fake-key-1", signedBlob: signature.toString("base64") });
    }
    send(res, 404, { error: "not found" });
  });

  return { ...server, requests, counts, fail, settings, acceptedSubjectTokens, stsTokens, saTokens };
}

/** A fake GCE metadata server: records every request; optionally answers like Cloud Run's. */
export async function startFakeMetadata(opts: { serviceAccount: string; accessToken: string }) {
  const hits: string[] = [];
  const server = await listen(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    hits.push(url.pathname);
    if (req.headers["metadata-flavor"] !== "Google") return send(res, 403, { error: "missing Metadata-Flavor" });
    const reply = (status: number, body: string, type = "text/plain") => {
      res.writeHead(status, { "content-type": type, "metadata-flavor": "Google" });
      res.end(body);
    };
    const p = url.pathname.replace(/\/+$/, "");
    if (p === "/computeMetadata/v1/instance" || p === "/computeMetadata/v1/project/project-id") return reply(200, "fake");
    if (p === "/computeMetadata/v1/instance/service-accounts/default/token") return reply(200, JSON.stringify({ access_token: opts.accessToken, expires_in: 3600, token_type: "Bearer" }), "application/json");
    if (p === "/computeMetadata/v1/instance/service-accounts/default/email") return reply(200, opts.serviceAccount);
    return reply(404, "not found");
  });
  return { ...server, hits };
}

/** An unsigned JWT-shaped token with the given claims (the fakes compare tokens, they don't verify them). */
export function fakeJwt(claims: Record<string, unknown>) {
  const part = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${part({ alg: "RS256", typ: "JWT", kid: "test" })}.${part(claims)}.${Buffer.from("signature").toString("base64url")}`;
}
