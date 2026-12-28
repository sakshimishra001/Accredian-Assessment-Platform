import "server-only";
import { env } from "../env";
import { ClamdScanner } from "./clamav";

/*
 * Malware scanning of uploads, behind one interface, selected with MALWARE_SCANNER:
 *
 *   clamav — ClamAV through clamd (CLAMD_HOST / CLAMD_PORT; clamav.ts). Infected files are refused
 *            and audited. If clamd can't give a definite answer (down, timeout, error) the upload is
 *            refused with "try again shortly": with scanning on, nothing unscanned is stored.
 *   none   — no scan; files are stored as NOT_SCANNED (never as clean). Uploads are then only
 *            checked for type, size, content signature and (Office) macros.
 *   test   — deterministic, for tests: the EICAR test string is "infected", anything else is clean.
 */

export type ScanResult = { status: "CLEAN"; scanner: string } | { status: "INFECTED"; scanner: string; signature: string } | { status: "NOT_SCANNED" };

export interface MalwareScanner {
  readonly name: string;
  scan(data: Buffer): Promise<ScanResult>;
}

export class NoMalwareScanner implements MalwareScanner {
  readonly name = "none";
  async scan(): Promise<ScanResult> {
    return { status: "NOT_SCANNED" };
  }
}

/** The industry-standard antivirus test string (harmless). */
const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";

export class TestMalwareScanner implements MalwareScanner {
  readonly name = "test";
  async scan(data: Buffer): Promise<ScanResult> {
    return data.includes(EICAR) ? { status: "INFECTED", scanner: this.name, signature: "EICAR-Test-File" } : { status: "CLEAN", scanner: this.name };
  }
}

let scanner: MalwareScanner | undefined;

function createScanner(): MalwareScanner {
  const e = env();
  if (e.MALWARE_SCANNER === "test") return new TestMalwareScanner();
  if (e.MALWARE_SCANNER === "clamav") {
    // env.ts guarantees CLAMD_HOST is set when MALWARE_SCANNER is "clamav".
    return new ClamdScanner({ host: e.CLAMD_HOST!, port: e.CLAMD_PORT, connectTimeoutMs: e.CLAMD_CONNECT_TIMEOUT_MS, scanTimeoutMs: e.CLAMD_SCAN_TIMEOUT_MS });
  }
  return new NoMalwareScanner();
}

/** The configured scanner (MALWARE_SCANNER), created once per process. */
export function malwareScanner(): MalwareScanner {
  scanner ??= createScanner();
  return scanner;
}
