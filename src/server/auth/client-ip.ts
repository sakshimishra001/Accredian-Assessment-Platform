import { isIP } from "node:net";

/** The longest textual IP address (an IPv4-mapped IPv6 address written out in full). */
const MAX_IP_CHARS = 45;

/**
 * The client IP from a proxy header value (already reduced to one hop), or null when it isn't a
 * valid IPv4 or IPv6 address. Header values are client-controlled text: only a real address is
 * used for throttling and stored on sessions and audit entries (VARCHAR(191) on MySQL).
 * Forms with a port ("203.0.113.5:443") or brackets ("[2001:db8::1]") aren't addresses and are
 * rejected; the proxies this app runs behind send plain addresses.
 */
export function validIpAddress(raw: string | null | undefined): string | null {
  const value = raw?.trim();
  if (!value || value.length > MAX_IP_CHARS) return null;
  return isIP(value) ? value : null;
}
