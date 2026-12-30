import "server-only";
import { getVercelOidcTokenSync } from "@vercel/oidc";
import { GoogleAuth, IdentityPoolClient, type IdentityPoolClientOptions } from "google-auth-library";
import type { Env } from "../env";
import { GcpAuthError, type GcpAuthStage } from "./gcp-auth-error";

export { GcpAuthError, type GcpAuthStage } from "./gcp-auth-error";

/*
 * Google Cloud authentication for the GCS driver (Task 3.2d). Two explicit modes, never a fallback
 * from one to the other, and never a service-account key:
 *
 *   vercel-oidc — Vercel Functions. The request's Vercel OIDC token (x-vercel-oidc-token header, or
 *                 VERCEL_OIDC_TOKEN locally after `vercel env pull`) is exchanged at Google STS
 *                 through Workload Identity Federation, then used to impersonate
 *                 GCP_SERVICE_ACCOUNT_EMAIL (iamcredentials generateAccessToken). Signed URLs are
 *                 signed by IAM signBlob as that service account. The auth client is built directly
 *                 (not from a credentials file and not with ExternalAccountClient.fromJSON), so the
 *                 library never looks for ADC files or the GCE metadata server.
 *   adc         — Cloud Run workers: Application Default Credentials (the service's own service
 *                 account via the metadata server).
 *
 * Token caching and refresh are the library's: the impersonated token is cached until 5 minutes
 * before it expires (1 hour), and concurrent refreshes share one exchange. Every failure is turned
 * into GcpAuthError — stage and HTTP status only. The library's own errors are never passed on:
 * an STS error carries the request it made, including the subject token.
 */

export const GCP_SCOPES = ["https://www.googleapis.com/auth/cloud-platform"];
/** The Vercel OIDC token is a JWT. */
export const JWT_SUBJECT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt";
const STS_TOKEN_URL = "https://sts.googleapis.com/v1/token";
const IAM_CREDENTIALS_URL = "https://iamcredentials.googleapis.com";

export type GcpAuthMode = "vercel-oidc" | "adc";

export interface GcpAuthSettings {
  mode: GcpAuthMode;
  projectId: string;
  /** projects/<number>/locations/global/workloadIdentityPools/<pool>/providers/<provider> (vercel-oidc). */
  workloadIdentityProvider?: string;
  /** The service account to impersonate (vercel-oidc). */
  serviceAccountEmail?: string;
}

/** Tests only: local stand-ins for Google's STS and IAM Credentials endpoints. Never set from the environment. */
export interface GcpAuthEndpoints {
  stsTokenUrl?: string;
  iamCredentialsUrl?: string;
}

/** The WIF audience Google STS expects for a workload identity pool provider. */
export const wifAudience = (provider: string) => `//iam.googleapis.com/${provider}`;

/** The settings for createGcpAuth from the environment (validated there; checked again here). */
export function gcpAuthSettings(e: Pick<Env, "GCS_AUTH_MODE" | "GCS_PROJECT_ID" | "GCP_WORKLOAD_IDENTITY_PROVIDER" | "GCP_SERVICE_ACCOUNT_EMAIL">): GcpAuthSettings {
  if (!e.GCS_AUTH_MODE) throw new GcpAuthError("config", undefined, "GCS_AUTH_MODE is not set");
  if (!e.GCS_PROJECT_ID) throw new GcpAuthError("config", undefined, "GCS_PROJECT_ID is not set");
  return { mode: e.GCS_AUTH_MODE, projectId: e.GCS_PROJECT_ID, workloadIdentityProvider: e.GCP_WORKLOAD_IDENTITY_PROVIDER, serviceAccountEmail: e.GCP_SERVICE_ACCOUNT_EMAIL };
}

/** The `exp` claim of a JWT (seconds), or null if it isn't one. The token itself goes nowhere. */
function jwtExpiry(token: string): number | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { exp?: unknown };
    return typeof claims.exp === "number" ? claims.exp : null;
  } catch {
    return null;
  }
}

/**
 * The current Vercel OIDC token: the request's x-vercel-oidc-token header, else VERCEL_OIDC_TOKEN.
 * Uses @vercel/oidc's getVercelOidcTokenSync, which never refreshes: the async getVercelOidcToken
 * would, when no token is found, read the Vercel CLI's credentials, call the Vercel API and write
 * a token file — never wanted on a server. Outside a request on Vercel there is no token.
 */
