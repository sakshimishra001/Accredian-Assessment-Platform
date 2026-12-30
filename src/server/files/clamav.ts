import { Socket } from "node:net";
import type { MalwareScanner, ScanResult } from "./scan";

/*
 * ClamAV scanning through clamd's INSTREAM command over TCP (no third-party client library).
 *
 * Protocol: send "zINSTREAM\0", then the file as chunks — each a 4-byte big-endian length followed
 * by that many bytes — then a zero-length chunk. clamd answers one NUL-terminated line:
 *   "stream: OK"                          clean
 *   "stream: <signature> FOUND"           infected
 *   "INSTREAM size limit exceeded. ERROR" the file is larger than clamd's StreamMaxLength
 *   "... ERROR"                           any other clamd failure
 *
 * Any failure to get a definite OK or FOUND (connection refused, timeout, size limit, error reply,
 * malformed reply) throws ScannerUnavailable: the caller refuses the upload (agreed outage rule:
 * never store a file that wasn't scanned once scanning is switched on).
 */

/** clamd's default chunk handling is happy with any size; 64 KiB keeps memory and syscalls modest. */
const CHUNK_BYTES = 64 * 1024;
/** Longest reply clamd sends is a signature name line; anything longer is not clamd. */
const MAX_REPLY_BYTES = 4096;

export class ScannerUnavailable extends Error {
  constructor(readonly reason: "connect" | "timeout" | "size_limit" | "clamd_error" | "bad_reply" | "closed") {
    super(`Malware scanner unavailable (${reason})`);
    this.name = "ScannerUnavailable";
  }
}

export interface ClamdOptions {
  host: string;
  port: number;
  /** Time to open the TCP connection. */
  connectTimeoutMs: number;
  /** Time for the whole scan, from connection to reply. */
  scanTimeoutMs: number;
}

/** The scan result for one clamd reply line (without the trailing NUL), or a ScannerUnavailable. */
export function parseClamdReply(line: string, scanner: string): ScanResult | ScannerUnavailable {
  const reply = line.trim();
  if (reply === "stream: OK") return { status: "CLEAN", scanner };
  const found = /^stream: (.+) FOUND$/.exec(reply);
  if (found) return { status: "INFECTED", scanner, signature: found[1].slice(0, 200) };
  if (/size limit exceeded/i.test(reply)) return new ScannerUnavailable("size_limit");
  if (/ERROR$/.test(reply)) return new ScannerUnavailable("clamd_error");
  return new ScannerUnavailable("bad_reply");
}

/** One chunk frame: 4-byte big-endian length, then the bytes. */
function frame(chunk: Buffer): Buffer {
  const header = Buffer.alloc(4);
  header.writeUInt32BE(chunk.length, 0);
  return Buffer.concat([header, chunk]);
}

export class ClamdScanner implements MalwareScanner {
  readonly name = "clamav";

  constructor(private readonly options: ClamdOptions) {}

  scan(data: Buffer): Promise<ScanResult> {
    const { host, port, connectTimeoutMs, scanTimeoutMs } = this.options;
    return new Promise<ScanResult>((resolve, reject) => {
      const socket = new Socket();
      let settled = false;
      let connected = false;
      const replyChunks: Buffer[] = [];
      let replyBytes = 0;

      const finish = (outcome: ScanResult | ScannerUnavailable) => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimer);
        clearTimeout(scanTimer);
        socket.destroy();
        if (outcome instanceof ScannerUnavailable) reject(outcome);
        else resolve(outcome);
      };

      const connectTimer = setTimeout(() => finish(new ScannerUnavailable(connected ? "timeout" : "connect")), connectTimeoutMs);
      const scanTimer = setTimeout(() => finish(new ScannerUnavailable("timeout")), scanTimeoutMs);

      socket.on("error", () => finish(new ScannerUnavailable(connected ? "closed" : "connect")));
      socket.on("data", (chunk: Buffer) => {
        replyChunks.push(chunk);
        replyBytes += chunk.length;
        const reply = Buffer.concat(replyChunks);
        const end = reply.indexOf(0);
        if (end >= 0) finish(parseClamdReply(reply.subarray(0, end).toString("utf8"), this.name));
        else if (replyBytes > MAX_REPLY_BYTES) finish(new ScannerUnavailable("bad_reply"));
      });
      socket.on("end", () => {
        // clamd closed without a NUL terminator: accept a complete line, otherwise it's unavailable.
        const reply = Buffer.concat(replyChunks).toString("utf8");
        finish(reply ? parseClamdReply(reply, this.name) : new ScannerUnavailable("closed"));
      });
      socket.on("close", () => finish(new ScannerUnavailable("closed")));

      socket.connect(port, host, () => {
        connected = true;
        clearTimeout(connectTimer);
        socket.write("zINSTREAM\0");
        for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) socket.write(frame(data.subarray(offset, offset + CHUNK_BYTES)));
        socket.write(frame(Buffer.alloc(0)));
      });
    });
  }
}
