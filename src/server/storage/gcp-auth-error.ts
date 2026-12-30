/*
 * The GCP authentication error (Task 3.2d), in a module with no dependencies so that the storage
 * driver can recognise it without loading the auth libraries.
 */

export type GcpAuthStage = "config" | "oidc-token" | "sts" | "impersonate" | "token" | "sign";

/** An authentication failure: the stage and HTTP status, plus at most a fixed explanation. Never a token, URL or Google message. */
export class GcpAuthError extends Error {
  readonly code = "GCP_AUTH";
  constructor(
    readonly stage: GcpAuthStage,
    readonly status?: number,
    detail?: string,
  ) {
    super(`Google Cloud authentication failed (${stage}${status ? `, HTTP ${status}` : ""})${detail ? `: ${detail}` : ""}.`);
  }
}

const STAGES: readonly GcpAuthStage[] = ["config", "oidc-token", "sts", "impersonate", "token", "sign"];
const MESSAGE = /^Google Cloud authentication failed \(([a-z-]+)(?:, HTTP (\d{3}))?\)(?:: (.{1,200}))?\.$/;

/**
 * The GcpAuthError behind an SDK error, if any. @google-cloud/storage re-wraps signing failures as
 * `new SigningError(err.message)`, keeping only our (already redacted) message; this rebuilds the
 * error from that message, accepting only a known stage and a numeric status.
 */
export function gcpAuthErrorFrom(err: unknown): GcpAuthError | null {
  if (err instanceof GcpAuthError) return err;
  const m = MESSAGE.exec(err instanceof Error ? err.message : "");
  if (!m || !STAGES.includes(m[1] as GcpAuthStage)) return null;
  return new GcpAuthError(m[1] as GcpAuthStage, m[2] ? Number(m[2]) : undefined, m[3]);
}
