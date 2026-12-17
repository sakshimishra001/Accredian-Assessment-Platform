/**
 * A fake Google Cloud Storage server for tests (Task 3.2b): a real HTTP server on 127.0.0.1 that
 * answers the JSON API requests the REAL @google-cloud/storage client makes, so GcsStorage is tested
 * over its actual request behaviour with no Google account, credentials or network.
 *
 *   POST   /upload/storage/v1/b/<bucket>/o?uploadType=multipart&name=…[&ifGenerationMatch=0]
 *   GET    /storage/v1/b/<bucket>/o/<name>?alt=media      (with x-goog-hash, so the SDK verifies)
 *   DELETE /storage/v1/b/<bucket>/o/<name>
 *   GET    /<bucket>/<name>?X-Goog-…                       (a V4 signed URL: signature, expiry and
 *                                                          response-content-* honoured like GCS)
 * Task 3.2e (direct uploads):
 *   PUT    /<bucket>/<name>?X-Goog-…                       (a V4 signed upload: every signed header
 *                                                          verified; x-goog-if-generation-match: 0
 *                                                          and x-goog-content-length-range enforced)
 *   GET    /storage/v1/b/<bucket>/o/<name>                 (object metadata: size, generation)
 *   GET    …?alt=media&generation=N                         (that generation only)
 *   POST   /storage/v1/b/<sb>/o/<s>/rewriteTo/b/<db>/o/<d>  (copy; sourceGeneration, ifGenerationMatch)
 *
 * Anything else, an unknown bucket, an unsigned object URL or a bad signature is refused — as with a
 * private bucket. Faults can be injected (`failNext`), and every request is recorded.
 */
import { createHash, verify, type KeyObject } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { CRC32C } from "@google-cloud/storage";

export type FakeGcsObject = { data: Buffer; generation: number; contentType: string; contentDisposition?: string; cacheControl?: string; acl?: unknown };
export type FakeGcsRequest = { method: string; path: string; query: Record<string, string>; authorization: string | null; headers: Record<string, string | string[] | undefined>; metadata?: Record<string, unknown> };

const encode = (s: string) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
const canonicalQuery = (q: URLSearchParams) =>
  [...q.entries()]
    .filter(([k]) => k !== "X-Goog-Signature")
    .map(([k, v]) => [encode(k), encode(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");

/** The CRC32C of the bytes, base64 — as GCS reports it (the SDK verifies it). */
function crc32c(data: Buffer) {
  const c = new CRC32C();
  c.update(data);
  return c.toString();
}

/** "20261204T101500Z" → epoch ms. */
const parseGoogDate = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8), +d.slice(9, 11), +d.slice(11, 13), +d.slice(13, 15));

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** The two parts (JSON metadata, then the bytes) of a multipart/related upload. */
function parseMultipart(body: Buffer, contentType: string) {
  const boundary = /boundary="?([^";]+)"?/.exec(contentType)?.[1];
  if (!boundary) throw new Error("no boundary");
  const delimiter = Buffer.from(`--${boundary}`);
  const parts: Buffer[] = [];
  let at = body.indexOf(delimiter);
  while (at >= 0) {
    const next = body.indexOf(delimiter, at + delimiter.length);
    if (next < 0) break;
    const part = body.subarray(at + delimiter.length + 2, next - 2); // skip CRLF after the delimiter and before the next
    const split = part.indexOf("\r\n\r\n");
    parts.push(part.subarray(split + 4));
    at = next;
  }
  return { metadata: JSON.parse(parts[0].toString("utf8")) as Record<string, unknown>, data: parts[1] };
}

