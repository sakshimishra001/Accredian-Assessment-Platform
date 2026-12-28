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

/** The most proxies the app can be configured to sit behind (TRUST_PROXY_HOPS). */
export const MAX_TRUSTED_PROXY_HOPS = 10;

/**
 * The client IP from an X-Forwarded-For value, counting `hops` entries from the right.
 *
 * Each proxy appends the address it received the request from, so the right-most entries are
 * written by our own proxies and everything to their left is whatever the client sent. With one
 * trusted proxy (hops = 1, e.g. Cloud Run's front end or a local Caddy) the client IP is the last
 * entry; behind a load balancer in front of that it is the second from the right (hops = 2), and
 * so on. Taking the first entry instead would let a client choose its recorded address.
 *
 * Returns null when the header has fewer entries than trusted hops (it did not pass through all
 * of our proxies), or when the chosen entry isn't a valid IPv4/IPv6 address.
 */
export function clientIpFromForwardedFor(header: string | null | undefined, hops: number): string | null {
  if (!header || !Number.isInteger(hops) || hops < 1 || hops > MAX_TRUSTED_PROXY_HOPS) return null;
  const entries = header.split(",").map((e) => e.trim());
  if (entries.length < hops) return null;
  return validIpAddress(entries[entries.length - hops]);
}
