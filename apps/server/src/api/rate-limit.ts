import { isIP } from "node:net";

/** Keys one limiter tracks at most, unless told otherwise. Each holds up to `limit` timestamps. */
export const DEFAULT_MAX_KEYS = 20_000;

/**
 * A sliding-window request counter kept in memory. Good for one process, which is what
 * Dynadash is (one container plus Postgres); with several web processes each keeps its own count.
 *
 * At most `maxKeys` keys are tracked. When a new key does not fit, the key whose latest
 * request is oldest is dropped. A key that stays keeps its exact count; a dropped key
 * starts again from nothing. To push a key out, a caller needs `maxKeys` other keys
 * inside the window, and each of those has a whole limit of its own anyway.
 */
export function createRateLimit(options: { limit: number; windowMs: number; now?: () => number; maxKeys?: number }) {
  const now = options.now ?? Date.now;
  const maxKeys = Math.max(1, options.maxKeys ?? DEFAULT_MAX_KEYS);
  // Kept in the order of each key's latest request (see take): the first key is the one unused for longest.
  const hits = new Map<string, number[]>();
  let lastSweep = now();

  const recent = (key: string, at: number) => {
    const kept = (hits.get(key) ?? []).filter((time) => time > at - options.windowMs);
    if (kept.length) hits.set(key, kept);
    else hits.delete(key);
    return kept;
  };

  return {
    /** Counts one request. Returns the seconds to wait when the key is over its limit, else null. */
    take(key: string): number | null {
      const at = now();
      if (at - lastSweep > options.windowMs) {
        // Keys that stopped calling are dropped, so the map does not grow for ever.
        for (const known of [...hits.keys()]) recent(known, at);
        lastSweep = at;
      }
      const kept = recent(key, at);
      const over = kept.length >= options.limit;
      // Taken out and put back: that moves the key to the end of the order.
      hits.delete(key);
      hits.set(key, over ? kept : [...kept, at]);
      for (const oldest of hits.keys()) {
        if (hits.size <= maxKeys) break;
        hits.delete(oldest);
      }
      return over ? Math.max(1, Math.ceil((kept[0]! + options.windowMs - at) / 1000)) : null;
    },
    /** Seconds to wait when the key is over its limit, without counting a request. */
    blocked(key: string): number | null {
      const at = now();
      const kept = recent(key, at);
      return kept.length >= options.limit ? Math.max(1, Math.ceil((kept[0]! + options.windowMs - at) / 1000)) : null;
    },
    /** How many keys are tracked right now. */
    size: () => hits.size,
  };
}

export type RateLimit = ReturnType<typeof createRateLimit>;

/** The eight 16-bit groups of an IPv6 address, or null when the text is not one. */
function ipv6Groups(text: string): number[] | null {
  let address = text;
  // A dotted IPv4 tail (::ffff:192.0.2.1) stands for the last two groups.
  const tail = /^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(address);
  if (tail) {
    const bytes = tail.slice(2).map(Number);
    if (bytes.some((byte) => byte > 255)) return null;
    address = `${tail[1]}${((bytes[0]! << 8) | bytes[1]!).toString(16)}:${((bytes[2]! << 8) | bytes[3]!).toString(16)}`;
  }
  const halves = address.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN)));
  const head = parse(halves[0]!);
  const rest = halves.length === 2 ? parse(halves[1]!) : [];
  if (halves.length === 2 && head.length + rest.length > 7) return null;
  const groups = halves.length === 2 ? [...head, ...new Array<number>(8 - head.length - rest.length).fill(0), ...rest] : head;
  return groups.length === 8 && !groups.some(Number.isNaN) ? groups : null;
}

/**
 * The rate-limit key for a client address. An IPv4 address is its own key. One IPv6
 * customer usually holds a whole /64 and can pick any address in it, so IPv6 is keyed by
 * its /64 prefix. An IPv4 address written as IPv6 (::ffff:192.0.2.1) is keyed as that IPv4
 * address, so one client has one key however the socket reports it.
 */
export function addressKey(address: string): string {
  const text = address.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  if (isIP(text) === 4) return text;
  const groups = text.includes(":") ? ipv6Groups(text) : null;
  // Not an address (the route's "unknown", for one): used as it is, but never longer than an address.
  if (!groups) return text.slice(0, 64);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}
