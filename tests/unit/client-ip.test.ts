import { describe, expect, it, vi } from "vitest";
import { clientIpFromForwardedFor, validIpAddress } from "@/server/auth/client-ip";

describe("validIpAddress", () => {
  it.each(["203.0.113.10", "10.0.0.9", "2001:db8::1", "::1", "::ffff:198.51.100.7", "0000:0000:0000:0000:0000:ffff:255.255.255.255"])("keeps a valid address: %s", (ip) => {
    expect(validIpAddress(ip)).toBe(ip);
  });

  it("trims surrounding whitespace", () => {
    expect(validIpAddress("  198.51.100.20 ")).toBe("198.51.100.20");
  });

  it.each([
    ["missing", null],
    ["undefined", undefined],
    ["empty", ""],
    ["blank", "   "],
    ["garbage", "not-an-ip"],
    ["a host name", "proxy.internal"],
    ["an address with a port", "203.0.113.5:443"],
    ["a bracketed IPv6 address", "[2001:db8::1]"],
    ["an out-of-range IPv4 address", "256.1.1.1"],
    ["a whole forwarded list", "203.0.113.5, 10.0.0.1"],
    ["an over-long value", "1".repeat(300)],
    ["an IPv6 address with a long zone id", "fe80::1%" + "x".repeat(60)],
  ])("rejects %s → null", (_label, raw) => {
    expect(validIpAddress(raw)).toBeNull();
  });
});

// getRequestMeta: the stored/throttled IP is validated (headers and env mocked).
const fake = vi.hoisted(() => ({ headers: {} as Record<string, string>, trustProxy: true, hops: 1 }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(fake.headers), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/server/env", () => ({ env: () => ({ TRUST_PROXY: fake.trustProxy, TRUST_PROXY_HOPS: fake.hops }) }));
vi.mock("@/server/db", () => ({ db: {} }));

const { getRequestMeta } = await import("@/server/auth/current-user");

describe("getRequestMeta", () => {
  it("a single X-Forwarded-For entry (set by the one trusted proxy) is the client IP", async () => {
    fake.headers = { "x-forwarded-for": "198.51.100.20", "user-agent": "vitest" };
    expect(await getRequestMeta()).toEqual({ ipAddress: "198.51.100.20", userAgent: "vitest" });
  });

  it("security: a forged X-Forwarded-For prefix is ignored; the proxy-added (right-most) entry wins", async () => {
    // The client sent "X-Forwarded-For: 1.2.3.4"; the trusted proxy appended the real address.
    fake.headers = { "x-forwarded-for": "1.2.3.4, 198.51.100.20" };
    expect((await getRequestMeta()).ipAddress).toBe("198.51.100.20");
  });

  it("security: rotating forged prefixes always yields the same recorded address (throttling can't be spread)", async () => {
    const seen = new Set<string | null | undefined>();
    for (const forged of ["1.1.1.1", "2.2.2.2, 3.3.3.3", "not-an-ip", "2001:db8::99"]) {
      fake.headers = { "x-forwarded-for": `${forged}, 203.0.113.7` };
      seen.add((await getRequestMeta()).ipAddress);
    }
    expect([...seen]).toEqual(["203.0.113.7"]);
  });

  it("TRUST_PROXY_HOPS=2: the second entry from the right (load balancer in front of the proxy)", async () => {
    fake.hops = 2;
    fake.headers = { "x-forwarded-for": "1.2.3.4, 198.51.100.20, 10.0.0.1" };
    expect((await getRequestMeta()).ipAddress).toBe("198.51.100.20");
    fake.hops = 1;
  });

  it("X-Real-IP is ignored when X-Forwarded-For is present (it could be client-supplied)", async () => {
    fake.headers = { "x-forwarded-for": "198.51.100.20", "x-real-ip": "1.2.3.4" };
    expect((await getRequestMeta()).ipAddress).toBe("198.51.100.20");
  });

  it("regression: falls back to X-Real-IP when X-Forwarded-For is absent", async () => {
    fake.headers = { "x-real-ip": "2001:db8::7" };
    expect((await getRequestMeta()).ipAddress).toBe("2001:db8::7");
  });

  it("a malformed forwarded value is stored as null, not as text", async () => {
    fake.headers = { "x-forwarded-for": "<script>".repeat(40) };
    expect((await getRequestMeta()).ipAddress).toBeNull();
  });

  it("regression: without TRUST_PROXY no IP is taken from headers at all", async () => {
    fake.trustProxy = false;
    fake.headers = { "x-forwarded-for": "198.51.100.20" };
    expect((await getRequestMeta()).ipAddress).toBeNull();
    fake.trustProxy = true;
  });
});

describe("clientIpFromForwardedFor", () => {
  it.each([
    ["one entry, 1 hop", "198.51.100.20", 1, "198.51.100.20"],
    ["forged prefix, 1 hop", "1.2.3.4, 198.51.100.20", 1, "198.51.100.20"],
    ["several forged entries, 1 hop", "1.2.3.4,5.6.7.8 ,  198.51.100.20", 1, "198.51.100.20"],
    ["2 hops", "1.2.3.4, 198.51.100.20, 10.0.0.1", 2, "198.51.100.20"],
    ["IPv6 right-most", "1.2.3.4, 2001:db8::1", 1, "2001:db8::1"],
  ])("%s", (_label, header, hops, expected) => {
    expect(clientIpFromForwardedFor(header, hops)).toBe(expected);
  });

  it.each([
    ["missing header", null, 1],
    ["empty header", "", 1],
    ["fewer entries than trusted hops", "198.51.100.20", 2],
    ["right-most entry malformed", "198.51.100.20, garbage", 1],
    ["right-most entry empty (trailing comma)", "198.51.100.20,", 1],
    ["right-most entry with a port", "1.2.3.4, 203.0.113.5:443", 1],
    ["hops 0", "198.51.100.20", 0],
    ["hops above the maximum", "198.51.100.20", 11],
    ["fractional hops", "198.51.100.20", 1.5],
  ])("%s → null", (_label, header, hops) => {
    expect(clientIpFromForwardedFor(header, hops)).toBeNull();
  });
});
