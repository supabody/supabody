import { HEADLINE_KEYS, type NutrientValues } from "@supabody/shared";
import { describe, expect, it } from "vitest";
import type { NutritionDay } from "../../read/nutrition.js";
import { firstIssue, healthBodySchema, healthSyncMessage, planHealthDays } from "./map.js";
import { type SentDay, ackBodySchema, ackRange, ackValues, applyAck, closeInstant, dayValues, enabledFields, lastClosedDate, offerWindow, parseEntryId, planOffers } from "./nutrition.js";
import { tokenExpiry } from "./store.js";

const everything = () => true;
const parse = (body: unknown) => healthBodySchema.safeParse(body);
const plan = (body: unknown, context: Partial<Parameters<typeof planHealthDays>[1]> = {}) =>
  planHealthDays(healthBodySchema.parse(body), { now: new Date("2026-12-02T10:00:00Z"), profileTimeZone: "Europe/Helsinki", allows: everything, ...context });

describe("Apple Health: what the Shortcut sends", () => {
  it("reads the body the Shortcut builds, with figures as numbers or quoted text", () => {
    const body = parse({ tz: "Europe/Helsinki", days: [{ date: "2026-12-02", active_kcal: 412, steps: "8421", weight_kg: "70,4", body_fat_pct: "18.5", resting_hr: 52 }] });
    expect(body.success).toBe(true);
    // A variable that held nothing arrives as empty text and counts as left out.
    expect(plan({ days: [{ date: "2026-12-02", steps: 900, weight_kg: "", body_fat_pct: " ", resting_hr: null }] }).values).toEqual([{ metric: "steps", localDate: "2026-12-02", sum: 900 }]);
    expect(body.data!.days[0]).toEqual({ date: "2026-12-02", active_kcal: 412, steps: 8421, weight_kg: 70.4, body_fat_pct: 18.5, resting_hr: 52 });
  });

  it("refuses malformed bodies with a sentence a Shortcut can show", () => {
    const message = (body: unknown) => firstIssue(parse(body).error!);
    expect(message({ days: [] })).toBe("days must hold at least one day.");
    expect(message({ days: Array.from({ length: 9 }, () => ({ date: "2026-12-02" })) })).toBe("days must hold at most 8 days.");
    expect(message({ days: [{ date: "2026-02-30", active_kcal: 1 }] })).toBe("days[0].date must be a date like 2026-12-02.");
    expect(message({ days: [{ date: "2026-12-02", active_kcal: "1,234" }] })).toMatch(/days\[0\]\.active_kcal must be a plain number, 0 or more, .* without a thousands separator\./);
    expect(message({ days: [{ date: "2026-12-02", active_kcal: -5 }] })).toMatch(/days\[0\]\.active_kcal/);
    expect(message({ days: [{ date: "2026-12-02", heart: 1 }] })).toBe("days[0] has a field Supabody does not know: heart.");
    expect(message({ days: [{ date: "2026-12-02" }], token: "x" })).toBe("The body has a field Supabody does not know: token.");
    expect(message([1, 2])).toBe("The body must be { tz, days: [{ date, … }] }.");
    expect(message({ tz: "Europe/Helsinki" })).toMatch(/^days /);
  });

  it("maps totals to sums and readings to the day's reading, rounded", () => {
    const result = plan({ days: [{ date: "2026-12-01", active_kcal: 611.6, resting_kcal: 1650, steps: 9000.2, weight_kg: 70.456, body_fat_pct: 18.44, resting_hr: 51.6 }] });
    expect(result.values).toEqual([
      { metric: "active_energy", localDate: "2026-12-01", sum: 612 },
      { metric: "basal_energy", localDate: "2026-12-01", sum: 1650 },
      { metric: "steps", localDate: "2026-12-01", sum: 9000 },
      { metric: "weight", localDate: "2026-12-01", avg: 70.46, min: 70.46, max: 70.46, last: 70.46 },
      { metric: "body_fat_percentage", localDate: "2026-12-01", avg: 18.4, min: 18.4, max: 18.4, last: 18.4 },
      { metric: "resting_heart_rate", localDate: "2026-12-01", avg: 52, min: 52, max: 52, last: 52 },
    ]);
    expect(result.skipped).toEqual([]);
    expect(result.through).toBe("2026-12-01");
  });

  it("takes today and the six days before; zero writes nothing; a date sent twice keeps its last value", () => {
    const result = plan({
      days: [
        { date: "2026-12-03", active_kcal: 100 },
        { date: "2026-12-02", active_kcal: 300 },
        { date: "2026-12-02", active_kcal: 350, steps: 0 },
        { date: "2026-11-26", active_kcal: 500 },
        { date: "2026-11-25", active_kcal: 500 },
        { date: "2026-11-30", active_kcal: 0 },
      ],
    });
    expect(result.values).toEqual([
      { metric: "active_energy", localDate: "2026-11-26", sum: 500 },
      { metric: "active_energy", localDate: "2026-12-02", sum: 350 },
    ]);
    expect(result.skipped).toEqual([{ date: "2026-11-25", reason: "outside_window" }, { date: "2026-12-03", reason: "outside_window" }]);
    // A zero inside the window still counts as "seen through that day".
    expect(result.through).toBe("2026-12-02");
    expect(result.kept.days).toEqual([{ date: "2026-11-26", active_kcal: 500 }, { date: "2026-12-02", active_kcal: 350 }]);
    expect(healthSyncMessage(result)).toBe("Supabody stored 2 values for 2 days. Only today and the 6 days before are taken.");
  });

  it("accepts the phone's today when it is ahead of or behind the profile's zone", () => {
    const now = new Date("2026-12-02T11:30:00Z");
    // 00:30 on 3 December in Auckland while the profile (UTC) is still on the 2nd.
    expect(plan({ tz: "Pacific/Auckland", days: [{ date: "2026-12-03", steps: 40 }] }, { now, profileTimeZone: "UTC" }).values).toHaveLength(1);
    expect(plan({ days: [{ date: "2026-12-03", steps: 40 }] }, { now, profileTimeZone: "UTC" }).values).toHaveLength(0);
    // An unknown zone is ignored, not refused.
    expect(plan({ tz: "Mars/Olympus", days: [{ date: "2026-12-02", steps: 40 }] }, { now, profileTimeZone: "UTC" }).values).toHaveLength(1);
    // The oldest accepted day follows the zone that is behind.
    expect(plan({ tz: "Pacific/Auckland", days: [{ date: "2026-11-26", steps: 40 }] }, { now, profileTimeZone: "UTC" }).values).toHaveLength(1);
  });

  it("skips implausible values and those the user does not allow, and keeps the rest", () => {
    const result = plan(
      { days: [{ date: "2026-12-02", active_kcal: 25_000, steps: 7000, weight_kg: 70, body_fat_pct: 0.18 }] },
      { allows: (category) => category === "health_metrics" },
    );
    expect(result.values).toEqual([{ metric: "steps", localDate: "2026-12-02", sum: 7000 }]);
    expect(result.skipped).toEqual([
      { date: "2026-12-02", field: "active_kcal", reason: "implausible" },
      { date: "2026-12-02", field: "weight_kg", reason: "not_allowed" },
      { date: "2026-12-02", field: "body_fat_pct", reason: "implausible" },
    ]);
    // What is kept as received holds nothing the user did not allow.
    expect(result.kept.days).toEqual([{ date: "2026-12-02", steps: 7000 }]);
    expect(healthSyncMessage(result)).toBe("Supabody stored 1 value for 1 day. Storing body measurements is switched off in Supabody under Settings → Privacy and data. Some values looked wrong and were left out.");
  });

  it("says so when nothing was stored", () => {
    expect(healthSyncMessage(plan({ days: [{ date: "2026-12-02", active_kcal: 0 }] }))).toBe("Supabody stored nothing new.");
  });
});