export async function startFakeGcs(opts: { buckets: string[]; publicKey: KeyObject; now?: () => number }) {
  const objects = new Map<string, Map<string, FakeGcsObject>>(opts.buckets.map((b) => [b, new Map()]));
  const requests: FakeGcsRequest[] = [];
  const now = opts.now ?? (() => Date.now());
  /** The next request fails with this status and a body that echoes sensitive-looking text. */
  const failNext: { status: number | null } = { status: null };
  /** Fail every request this matches (returns a status), until cleared. */
  const failIf: { match: ((r: FakeGcsRequest) => number | null) | null } = { match: null };
  let generation = 1000;

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) => ({ status, body: Buffer.from(JSON.stringify(body)), headers: { "content-type": "application/json", ...headers } });
  const apiError = (code: number, message: string) => json(code, { error: { code, message, errors: [{ reason: code === 404 ? "notFound" : "failed", message }] } });
  const meta = (bucket: string, name: string, o: FakeGcsObject) => ({
    kind: "storage#object",
    bucket,
    name,
    generation: String(o.generation),
    size: String(o.data.length),
    contentType: o.contentType,
    contentDisposition: o.contentDisposition,
    cacheControl: o.cacheControl,
    md5Hash: createHash("md5").update(o.data).digest("base64"),
    crc32c: crc32c(o.data),
  });

  async function handle(req: IncomingMessage): Promise<{ status: number; body: Buffer; headers: Record<string, string> }> {
    const url = new URL(req.url ?? "/", "http://fake-gcs");
    const query = Object.fromEntries(url.searchParams);
    const record: FakeGcsRequest = { method: req.method ?? "GET", path: url.pathname, query, authorization: req.headers.authorization ?? null, headers: req.headers };
    requests.push(record);
    const body = await readBody(req);
    const forced = failIf.match?.(record);
    if (forced) return apiError(forced, `Internal failure for ${url.href} with ${req.headers.authorization ?? "no auth"}`);
    if (failNext.status) {
      const status = failNext.status;
      failNext.status = null;
      return apiError(status, `Internal failure for ${url.href} with ${req.headers.authorization ?? "no auth"}`);
    }

    let m = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(url.pathname);
    if (m && req.method === "POST") {
      const store = objects.get(m[1]);
      if (!store) return apiError(404, "The specified bucket does not exist.");
      const { metadata, data } = parseMultipart(body, String(req.headers["content-type"]));
      record.metadata = metadata;
      const name = query.name;
      if (query.ifGenerationMatch === "0" && store.has(name)) return apiError(412, "At least one of the pre-conditions you specified did not hold.");
      const o: FakeGcsObject = {
        data: Buffer.from(data),
        generation: ++generation,
        contentType: String(metadata.contentType ?? "application/octet-stream"),
        contentDisposition: metadata.contentDisposition as string | undefined,
        cacheControl: metadata.cacheControl as string | undefined,
        acl: metadata.acl ?? query.predefinedAcl,
      };
      store.set(name, o);
      return json(200, meta(m[1], name, o));
    }

    m = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)\/rewriteTo\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
    if (m && req.method === "POST") {
      const from = objects.get(m[1]);
      const to = objects.get(m[3]);
      if (!from || !to) return apiError(404, "The specified bucket does not exist.");
      const src = from.get(decodeURIComponent(m[2]));
      if (!src || (query.sourceGeneration && Number(query.sourceGeneration) !== src.generation)) return apiError(404, "No such object.");
      const dest = decodeURIComponent(m[4]);
      if (query.ifGenerationMatch === "0" && to.has(dest)) return apiError(412, "At least one of the pre-conditions you specified did not hold.");
      const resource = body.length ? (JSON.parse(body.toString("utf8")) as Record<string, unknown>) : {};
      record.metadata = resource;
      const o: FakeGcsObject = {
        data: Buffer.from(src.data),
        generation: ++generation,
        contentType: String(resource.contentType ?? src.contentType),
        contentDisposition: (resource.contentDisposition as string | undefined) ?? src.contentDisposition,
        cacheControl: (resource.cacheControl as string | undefined) ?? src.cacheControl,
        acl: resource.acl ?? query.destinationPredefinedAcl,
      };
      to.set(dest, o);
      return json(200, { kind: "storage#rewriteResponse", totalBytesRewritten: String(o.data.length), objectSize: String(o.data.length), done: true, resource: meta(m[3], dest, o) });
    }

    m = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(url.pathname);
    if (m) {
      const store = objects.get(m[1]);
      if (!store) return apiError(404, "The specified bucket does not exist.");
      const name = decodeURIComponent(m[2]);
      const o = store.get(name);
      if (req.method === "DELETE") {
        if (!o) return apiError(404, `No such object: ${m[1]}/${name}`);
        store.delete(name);
        return { status: 204, body: Buffer.alloc(0), headers: {} };
      }
      if (req.method === "GET" && query.alt === "media") {
        if (!o || (query.generation && Number(query.generation) !== o.generation)) return apiError(404, `No such object: ${m[1]}/${name}`);
        const hash = `crc32c=${crc32c(o.data)},md5=${createHash("md5").update(o.data).digest("base64")}`;
        return { status: 200, body: o.data, headers: { "content-type": o.contentType, "x-goog-hash": hash, "x-goog-stored-content-encoding": "identity", "x-goog-generation": String(o.generation) } };
      }
      if (req.method === "GET") {
        if (!o) return apiError(404, "No such object: " + m[1] + "/" + name);
        return json(200, meta(m[1], name, o));
      }
    }

    // A browser following a signed URL: XML-API style path /<bucket>/<object>.
    m = /^\/([^/]+)\/(.+)$/.exec(url.pathname);
    if (m && (req.method === "GET" || req.method === "PUT") && objects.has(m[1])) {
      const q = url.searchParams;
      const signature = q.get("X-Goog-Signature");
      if (!signature) return { status: 403, body: Buffer.from("AccessDenied: anonymous access to a private bucket"), headers: {} };
      const host = (req.headers.host ?? "").replace(/:\d+$/, "");
      // Every signed header must arrive with the signed value (as GCS checks).
      const signedHeaders = (q.get("X-Goog-SignedHeaders") ?? "").split(";");
      const canonicalHeaders = signedHeaders.map((h) => h + ":" + (h === "host" ? host : String(req.headers[h] ?? "").trim()) + "\n").join("");
      const canonical = [req.method, url.pathname, canonicalQuery(q), canonicalHeaders, signedHeaders.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
      const date = q.get("X-Goog-Date") ?? "";
      const scope = (q.get("X-Goog-Credential") ?? "").split("/").slice(1).join("/");
      const toSign = ["GOOG4-RSA-SHA256", date, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
      if (!verify("RSA-SHA256", Buffer.from(toSign), opts.publicKey, Buffer.from(signature, "hex"))) {
        return { status: 403, body: Buffer.from("SignatureDoesNotMatch"), headers: {} };
      }
      if (now() > parseGoogDate(date) + Number(q.get("X-Goog-Expires")) * 1000) return { status: 400, body: Buffer.from("ExpiredToken"), headers: {} };
      if (req.method === "PUT") {
        const store = objects.get(m[1])!;
        const name = decodeURIComponent(m[2]);
        if (req.headers["x-goog-if-generation-match"] === "0" && store.has(name)) return { status: 412, body: Buffer.from("PreconditionFailed"), headers: {} };
        const range = /^(\d+),(\d+)$/.exec(String(req.headers["x-goog-content-length-range"] ?? ""));
        if (range && (body.length < Number(range[1]) || body.length > Number(range[2]))) return { status: 400, body: Buffer.from("EntityTooLarge"), headers: {} };
        store.set(name, { data: Buffer.from(body), generation: ++generation, contentType: String(req.headers["content-type"] ?? "application/octet-stream") });
        return { status: 200, body: Buffer.alloc(0), headers: {} };
      }
      const o = objects.get(m[1])?.get(decodeURIComponent(m[2]));
      if (!o) return { status: 404, body: Buffer.from("NoSuchKey"), headers: {} };
      const headers: Record<string, string> = { "content-type": q.get("response-content-type") ?? o.contentType };
      const disposition = q.get("response-content-disposition") ?? o.contentDisposition;
      if (disposition) headers["content-disposition"] = disposition;
      return { status: 200, body: o.data, headers };
    }
    return apiError(404, "Not Found");
  }

  const server: Server = createServer((req, res) => {
    handle(req).then(
      ({ status, body, headers }) => {
        res.writeHead(status, { ...headers, "content-length": String(body.length) });
        res.end(body);
      },
      (err) => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end(String(err));
      },
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    endpoint,
    objects,
    requests,
    failNext,
    failIf,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