export function vercelOidcSubjectToken(now: number = Date.now()): string {
  let token: string;
  try {
    token = getVercelOidcTokenSync();
  } catch {
    throw new GcpAuthError("oidc-token", undefined, "no Vercel OIDC token is available (it exists only while handling a request on Vercel, or as VERCEL_OIDC_TOKEN locally)");
  }
  const exp = jwtExpiry(token);
  if (exp === null) throw new GcpAuthError("oidc-token", undefined, "the Vercel OIDC token is not a JWT");
  if (exp * 1000 <= now) throw new GcpAuthError("oidc-token", undefined, "the Vercel OIDC token has expired");
  return token;
}

function statusOf(err: unknown): number | undefined {
  const s = (err as { response?: { status?: unknown }; status?: unknown } | null)?.response?.status ?? (err as { status?: unknown } | null)?.status;
  return typeof s === "number" ? s : undefined;
}

/** WIF client whose token failures become GcpAuthError, attributed to the endpoint that failed. */
class VercelWifClient extends IdentityPoolClient {
  constructor(
    options: IdentityPoolClientOptions,
    private readonly endpoints: { sts: string; impersonation: string },
  ) {
    super(options);
  }

  protected override async refreshAccessTokenAsync() {
    try {
      return await super.refreshAccessTokenAsync();
    } catch (err) {
      if (err instanceof GcpAuthError) throw err;
      const url = String((err as { config?: { url?: unknown } } | null)?.config?.url ?? "");
      const stage: GcpAuthStage = url.startsWith(this.endpoints.impersonation) ? "impersonate" : url.startsWith(this.endpoints.sts) ? "sts" : "token";
      throw new GcpAuthError(stage, statusOf(err));
    }
  }
}

/** GoogleAuth that signs through the configured IAM Credentials endpoint and never reports Google's errors. */
class AppGoogleAuth extends GoogleAuth {
  constructor(
    options: ConstructorParameters<typeof GoogleAuth>[0],
    private readonly signingEndpoint?: string,
  ) {
    super(options);
  }

  override async sign(data: string, endpoint?: string): Promise<string> {
    try {
      return await super.sign(data, endpoint ?? this.signingEndpoint);
    } catch (err) {
      if (err instanceof GcpAuthError) throw err;
      throw new GcpAuthError("sign", statusOf(err));
    }
  }
}

/**
 * The auth client for GCS. Create it once per process and share it (files and evidence use the
 * same service account), so tokens are exchanged once.
 */
export function createGcpAuth(settings: GcpAuthSettings, endpoints: GcpAuthEndpoints = {}): GoogleAuth {
  const iamOverride = endpoints.iamCredentialsUrl ? `${endpoints.iamCredentialsUrl.replace(/\/+$/, "")}/v1/projects/-/serviceAccounts/` : undefined;
  if (settings.mode === "adc") {
    // Cloud Run: the metadata server provides the service's own identity. Nothing else is configured.
    return new AppGoogleAuth({ scopes: GCP_SCOPES, projectId: settings.projectId }, iamOverride);
  }
  if (settings.mode !== "vercel-oidc") throw new GcpAuthError("config", undefined, "unknown GCS_AUTH_MODE");
  if (!settings.workloadIdentityProvider) throw new GcpAuthError("config", undefined, "GCP_WORKLOAD_IDENTITY_PROVIDER is not set");
  if (!settings.serviceAccountEmail) throw new GcpAuthError("config", undefined, "GCP_SERVICE_ACCOUNT_EMAIL is not set");

  const sts = endpoints.stsTokenUrl ?? STS_TOKEN_URL;
  const iam = (endpoints.iamCredentialsUrl ?? IAM_CREDENTIALS_URL).replace(/\/+$/, "");
  const serviceAccounts = `${iam}/v1/projects/-/serviceAccounts/`;
  const impersonation = `${serviceAccounts}${settings.serviceAccountEmail}:generateAccessToken`;
  const client = new VercelWifClient(
    {
      type: "external_account",
      audience: wifAudience(settings.workloadIdentityProvider),
      subject_token_type: JWT_SUBJECT_TOKEN_TYPE,
      token_url: sts,
      service_account_impersonation_url: impersonation,
      scopes: GCP_SCOPES,
      universe_domain: "googleapis.com",
      subject_token_supplier: { getSubjectToken: async () => vercelOidcSubjectToken() },
    },
    { sts, impersonation: serviceAccounts },
  );
  // The injected client is used as-is: GoogleAuth never searches for other credentials.
  return new AppGoogleAuth({ authClient: client, projectId: settings.projectId }, iamOverride);
}
