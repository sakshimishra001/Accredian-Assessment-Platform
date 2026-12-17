/*
 * Content-Security-Policy for the app's pages, built per request with a fresh nonce (see proxy.ts).
 *
 * Scripts: only those carrying the request's nonce — Next.js adds it to its own scripts during
 * dynamic rendering — and what they load ('strict-dynamic'). No inline or third-party scripts.
 * Styles: 'unsafe-inline' is still allowed — the UI uses inline style attributes (positioning,
 * progress widths) that nonces can't cover. Script injection stays blocked; this is the documented
 * remaining gap. Development additionally needs 'unsafe-eval' (React debugging) and websockets (HMR).
 * WebAssembly: 'wasm-unsafe-eval' (compiling WebAssembly only — not JavaScript eval) is allowed on
 * the learner's exam pages alone, for the in-browser face detector (proctoring); nowhere else.
 */

export interface CspOptions {
  nonce: string;
  dev: boolean;
  /** Add upgrade-insecure-requests (only when the app is served over HTTPS). */
  upgradeInsecure: boolean;
  /** Allow compiling WebAssembly ('wasm-unsafe-eval') — see allowsWasm(). */
  wasm?: boolean;
  /**
   * Origin(s) images may also come from (space-separated): the storage serving proctoring evidence
   * by short-lived signed URL — only on the proctor pages (see allowsEvidenceImages()).
   */
  imageOrigin?: string | null;
  /** An origin the page may also send requests to: GCS, for direct uploads (Task 3.2e) — upload pages only. */
  connectOrigin?: string | null;
}

/** The pages that show proctoring evidence images (signed URLs from the storage origin). */
export const allowsEvidenceImages = (pathname: string) => pathname.startsWith("/proctor/");

/** Where Google Cloud Storage serves V4 signed URLs from (no emulator). */
export const GCS_SIGNED_URL_ORIGIN = "https://storage.googleapis.com";

/**
 * The origins evidence images can be served from by signed URL: one per configured storage driver
 * that signs URLs — STORAGE_DRIVER and STORAGE_READ_DRIVERS, since older evidence is read from the
 * driver it was written with. Space-separated, or null when none signs URLs.
 */
export function evidenceImageOrigins(e: Record<string, string | undefined>): string | null {
  const drivers = new Set([e.STORAGE_DRIVER, ...(e.STORAGE_READ_DRIVERS ?? "").split(",").map((d) => d.trim())]);
  const origins = new Set<string>();
  if (drivers.has("supabase")) {
    const o = originOf(e.SUPABASE_URL);
    if (o) origins.add(o);
  }
  if (drivers.has("gcs")) {
    const o = e.GCS_API_ENDPOINT ? originOf(e.GCS_API_ENDPOINT) : GCS_SIGNED_URL_ORIGIN;
    if (o) origins.add(o);
  }
  return origins.size ? [...origins].join(" ") : null;
}

/** The origin of an http(s) URL, or null. */
export function originOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.origin : null;
  } catch {
    return null;
  }
}

/** The pages that upload answer files (the learner's exam) or course materials (the paper editor). */
export const allowsDirectUploads = (pathname: string) => pathname.startsWith("/learner/assessment/") || pathname.startsWith("/admin/import-questions/");

/**
 * Where the browser PUTs direct uploads (signed GCS URLs), when UPLOAD_MODE is "direct" with the
 * "gcs" write driver; otherwise null (connect-src stays 'self').
 */
export function directUploadOrigin(e: Record<string, string | undefined>): string | null {
  if (e.UPLOAD_MODE !== "direct" || e.STORAGE_DRIVER !== "gcs") return null;
  return e.GCS_API_ENDPOINT ? originOf(e.GCS_API_ENDPOINT) : GCS_SIGNED_URL_ORIGIN;
}

/** The pages that may compile WebAssembly: the learner's exam (/learner/assessment/…), for face detection. */
export const allowsWasm = (pathname: string) => pathname.startsWith("/learner/assessment/");

export function contentSecurityPolicy({ nonce, dev, upgradeInsecure, wasm = false, imageOrigin = null, connectOrigin = null }: CspOptions): string {
  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${wasm ? " 'wasm-unsafe-eval'" : ""}${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    `img-src 'self' data: blob:${imageOrigin ? ` ${imageOrigin}` : ""}`,
    "font-src 'self' data:",
    `connect-src 'self'${connectOrigin ? ` ${connectOrigin}` : ""}${dev ? " ws: wss:" : ""}`,
    // In-app PDF preview embeds the app's own file route.
    "frame-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    ...(upgradeInsecure ? ["upgrade-insecure-requests"] : []),
  ].join("; ");
}

/** A fresh, unpredictable nonce (128 bits, base64). */
export function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}
