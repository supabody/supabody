/** Internal header carrying the client address to the auth library's rate limiter. */
export const CLIENT_IP_HEADER = "x-supabody-client-ip";

/**
 * Works out the client's address. Behind a trusted reverse proxy that is the last
 * entry the proxy appended to X-Forwarded-For; otherwise it is the socket address.
 * When the proxy names the client in a header of its own (CLIENT_IP_HEADER, e.g.
 * Cloudflare's CF-Connecting-IP behind a tunnel, where further proxies follow it),
 * that header wins. Anything the client itself sent in the internal header is discarded.
 */
export function resolveClientIp(input: {
  trustProxy: boolean;
  forwardedFor: string | undefined;
  socketAddress: string | undefined;
  /** Value of the configured client-IP header, if one is configured. */
  clientIpHeader?: string | undefined;
}): string | undefined {
  if (input.trustProxy) {
    const named = input.clientIpHeader?.trim();
    if (named) return named;
    const hops = (input.forwardedFor ?? "").split(",").map((hop) => hop.trim()).filter(Boolean);
    const last = hops.at(-1);
    if (last) return last;
  }
  return input.socketAddress;
}

/** Copy of the request with the internal client-IP header set (or removed). */
export function withClientIp(request: Request, ip: string | undefined): Request {
  const headers = new Headers(request.headers);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  else headers.delete(CLIENT_IP_HEADER);
  return new Request(request, { headers });
}
