import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { SESSION_COOKIE_NAME } from "@/lib/auth/constants";
import { env } from "../env";
import { clientIpFromForwardedFor, validIpAddress } from "./client-ip";
import { validateSessionToken, type RequestMeta, type SessionUser } from "./session";

export async function readSessionToken(): Promise<string | undefined> {
  return (await cookies()).get(SESSION_COOKIE_NAME)?.value;
}

export async function setSessionCookie(token: string, expiresAt: Date) {
  (await cookies()).set(SESSION_COOKIE_NAME, token, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    expires: expiresAt,
  });
}

export async function clearSessionCookie() {
  (await cookies()).delete(SESSION_COOKIE_NAME);
}

/** The signed-in user for this request, or null. Deduplicated per request. */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  return validateSessionToken(await readSessionToken());
});

/**
 * Client IP and user agent for throttling and audit. Headers are read only when TRUST_PROXY is set,
 * i.e. a reverse proxy in front of the app adds X-Forwarded-For itself; otherwise a client could
 * forge them, so no IP is recorded (and only per-account throttling applies).
 *
 * The IP is the X-Forwarded-For entry TRUST_PROXY_HOPS positions from the right: the address our
 * own outermost proxy saw. Entries further left are client-supplied and ignored, so a forged
 * header can't change the recorded address. X-Real-IP is used only when X-Forwarded-For is absent
 * (a proxy that sets X-Real-IP instead).
 */
export async function getRequestMeta(): Promise<RequestMeta> {
  const h = await headers();
  const e = env();
  const forwardedFor = h.get("x-forwarded-for");
  let ipAddress: string | null = null;
  if (e.TRUST_PROXY) {
    ipAddress = forwardedFor !== null ? clientIpFromForwardedFor(forwardedFor, e.TRUST_PROXY_HOPS) : validIpAddress(h.get("x-real-ip"));
  }
  return {
    // Only a valid IPv4/IPv6 address is used or stored; anything else (a malformed header) is null.
    ipAddress,
    userAgent: h.get("user-agent"),
  };
}
