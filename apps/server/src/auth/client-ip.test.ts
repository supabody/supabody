import { describe, expect, it } from "vitest";
import { CLIENT_IP_HEADER, resolveClientIp, withClientIp } from "./client-ip.js";

describe("resolveClientIp", () => {
  it("uses the socket address when no proxy is trusted, ignoring forwarded headers", () => {
    expect(resolveClientIp({ trustProxy: false, forwardedFor: "1.2.3.4", socketAddress: "10.0.0.5" })).toBe("10.0.0.5");
  });

  it("uses the hop appended by the trusted proxy, not a client-supplied one", () => {
    expect(resolveClientIp({ trustProxy: true, forwardedFor: "6.6.6.6, 203.0.113.9", socketAddress: "10.0.0.5" })).toBe("203.0.113.9");
  });

  it("prefers the configured client-IP header behind a trusted proxy", () => {
    expect(resolveClientIp({ trustProxy: true, forwardedFor: "203.0.113.9, 172.18.0.4", clientIpHeader: "2001:db8::1", socketAddress: "172.18.0.5" })).toBe("2001:db8::1");
  });

  it("ignores the configured client-IP header when no proxy is trusted", () => {
    expect(resolveClientIp({ trustProxy: false, forwardedFor: undefined, clientIpHeader: "6.6.6.6", socketAddress: "10.0.0.5" })).toBe("10.0.0.5");
  });

  it("falls back to X-Forwarded-For when the configured header is missing", () => {
    expect(resolveClientIp({ trustProxy: true, forwardedFor: "203.0.113.9", clientIpHeader: undefined, socketAddress: "10.0.0.5" })).toBe("203.0.113.9");
  });

  it("falls back to the socket address when the proxy sent nothing", () => {
    expect(resolveClientIp({ trustProxy: true, forwardedFor: undefined, socketAddress: "10.0.0.5" })).toBe("10.0.0.5");
  });
});

describe("withClientIp", () => {
  it("overwrites a spoofed header and removes it when the address is unknown", () => {
    const spoofed = new Request("http://x/", { headers: { [CLIENT_IP_HEADER]: "6.6.6.6" } });
    expect(withClientIp(spoofed, "10.0.0.5").headers.get(CLIENT_IP_HEADER)).toBe("10.0.0.5");
    expect(withClientIp(spoofed, undefined).headers.has(CLIENT_IP_HEADER)).toBe(false);
  });
});
