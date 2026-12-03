import { describe, expect, it } from "vitest";
import { addressKey, createRateLimit } from "./rate-limit.js";

describe("addressKey", () => {
  it("keeps an IPv4 address as it is", () => {
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
    expect(addressKey(" 203.0.113.9 ")).toBe("203.0.113.9");
  });

  it("keys IPv6 by its /64 prefix, however the address is written", () => {
    expect(addressKey("2001:db8:1:2:3:4:5:6")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:0DB8:0001:0002:ffff:ffff:ffff:ffff")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8:1:2::1")).toBe("2001:db8:1:2::/64");
    expect(addressKey("[2001:db8:1:2::1]")).toBe("2001:db8:1:2::/64");
    expect(addressKey("2001:db8:1:3::1")).toBe("2001:db8:1:3::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
  });

  it("keys an IPv4 address written as IPv6 as the IPv4 address", () => {
    expect(addressKey("::ffff:203.0.113.9")).toBe("203.0.113.9");
    expect(addressKey("::FFFF:cb00:7109")).toBe("203.0.113.9");
    expect(addressKey("0:0:0:0:0:ffff:203.0.113.9")).toBe("203.0.113.9");
  });

  it("uses anything else as it is, cut to a fixed length", () => {
    expect(addressKey("unknown")).toBe("unknown");
    expect(addressKey("1:2:3")).toBe("1:2:3");
    expect(addressKey("1::2::3")).toBe("1::2::3");
    expect(addressKey("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
    expect(addressKey("::ffff:999.1.1.1")).toBe("::ffff:999.1.1.1");
    expect(addressKey("x".repeat(500))).toHaveLength(64);
  });
});

describe("createRateLimit", () => {
  it("allows the limit per window and says how long to wait", () => {
    let at = 0;
    const limit = createRateLimit({ limit: 2, windowMs: 10_000, now: () => at });
    expect(limit.take("a")).toBeNull();
    at = 4000;
    expect(limit.take("a")).toBeNull();
    expect(limit.take("a")).toBe(6);
    expect(limit.blocked("a")).toBe(6);
    expect(limit.take("b")).toBeNull();
    at = 10_001;
    expect(limit.take("a")).toBeNull();
  });

  it("never tracks more keys than allowed, and drops the key unused for longest", () => {
    let at = 0;
    const limit = createRateLimit({ limit: 2, windowMs: 60_000, now: () => at, maxKeys: 3 });
    for (const key of ["a", "a", "b", "b", "c"]) limit.take(key);
    expect(limit.blocked("a")).not.toBeNull();
    at = 1000;
    // "a" is used again, so "b" is now the one unused for longest.
    expect(limit.take("a")).not.toBeNull();
    for (let flood = 0; flood < 1000; flood++) {
      limit.take(`flood-${flood}`);
      // A key that keeps calling stays, with its count: still blocked through the whole flood.
      if (flood % 2 === 0) expect(limit.take("a")).not.toBeNull();
      expect(limit.size()).toBeLessThanOrEqual(3);
    }
    expect(limit.blocked("a")).not.toBeNull();
    // "b" was dropped and starts again.
    expect(limit.blocked("b")).toBeNull();
    expect(limit.size()).toBeLessThanOrEqual(3);
  });

  it("forgets keys that stopped calling", () => {
    let at = 0;
    const limit = createRateLimit({ limit: 5, windowMs: 1000, now: () => at });
    for (let key = 0; key < 50; key++) limit.take(`k${key}`);
    expect(limit.size()).toBe(50);
    at = 2001;
    limit.take("later");
    expect(limit.size()).toBe(1);
  });
});
