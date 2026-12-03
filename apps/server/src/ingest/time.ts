/** Calendar date (YYYY-MM-DD) of an instant in a fixed UTC offset. */
export function localDateAtOffset(instant: Date, utcOffsetSeconds: number): string {
  return new Date(instant.getTime() + utcOffsetSeconds * 1000).toISOString().slice(0, 10);
}

/** Calendar date (YYYY-MM-DD) of an instant in an IANA time zone. */
export function localDateInZone(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(instant);
  const get = (type: string) => parts.find((part) => part.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** UTC offset in seconds of an IANA zone at an instant. */
export function zoneOffsetSeconds(instant: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(instant.getTime() / 1000) * 1000) / 1000);
}

/**
 * The local date a record belongs to: the source's own offset wins, then its zone,
 * then the user's profile zone. Never UTC by default.
 */
export function resolveLocalDate(
  instant: Date,
  source: { utcOffsetSeconds?: number | null; timeZone?: string | null },
  profileTimeZone: string,
): string {
  if (source.utcOffsetSeconds !== null && source.utcOffsetSeconds !== undefined) return localDateAtOffset(instant, source.utcOffsetSeconds);
  return localDateInZone(instant, source.timeZone ?? profileTimeZone);
}

export function addDays(localDate: string, days: number): string {
  const date = new Date(`${localDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/**
 * Reads a time given by a person or an assistant. With an offset or "Z" it is an exact
 * instant ("Z" keeps the given zone's offset for the local date); without one ("2026-12-02T07:30" or a bare date) it is wall-clock time in the
 * given zone. A bare date means noon, so the reading stays on that calendar day.
 * Returns null when the text is not a time.
 */
export function parseUserTime(text: string, timeZone: string): { instant: Date; utcOffsetSeconds: number } | null {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?(Z|[+-]\d{2}:?\d{2})?$/.exec(text.trim());
  if (!match) return null;
  const [, date, time, zone] = match;
  // "2026-02-30" must not roll over into March.
  const day = Date.parse(`${date}T00:00:00Z`);
  if (Number.isNaN(day) || new Date(day).toISOString().slice(0, 10) !== date) return null;
  const wall = `${date}T${time ?? "12:00"}${time && time.length === 5 ? ":00" : time ? "" : ":00"}`;
  if (zone) {
    const instant = new Date(`${wall}${zone === "Z" ? "Z" : zone.includes(":") ? zone : `${zone.slice(0, 3)}:${zone.slice(3)}`}`);
    if (Number.isNaN(instant.getTime())) return null;
    const sign = zone.startsWith("-") ? -1 : 1;
    // "Z" names the instant, not where the person is: the day it belongs to comes from their zone.
    const offset = zone === "Z" ? zoneOffsetSeconds(instant, timeZone) : sign * (Number(zone.slice(1, 3)) * 3600 + Number(zone.slice(-2)) * 60);
    return { instant, utcOffsetSeconds: offset };
  }
  const asUtc = Date.parse(`${wall}Z`);
  if (Number.isNaN(asUtc)) return null;
  // Two passes settle the offset across a daylight-saving change.
  let offset = zoneOffsetSeconds(new Date(asUtc), timeZone);
  offset = zoneOffsetSeconds(new Date(asUtc - offset * 1000), timeZone);
  return { instant: new Date(asUtc - offset * 1000), utcOffsetSeconds: offset };
}
