import { describe, expect, it } from "vitest";
import { localDateAtOffset, parseUserTime } from "../src/ingest/time.js";

describe("times given by an assistant", () => {
  it('keeps a "Z" instant on the user\'s own calendar day', () => {
    // 22:10 UTC on 2 December is ten past midnight on the 3rd in Helsinki. Entries logged
    // "now" arrive in this form, so they must not land on the UTC day.
    const parsed = parseUserTime("2026-12-02T22:10:00.000Z", "Europe/Helsinki")!;
    expect(parsed.instant.toISOString()).toBe("2026-12-02T22:10:00.000Z");
    expect(parsed.utcOffsetSeconds).toBe(7200);
    expect(localDateAtOffset(parsed.instant, parsed.utcOffsetSeconds)).toBe("2026-12-03");
    const west = parseUserTime("2026-12-03T02:00:00Z", "America/New_York")!;
    expect(localDateAtOffset(west.instant, west.utcOffsetSeconds)).toBe("2026-12-02");
  });

  it("keeps an explicit offset as given and reads bare times in the user's zone", () => {
    expect(parseUserTime("2026-12-02T07:30+05:30", "Europe/Helsinki")).toEqual({ instant: new Date("2026-12-02T02:00:00Z"), utcOffsetSeconds: 19800 });
    expect(parseUserTime("2026-12-02T07:30", "Europe/Helsinki")).toEqual({ instant: new Date("2026-12-02T05:30:00Z"), utcOffsetSeconds: 7200 });
    expect(parseUserTime("2026-02-30", "Europe/Helsinki")).toBeNull();
  });
});
