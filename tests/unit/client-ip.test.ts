import { describe, expect, it, vi } from "vitest";
import { validIpAddress } from "@/server/auth/client-ip";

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
const fake = vi.hoisted(() => ({ headers: {} as Record<string, string>, trustProxy: true }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(fake.headers), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/server/env", () => ({ env: () => ({ TRUST_PROXY: fake.trustProxy }) }));
vi.mock("@/server/db", () => ({ db: {} }));

const { getRequestMeta } = await import("@/server/auth/current-user");

describe("getRequestMeta", () => {
  it("regression: the first X-Forwarded-For hop, as before, when it is a valid address", async () => {
    fake.headers = { "x-forwarded-for": "198.51.100.20, 10.0.0.1", "user-agent": "vitest" };
    expect(await getRequestMeta()).toEqual({ ipAddress: "198.51.100.20", userAgent: "vitest" });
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
