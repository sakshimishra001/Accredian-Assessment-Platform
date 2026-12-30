/**
 * WP4: ClamAV scanning through clamd's INSTREAM protocol, against a fake clamd on 127.0.0.1 (real
 * TCP, no ClamAV install). Also the agreed outage rule: when the scanner can't answer, the upload is
 * refused (ServiceUnavailableError, HTTP 503) and nothing is stored or audited as infected.
 */
import { createServer, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceUnavailableError } from "@/lib/errors";
import { ClamdScanner, parseClamdReply, ScannerUnavailable } from "@/server/files/clamav";

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

type Behaviour = (received: Buffer, socket: Socket) => void;

/** A fake clamd: collects one INSTREAM upload (decoding the chunk frames) and lets `behave` reply. */
async function fakeClamd(behave: Behaviour): Promise<{ server: Server; port: number; uploads: Buffer[] }> {
  const uploads: Buffer[] = [];
  const server = createServer((socket) => {
    let buf = Buffer.alloc(0);
    let commandSeen = false;
    const body: Buffer[] = [];
    socket.on("error", () => {});
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!commandSeen) {
        const nul = buf.indexOf(0);
        if (nul < 0) return;
        expect(buf.subarray(0, nul).toString()).toBe("zINSTREAM");
        buf = buf.subarray(nul + 1);
        commandSeen = true;
      }
      while (buf.length >= 4) {
        const len = buf.readUInt32BE(0);
        if (buf.length < 4 + len) return;
        if (len === 0) {
          const received = Buffer.concat(body);
          uploads.push(received);
          buf = buf.subarray(4);
          behave(received, socket);
          return;
        }
        body.push(buf.subarray(4, 4 + len));
        buf = buf.subarray(4 + len);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  servers.push(server);
  return { server, port, uploads };
}

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((resolve) => s.close(resolve))));
});

const scanner = (port: number, overrides: Partial<{ connectTimeoutMs: number; scanTimeoutMs: number }> = {}) =>
  new ClamdScanner({ host: "127.0.0.1", port, connectTimeoutMs: 1000, scanTimeoutMs: 2000, ...overrides });

const virusAware: Behaviour = (received, socket) =>
  socket.end(received.includes(EICAR) ? "stream: Win.Test.EICAR_HDB-1 FOUND\0" : "stream: OK\0");

describe("ClamdScanner against a fake clamd", () => {
  it("a clean file → CLEAN, with the exact bytes delivered", async () => {
    const c = await fakeClamd(virusAware);
    const data = Buffer.from("just an answer file");
    expect(await scanner(c.port).scan(data)).toEqual({ status: "CLEAN", scanner: "clamav" });
    expect(c.uploads[0].equals(data)).toBe(true);
  });

  it("the EICAR test file → INFECTED with clamd's signature", async () => {
    const c = await fakeClamd(virusAware);
    expect(await scanner(c.port).scan(Buffer.from(`prefix ${EICAR} suffix`))).toEqual({ status: "INFECTED", scanner: "clamav", signature: "Win.Test.EICAR_HDB-1" });
  });

  it("a multi-chunk file (3 MB) is framed correctly and reassembled byte for byte", async () => {
    const c = await fakeClamd(virusAware);
    const data = Buffer.alloc(3 * 1024 * 1024 + 123);
    for (let i = 0; i < data.length; i++) data[i] = i % 251;
    expect((await scanner(c.port).scan(data)).status).toBe("CLEAN");
    expect(c.uploads[0].equals(data)).toBe(true);
  });

  it("an empty file is scanned (one zero-length terminator)", async () => {
    const c = await fakeClamd(virusAware);
    expect((await scanner(c.port).scan(Buffer.alloc(0))).status).toBe("CLEAN");
  });

  it.each([
    ["size limit exceeded", "INSTREAM size limit exceeded. ERROR\0", "size_limit"],
    ["a clamd error", "Can't allocate memory ERROR\0", "clamd_error"],
    ["an unexpected reply", "PONG\0", "bad_reply"],
  ])("%s → ScannerUnavailable", async (_label, reply, reason) => {
    const c = await fakeClamd((_r, socket) => socket.end(reply));
    await expect(scanner(c.port).scan(Buffer.from("x"))).rejects.toMatchObject({ name: "ScannerUnavailable", reason });
  });

  it("clamd closes without answering → ScannerUnavailable (closed)", async () => {
    const c = await fakeClamd((_r, socket) => socket.destroy());
    await expect(scanner(c.port).scan(Buffer.from("x"))).rejects.toBeInstanceOf(ScannerUnavailable);
  });

  it("clamd never answers → ScannerUnavailable (timeout) within the scan time limit", async () => {
    const c = await fakeClamd(() => {});
    const t0 = Date.now();
    await expect(scanner(c.port, { scanTimeoutMs: 300 }).scan(Buffer.from("x"))).rejects.toMatchObject({ reason: "timeout" });
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("nothing listening (clamd down) → ScannerUnavailable (connect)", async () => {
    const c = await fakeClamd(virusAware);
    await new Promise((resolve) => c.server.close(resolve));
    servers.length = 0;
    await expect(scanner(c.port).scan(Buffer.from("x"))).rejects.toMatchObject({ reason: "connect" });
  });
});

describe("parseClamdReply", () => {
  it.each([
    ["stream: OK", { status: "CLEAN", scanner: "clamav" }],
    ["stream: OK\n", { status: "CLEAN", scanner: "clamav" }],
    ["stream: Eicar-Signature FOUND", { status: "INFECTED", scanner: "clamav", signature: "Eicar-Signature" }],
  ])("%j", (line, expected) => expect(parseClamdReply(line, "clamav")).toEqual(expected));

  it("a signature name is capped (stored in the audit log)", () => {
    const r = parseClamdReply(`stream: ${"A".repeat(500)} FOUND`, "clamav");
    expect(r).toMatchObject({ status: "INFECTED" });
    expect((r as { signature: string }).signature).toHaveLength(200);
  });
});

describe("scanFile: the agreed outage rule (refuse, never store unscanned)", () => {
  it("scanner unavailable → ServiceUnavailableError with a 'try again' message; no audit entry", async () => {
    vi.resetModules();
    const recordAudit = vi.fn();
    vi.doMock("@/server/files/scan", () => ({ malwareScanner: () => ({ name: "clamav", scan: async () => Promise.reject(new ScannerUnavailable("connect")) }) }));
    vi.doMock("@/server/audit", () => ({ AuditAction: { FILE_REJECTED: "FILE_REJECTED" }, recordAudit }));
    vi.doMock("@/server/db", () => ({ db: {} }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { scanFile, SCANNER_UNAVAILABLE } = await import("@/server/services/files");
    const file = { fileName: "answer.pdf", extension: "pdf", mimeType: "application/pdf", sizeBytes: 3, sha256: "x", data: Buffer.from("pdf") };
    const err = await scanFile({ id: "u1" } as never, "answer", file as never).catch((e: unknown) => e);
    // vi.resetModules loads a fresh copy of the error classes, so match by name and code.
    expect(err).toMatchObject({ name: ServiceUnavailableError.name, code: "UNAVAILABLE" });
    expect((err as Error).message).toBe(SCANNER_UNAVAILABLE);
    expect(recordAudit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('"evt":"malware_scan.unavailable"'));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("answer.pdf");
    warn.mockRestore();
    vi.doUnmock("@/server/files/scan");
    vi.doUnmock("@/server/audit");
    vi.doUnmock("@/server/db");
    // Reloads the file service's whole module graph (vi.resetModules): slower than a plain unit test.
  }, 20_000);
});