describe("Apple Health: sync token lifetime", () => {
  it("ends 90 days after the last use and a year after creation at the latest", () => {
    const created = new Date("2026-01-01T00:00:00Z");
    expect(tokenExpiry(created, created).toISOString()).toBe("2026-04-01T00:00:00.000Z");
    expect(tokenExpiry(created, new Date("2026-06-01T00:00:00Z")).toISOString()).toBe("2026-08-30T00:00:00.000Z");
    expect(tokenExpiry(created, new Date("2026-12-20T00:00:00Z")).toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });
});

const nutrients = (values: Partial<NutrientValues>): NutrientValues => ({ ...(Object.fromEntries(HEADLINE_KEYS.map((key) => [key, null])) as NutrientValues), ...values });
const dayOf = (date: string, values: Partial<NutrientValues>, extra: Partial<NutritionDay> = {}): NutritionDay => ({ date, meals: 1, totals: nutrients(values), incomplete: [], waterMl: null, goals: null, ...extra });
const sentDay = (date: string, fields: Partial<SentDay> = {}): SentDay => ({ date, sent: null, topUps: 0, offers: 0, notified: {}, firstSentAt: null, lastSentAt: null, ...fields });
const BASE = enabledFields(false);
const offers = (days: NutritionDay[], ledger: SentDay[] = [], options: { dates?: string[]; manual?: boolean; fields?: ReturnType<typeof enabledFields> } = {}) =>
  planOffers({ dates: options.dates ?? ["2026-11-29", "2026-11-30", "2026-12-01"], totals: new Map(days.map((day) => [day.date, day])), ledger, fields: options.fields ?? BASE, manual: options.manual ?? false });

describe("Apple Health: which days are over", () => {
  it("closes a day at 05:00 the next morning, also across a clock change", () => {
    expect(closeInstant("2026-12-01", "Europe/Helsinki").toISOString()).toBe("2026-12-02T03:00:00.000Z");
    // Clocks go forward in Helsinki on 29 March 2026: 05:00 is then UTC+3.
    expect(closeInstant("2026-03-28", "Europe/Helsinki").toISOString()).toBe("2026-03-29T02:00:00.000Z");
    expect(closeInstant("2026-10-24", "Europe/Helsinki").toISOString()).toBe("2026-10-25T03:00:00.000Z");
    expect(closeInstant("2026-07-01", "America/Los_Angeles").toISOString()).toBe("2026-07-02T12:00:00.000Z");
  });

  it("offers yesterday from 05:00 on, the day before until then", () => {
    expect(lastClosedDate(new Date("2026-12-02T02:59:00Z"), "Europe/Helsinki")).toBe("2026-11-30");
    expect(lastClosedDate(new Date("2026-12-02T03:00:00Z"), "Europe/Helsinki")).toBe("2026-12-01");
  });

  it("looks at seven closed days, never before the first day asked for", () => {
    const now = new Date("2026-12-02T10:00:00Z");
    const window = offerWindow(now, "UTC", "2026-01-01");
    expect(window.dates).toEqual(["2026-11-25", "2026-11-26", "2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01"]);
    expect(window.nextDayReadyAt.toISOString()).toBe("2026-12-03T05:00:00.000Z");
    expect(offerWindow(now, "UTC", "2026-11-30").dates).toEqual(["2026-11-30", "2026-12-01"]);
    // Switched on today without past days: nothing until today is over.
    expect(offerWindow(now, "UTC", "2026-12-02").dates).toEqual([]);
    // A confirmation may still name the day that just left the window.
    expect(ackRange(now, "UTC", "2026-01-01")).toEqual({ from: "2026-11-24", to: "2026-12-01" });
    expect(ackRange(now, "UTC", "2026-11-30")).toEqual({ from: "2026-11-30", to: "2026-12-01" });
    expect(ackRange(now, "UTC", "2026-12-02")).toBeNull();
  });
});

describe("Apple Health: nutrition totals offered", () => {
  it("leaves out what was not recorded, keeps a recorded zero, and sends water only when asked", () => {
    const day = dayOf("2026-12-01", { energyKcal: 2140.4, proteinG: 132.44, fibreG: 0, sugarG: 80, alcoholG: 12 }, { waterMl: 1500 });
    expect(dayValues(day, BASE)).toEqual({ energy_kcal: 2140, protein_g: 132.4, fiber_g: 0 });
    expect(dayValues(day, enabledFields(true))).toEqual({ energy_kcal: 2140, protein_g: 132.4, fiber_g: 0, water_ml: 1500 });
    expect(dayValues(undefined, BASE)).toEqual({});
  });

  it("offers each day with data once, in date order, and counts the offer", () => {
    const plan = offers([dayOf("2026-12-01", { energyKcal: 1800, proteinG: 90 }), dayOf("2026-11-29", { energyKcal: 2200 }, { incomplete: ["energyKcal"] })]);
    expect(plan.entries).toEqual([
      { entry_id: "2026-11-29:i", date: "2026-11-29", kind: "initial", sample_local: "2026-11-29 12:00:00", values: { energy_kcal: 2200 }, incomplete: ["energy_kcal"] },
      { entry_id: "2026-12-01:i", date: "2026-12-01", kind: "initial", sample_local: "2026-12-01 12:00:00", values: { energy_kcal: 1800, protein_g: 90 } },
    ]);
    expect(plan.updates.map((row) => [row.date, row.offers, row.sent])).toEqual([["2026-11-29", 1, null], ["2026-12-01", 1, null]]);
    expect(plan.notices).toEqual([]);
    // The first day still waits, so nothing is known to be through yet.
    expect(plan.sentThrough).toBeNull();
  });

  it("reports how far Apple Health is up to date", () => {
    const done = sentDay("2026-11-29", { sent: { energy_kcal: 2000 } });
    expect(offers([dayOf("2026-11-29", { energyKcal: 2000 })], [done]).sentThrough).toBe("2026-12-01");
    expect(offers([dayOf("2026-11-29", { energyKcal: 2000 }), dayOf("2026-12-01", { energyKcal: 500 })], [done]).sentThrough).toBe("2026-11-30");
    expect(offers([], [], { dates: [] }).sentThrough).toBeNull();
  });

  it("tops a day up with the difference once it grew by the threshold, at the next minute", () => {
    const ledger = [sentDay("2026-12-01", { sent: { energy_kcal: 1800, protein_g: 90 }, topUps: 1 })];
    const small = offers([dayOf("2026-12-01", { energyKcal: 1819, proteinG: 91.9 })], ledger);
    expect(small.entries).toEqual([]);
    expect(small.updates).toEqual([]);
    const grown = offers([dayOf("2026-12-01", { energyKcal: 1820, proteinG: 92.04, fatG: 12 })], ledger);
    expect(grown.entries).toEqual([{ entry_id: "2026-12-01:t2", date: "2026-12-01", kind: "topup", sample_local: "2026-12-01 12:02:00", values: { energy_kcal: 20, protein_g: 2, fat_g: 12 } }]);
  });

  it("announces a day that shrank once per new value, and again after it recovered", () => {
    const sent = { energy_kcal: 2000, protein_g: 100 };
    const first = offers([dayOf("2026-12-01", { energyKcal: 1700, proteinG: 99 })], [sentDay("2026-12-01", { sent, topUps: 2 })]);
    expect(first.entries).toEqual([]);
    expect(first.notices).toEqual([
      "1 Dec is now lower in Supabody than in Apple Health (300 kcal Dietary Energy less). Health cannot lower a value. To correct it, open Health, Browse, Nutrition, Dietary Energy, Show All Data, delete the 1 Dec entries from Shortcuts (12:00 to 12:02) and enter the new total by hand: 1,700 kcal Dietary Energy.",
    ]);
    const marked = first.updates[0]!;
    expect(marked.notified).toEqual({ "down:energy_kcal": 1700 });
    expect(offers([dayOf("2026-12-01", { energyKcal: 1700, proteinG: 99 })], [marked]).notices).toEqual([]);
    expect(offers([dayOf("2026-12-01", { energyKcal: 1500, proteinG: 99 })], [marked]).notices).toHaveLength(1);
    const recovered = offers([dayOf("2026-12-01", { energyKcal: 1990, proteinG: 99 })], [marked]);
    expect(recovered.notices).toEqual([]);
    expect(recovered.updates[0]!.notified).toEqual({});
  });

  it("gives a notice and a top-up when one total fell and another rose", () => {
    const plan = offers([dayOf("2026-12-01", { energyKcal: 1900, proteinG: 110 })], [sentDay("2026-12-01", { sent: { energy_kcal: 2000, protein_g: 100 } })]);
    expect(plan.notices).toHaveLength(1);
    expect(plan.entries.map((entry) => entry.values)).toEqual([{ protein_g: 10 }]);
  });

  it("holds back a rise that looks like a mistake, with one notice", () => {
    const ledger = [sentDay("2026-12-01", { sent: { energy_kcal: 1000, protein_g: 50 } })];
    const jump = offers([dayOf("2026-12-01", { energyKcal: 1900, proteinG: 80 })], ledger);
    expect(jump.entries).toEqual([]);
    expect(jump.notices).toEqual(["1 Dec rose by 900 kcal Dietary Energy after it was sent to Apple Health. That is a large change, so it was not added. If it is right, enter the difference in Health by hand."]);
    expect(offers([dayOf("2026-12-01", { energyKcal: 1900, proteinG: 80 })], jump.updates).notices).toEqual([]);
    // More than 800 kcal but not more than half again: an ordinary top-up.
    expect(offers([dayOf("2026-12-01", { energyKcal: 2900 })], [sentDay("2026-12-01", { sent: { energy_kcal: 2000 } })]).entries).toHaveLength(1);
  });

  it("stops after nine top-ups, with one notice", () => {
    const day = dayOf("2026-12-01", { energyKcal: 2100 });
    expect(offers([day], [sentDay("2026-12-01", { sent: { energy_kcal: 2000 }, topUps: 8 })]).entries[0]!.entry_id).toBe("2026-12-01:t9");
    const capped = offers([day], [sentDay("2026-12-01", { sent: { energy_kcal: 2000 }, topUps: 9 })]);
    expect(capped.entries).toEqual([]);
    expect(capped.notices).toEqual(["1 Dec changed again after 9 updates to Apple Health. Further changes to that day are not sent; enter them in Health by hand."]);
    expect(offers([day], capped.updates).notices).toEqual([]);
  });

  it("stops offering an entry after three tries, tells the user once, and offers it again on a run by hand", () => {
    const days = [dayOf("2026-11-30", { energyKcal: 2000 }), dayOf("2026-12-01", { energyKcal: 1800 })];
    const tried = [sentDay("2026-11-30", { offers: 3 }), sentDay("2026-12-01", { offers: 3 })];
    const stuck = offers(days, tried);
    expect(stuck.entries).toEqual([]);
    expect(stuck.notices).toEqual(["30 Nov and 1 Dec did not reach Apple Health after 3 tries. Check that Shortcuts may write every nutrition type (Health, Sharing, Apps, Shortcuts), then run the shortcut by hand."]);
    expect(stuck.sentThrough).toBe("2026-11-29");
    const quiet = offers(days, stuck.updates);
    expect(quiet.entries).toEqual([]);
    expect(quiet.notices).toEqual([]);
    expect(quiet.updates).toEqual([]);
    const byHand = offers(days, stuck.updates, { manual: true });
    expect(byHand.entries.map((entry) => entry.entry_id)).toEqual(["2026-11-30:i", "2026-12-01:i"]);
    expect(byHand.updates.map((row) => [row.offers, row.notified])).toEqual([[1, {}], [1, {}]]);
  });

  it("does not change the records it was given", () => {
    const ledger = [sentDay("2026-12-01", { sent: { energy_kcal: 2000 } })];
    const copy = structuredClone(ledger);
    offers([dayOf("2026-12-01", { energyKcal: 1500 })], ledger);
    expect(ledger).toEqual(copy);
  });
});

describe("Apple Health: confirmations", () => {
  const now = new Date("2026-12-02T10:00:00Z");

  it("reads entry ids", () => {
    expect(parseEntryId("2026-12-01:i")).toEqual({ date: "2026-12-01", topUp: 0 });
    expect(parseEntryId("2026-12-01:t9")).toEqual({ date: "2026-12-01", topUp: 9 });
    for (const bad of ["2026-12-01", "2026-12-01:t0", "2026-12-01:t10", "2026-13-01:i", "x:i"]) expect(parseEntryId(bad)).toBeNull();
  });

  it("accepts the entry echoed back and refuses one that was changed", () => {
    const ok = ackBodySchema.parse({ entries: [{ entry_id: "2026-12-01:i", date: "2026-12-01", kind: "initial", sample_local: "2026-12-01 12:00:00", values: { energy_kcal: 1800 } }], done: false });
    expect(ok.entries).toHaveLength(1);
    expect(ackBodySchema.parse({ done: true, lease_until: "2026-12-02T10:02:00.000Z" })).toEqual({ entries: [], done: true, lease_until: "2026-12-02T10:02:00.000Z" });
    expect(ackBodySchema.safeParse({ entries: [{ entry_id: "2026-12-01:i", date: "2026-11-30", values: {} }] }).success).toBe(false);
    expect(ackBodySchema.safeParse({ entries: Array.from({ length: 21 }, () => ({ entry_id: "2026-12-01:i", date: "2026-12-01", values: { energy_kcal: 1 } })) }).success).toBe(false);
    expect(ackBodySchema.safeParse({ lease_until: "soon" }).success).toBe(false);

    const entry = (values: Record<string, number>) => ({ entry_id: "2026-12-01:i", date: "2026-12-01", values });
    expect(ackValues(entry({ energy_kcal: 1800.4, protein_g: 90.26 }), BASE)).toEqual({ energy_kcal: 1800, protein_g: 90.3 });
    expect(ackValues(entry({ energy_kcal: 50_000 }), BASE)).toEqual({ energy_kcal: 50_000 });
    expect(ackValues(entry({ energy_kcal: 50_001 }), BASE)).toBeNull();
    expect(ackValues(entry({ energy_kcal: -1 }), BASE)).toBeNull();
    expect(ackValues(entry({ sugar_g: 10 }), BASE)).toBeNull();
    expect(ackValues(entry({ water_ml: 500 }), BASE)).toBeNull();
    expect(ackValues(entry({ water_ml: 500 }), enabledFields(true))).toEqual({ water_ml: 500 });
    expect(ackValues(entry({}), BASE)).toBeNull();
  });

  it("records a first entry once and top-ups only in order", () => {
    const offered = sentDay("2026-12-01", { offers: 2 });
    const first = applyAck(offered, "2026-12-01:i", { energy_kcal: 1800 }, now)!;
    expect(first).toMatchObject({ sent: { energy_kcal: 1800 }, offers: 0, topUps: 0, firstSentAt: now, lastSentAt: now });
    // Repeating it changes nothing.
    expect(applyAck(first, "2026-12-01:i", { energy_kcal: 1800 }, now)).toBeNull();
    // A top-up out of order, before the first entry, or for a day never offered, is ignored.
    expect(applyAck(first, "2026-12-01:t2", { energy_kcal: 50 }, now)).toBeNull();
    expect(applyAck(offered, "2026-12-01:t1", { energy_kcal: 50 }, now)).toBeNull();
    expect(applyAck(undefined, "2026-12-01:i", { energy_kcal: 50 }, now)).toBeNull();
    const later = new Date("2026-12-02T18:00:00Z");
    const topped = applyAck(first, "2026-12-01:t1", { energy_kcal: 150, protein_g: 12.5 }, later)!;
    expect(topped).toMatchObject({ sent: { energy_kcal: 1950, protein_g: 12.5 }, topUps: 1, firstSentAt: now, lastSentAt: later });
    expect(applyAck(topped, "2026-12-01:t1", { energy_kcal: 150 }, later)).toBeNull();
  });

  it("leaves nothing to offer once the offered entry is confirmed", () => {
    const days = [dayOf("2026-12-01", { energyKcal: 1800, proteinG: 90 })];
    const offered = offers(days);
    const confirmed = applyAck(offered.updates[0], offered.entries[0]!.entry_id, offered.entries[0]!.values, now)!;
    const again = offers(days, [confirmed]);
    expect(again.entries).toEqual([]);
    expect(again.sentThrough).toBe("2026-12-01");
  });
});
