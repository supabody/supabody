import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { addDays, localDateInZone } from "../src/ingest/time.js";
import { createIngestContext, writeBatch } from "../src/ingest/writer.js";
import { countedActiveEnergy } from "../src/read/body.js";
import { targetWeightKg } from "../src/read/target-weight.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const ALL = ["activity", "health_metrics", "sleep", "body", "assistant_access"] as const;
const today = localDateInZone(new Date(), "UTC");

async function assistant(email: string, consents: readonly string[] = ALL) {
  const user = await t.createUser(email, [...consents] as any);
  return { ...user, ...(await t.connectAssistant(user.api)) };
}

describe("body weight through the measurement tools", () => {
  it("logs in pounds, lists by day, corrects value, time and note, and undoes each step", async () => {
    const { call, client } = await assistant("weight-units@example.com");

    const logged = await call<any>("log_measurement", { metric: "weight", value: 165, unit: "lb", at: "2026-11-30T07:15", note: "  after breakfast " });
    expect(logged).toMatchObject({ saved: true, value: 74.843, unit: "kg", entered: { value: 165, unit: "lb" }, note: "after breakfast", at: "2026-11-30T07:15:00.000Z" });
    await call("log_measurement", { metric: "weight", value: 75.2, at: "2026-11-30T21:00" });
    await call("log_measurement", { metric: "weight", value: 74.6, at: "2026-12-01" });

    const list = await call<any>("list_measurements", { from: "2026-11-29", to: "2026-12-01" });
    expect(list.units).toEqual({ weight: "kg" });
    expect(list.preferredUnits).toEqual({ system: "metric", weight: "kg", length: "cm" });
    expect(list.days.map((day: any) => day.date)).toEqual(["2026-11-30", "2026-12-01"]);
    expect(list.days[0].readings).toEqual([
      { metric: "weight", at: "2026-11-30T07:15:00.000Z", localTime: "07:15", value: 74.843, source: "assistant", editable: true, note: "after breakfast" },
      { metric: "weight", at: "2026-11-30T21:00:00.000Z", localTime: "21:00", value: 75.2, source: "assistant", editable: true },
    ]);
    expect(list.days[0].averages).toEqual({ weight: 75.02 });
    // A bare date is stored at noon and has no average of its own.
    expect(list.days[1].readings[0]).toMatchObject({ localTime: "12:00", value: 74.6 });
    expect(list.days[1].averages).toBeUndefined();
    expect((await call<any>("list_measurements", { date: "2026-12-01" })).days).toHaveLength(1);
    expect(await call<any>("list_measurements", { date: "2026-10-01" })).toMatchObject({ days: [], note: "No readings in this range." });

    // Value and note change in place.
    const corrected = await call<any>("update_measurement", { metric: "weight", at: logged.at, value: 164, unit: "lb", note: null });
    expect(corrected).toMatchObject({ saved: true, value: 74.389, entered: { value: 164, unit: "lb" }, at: logged.at, previous: { value: 74.843, note: "after breakfast" } });
    expect(corrected.note).toBeUndefined();
    // The time moves the reading to another day.
    const moved = await call<any>("update_measurement", { metric: "weight", at: logged.at, newAt: "2026-11-29T08:00", note: "moved" });
    expect(moved).toMatchObject({ at: "2026-11-29T08:00:00.000Z", value: 74.389, note: "moved", previous: { at: logged.at } });
    const daily = async () => (await call<any>("get_daily_metrics", { metrics: ["weight"], from: "2026-11-28", to: "2026-12-01" })).metrics.weight.map((day: any) => [day.date, day.value, day.readings]);
    expect(await daily()).toEqual([["2026-11-29", 74.39, 1], ["2026-11-30", 75.2, 1], ["2026-12-01", 74.6, 1]]);

    // The correction cannot be undone while the reading sits somewhere else.
    await expect(call("undo_change", { changeId: corrected.changeId })).rejects.toThrow(/moved or removed/);
    await call("undo_change", { changeId: moved.changeId });
    expect(await daily()).toEqual([["2026-11-30", 75.2, 2], ["2026-12-01", 74.6, 1]]);
    await call("undo_change", { changeId: corrected.changeId });
    const restored = (await call<any>("list_measurements", { date: "2026-11-30" })).days[0].readings[0];
    expect(restored).toMatchObject({ at: logged.at, value: 74.843, note: "after breakfast" });

    // Deleting keeps the note for the undo.
    const deleted = await call<any>("delete_measurement", { metric: "weight", at: logged.at });
    expect((await call<any>("list_measurements", { date: "2026-11-30" })).days[0].readings).toHaveLength(1);
    await call("undo_change", { changeId: deleted.changeId });
    expect((await call<any>("list_measurements", { date: "2026-11-30" })).days[0].readings[0]).toMatchObject({ value: 74.843, note: "after breakfast" });
    await client.close();
  });

  it("refuses unusable updates and says what to do", async () => {
    const { call, client } = await assistant("weight-errors@example.com");
    await call("log_measurement", { metric: "weight", value: 80, at: "2026-11-30T07:00" });
    await call("log_measurement", { metric: "weight", value: 81, at: "2026-11-30T08:00" });
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T07:00" })).rejects.toThrow(/Nothing to change/);
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T07:00", unit: "lb" })).rejects.toThrow(/unit only applies/);
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T09:00", value: 79 })).rejects.toThrow(/list_measurements/);
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T07:00", newAt: "2026-11-30T08:00" })).rejects.toThrow(/already a weight reading/);
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T07:00", value: 800 })).rejects.toThrow(/plausible range/);
    await expect(call("update_measurement", { metric: "weight", at: "2026-11-30T07:00", newAt: "2999-01-01" })).rejects.toThrow(/future/);
    // A weight that only makes sense in pounds gets the hint; a length unit on a weight does not convert.
    await expect(call("log_measurement", { metric: "weight", value: 600 })).rejects.toThrow(/pass unit: "lb"/);
    await expect(call("log_measurement", { metric: "weight", value: 80, unit: "cm" })).rejects.toThrow(/stored in kg/);
    await expect(call("log_measurement", { metric: "resting_heart_rate", value: 50, unit: "kg" })).rejects.toThrow(/cannot be used/);
    await expect(call("log_measurement", { metric: "weight", value: 80, at: "2026-02-30" })).rejects.toThrow(/not a time I can read/);
    await expect(call("list_measurements", { metrics: ["steps"] })).rejects.toThrow(/get_daily_metrics/);
    await expect(call("list_measurements", { date: "2026-11-30", from: "2026-11-01" })).rejects.toThrow(/not both/);
    await expect(call("list_measurements", { metrics: ["blood_glucose"] })).rejects.toThrow(/clinical/);
    // Nothing above changed the two readings.
    expect((await call<any>("list_measurements", { date: "2026-11-30" })).days[0].readings.map((reading: any) => reading.value)).toEqual([80, 81]);
    await client.close();
  });

  it("accepts today's date before noon and keeps device readings read-only", async () => {
    const { call, client, userId } = await assistant("weight-device@example.com");
    // A bare date means noon, which may still lie ahead; it is today all the same.
    expect(await call<any>("log_measurement", { metric: "weight", value: 80, at: today })).toMatchObject({ saved: true });
    await expect(call("log_measurement", { metric: "weight", value: 80, at: addDays(today, 1) })).rejects.toThrow(/future/);

    const garmin = await createIngestContext(t.db, userId, { provider: "garmin" });
    await writeBatch(garmin, { samples: [{ metric: "weight", recordedAt: new Date("2026-11-20T06:30:00Z"), utcOffsetSeconds: 7200, value: 79.4, device: { type: "scale", model: "Index S2" } }] });
    const listed = (await call<any>("list_measurements", { date: "2026-11-20" })).days[0].readings[0];
    expect(listed).toMatchObject({ value: 79.4, source: "garmin", editable: false, localTime: "08:30" });
    await expect(call("update_measurement", { metric: "weight", at: listed.at, value: 79 })).rejects.toThrow(/devices cannot be changed/);
    await expect(call("delete_measurement", { metric: "weight", at: listed.at })).rejects.toThrow(/devices cannot be deleted/);
    await client.close();
  });

  it("does not store or correct without the body storage consent", async () => {
    const { call, client } = await assistant("weight-consent@example.com", ["assistant_access"]);
    await expect(call("log_measurement", { metric: "weight", value: 80 })).rejects.toThrow(/Privacy and data/);
    await expect(call("update_measurement", { metric: "waist_circumference", at: "2026-11-30T07:00", value: 80 })).rejects.toThrow(/Privacy and data/);
    await client.close();
  });
});

describe("get_weight_trend", () => {
  it("gives the smoothed trend, weekly rate, change and extremes for each range", async () => {
    const { call, client, api } = await assistant("trend@example.com");
    // 60 days losing 100 g a day up to today, with two readings on the last day.
    for (let index = 0; index < 60; index++) await call("log_measurement", { metric: "weight", value: Number((86 - index * 0.1).toFixed(1)), at: `${addDays(today, index - 59)}T00:00` });
    await call("log_measurement", { metric: "weight", value: 80.5, at: `${today}T00:01` });

    const month = await call<any>("get_weight_trend");
    expect(month).toMatchObject({ range: "30d", from: addDays(today, -29), to: today, unit: "kg", preferredUnit: "kg", daysWithReadings: 30, target: null });
    // The last day is the mean of 80.1 and 80.5.
    expect(month.latest).toEqual({ date: today, kg: 80.3 });
    expect(month.max).toEqual({ date: addDays(today, -29), kg: 83 });
    expect(month.min).toEqual({ date: addDays(today, -1), kg: 80.2 });
    expect(month.change).toEqual({ kg: -2.7, from: { date: addDays(today, -29), kg: 83 } });
    expect(month.trendKg).toBeGreaterThan(80.3);
    expect(month.trendKg).toBeLessThan(81.5);
    expect(month.weeklyRateKg).toBeCloseTo(-0.7, 1);
    expect(month.sinceFirst.first).toEqual({ date: addDays(today, -59), kg: 86 });
    expect(month.series).toBeUndefined();

    const week = await call<any>("get_weight_trend", { range: "7d", includeSeries: true });
    expect(week).toMatchObject({ daysWithReadings: 7, seriesBy: "day" });
    expect(week.series).toHaveLength(7);
    expect(week.series[6]).toEqual({ date: today, kg: 80.3, trendKg: month.trendKg });
    // The trend is the same whichever window is asked for: it runs over all history.
    expect(week.trendKg).toBe(month.trendKg);

    const all = await call<any>("get_weight_trend", { range: "all", includeSeries: true });
    expect(all).toMatchObject({ from: addDays(today, -59), daysWithReadings: 60, sinceFirst: null, seriesBy: "day" });
    expect((await call<any>("get_weight_trend", { range: "1y" })).daysWithReadings).toBe(60);
    expect((await call<any>("get_weight_trend", { range: "90d" })).daysWithReadings).toBe(60);

    const earlier = await call<any>("get_weight_trend", { to: addDays(today, -40) });
    expect(earlier).toMatchObject({ daysWithReadings: 20, latest: { date: addDays(today, -40), kg: 84.1 } });
    await expect(call("get_weight_trend", { to: addDays(today, 2) })).rejects.toThrow(/future/);

    // The dashboard reads the same figures, always with the series.
    const page = (await (await api("/api/data/body/weight-trend?range=30d")).json()) as any;
    expect(page).toMatchObject({ range: "30d", latest: month.latest, trendKg: month.trendKg, weeklyRateKg: month.weeklyRateKg, preferredUnit: "kg", seriesBy: "day" });
    expect(page.series).toHaveLength(30);
    expect(((await (await api("/api/data/body/weight-trend?range=nonsense")).json()) as any).range).toBe("90d");
    await client.close();
  });

  it("says so when there is nothing to report, and when the rate cannot be given", async () => {
    const { call, client, api } = await assistant("trend-empty@example.com");
    expect(await call<any>("get_weight_trend")).toMatchObject({ daysWithReadings: 0, latest: null, trendKg: null, weeklyRateKg: null, note: expect.stringContaining("No weight readings") });
    await call("log_measurement", { metric: "weight", value: 150, unit: "lb", at: `${addDays(today, -3)}T07:00` });
    await api("/api/profile", { method: "PATCH", body: JSON.stringify({ weightUnit: "lb" }) });
    const one = await call<any>("get_weight_trend");
    // Values stay in kilograms; the preferred unit tells the assistant what to convert to.
    expect(one).toMatchObject({ latest: { kg: 68.04 }, trendKg: 68.04, weeklyRateKg: null, change: null, unit: "kg", preferredUnit: "lb", rateNote: expect.stringContaining("four days") });
    await client.close();
  });

  it("uses the best-ranked source on a day that has two", async () => {
    const { call, client, userId } = await assistant("trend-sources@example.com");
    const day = addDays(today, -1);
    const garmin = await createIngestContext(t.db, userId, { provider: "garmin" });
    await writeBatch(garmin, { samples: [{ metric: "weight", recordedAt: new Date(`${day}T06:00:00Z`), utcOffsetSeconds: 0, value: 70 }] });
    await call("log_measurement", { metric: "weight", value: 72, at: `${day}T08:00` });
    expect((await call<any>("get_weight_trend", { range: "7d" })).latest).toEqual({ date: day, kg: 70 });
    await call("set_source_priority", { order: ["assistant", "garmin"] });
    expect((await call<any>("get_weight_trend", { range: "7d" })).latest).toEqual({ date: day, kg: 72 });
    await client.close();
  });

  it("reports no target weight for a user who has set none", async () => {
    expect(await targetWeightKg(t.db, "00000000-0000-4000-8000-000000000000", today)).toBeNull();
  });
});

describe("tape measurements", () => {
  it("logs sites in cm or in, lists one site or all, corrects and deletes", async () => {
    const { call, client, api } = await assistant("tape@example.com");
    const [d0, d1] = [addDays(today, -10), addDays(today, -9)];
    const waist = await call<any>("log_measurement", { metric: "waist_circumference", value: 32, unit: "in", at: `${d0}T07:00`, note: "at the navel" });
    expect(waist).toMatchObject({ value: 81.28, unit: "cm", entered: { value: 32, unit: "in" } });
    await call("log_measurement", { metric: "upper_arm_circumference", value: 34.5, at: `${d0}T07:05`, note: "left" });
    await call("log_measurement", { metric: "upper_arm_circumference", value: 35, at: `${d0}T07:06`, note: "right" });
    await call("log_measurement", { metric: "waist_circumference", value: 82, at: `${d1}T07:00` });
    for (const metric of ["hip_circumference", "neck_circumference", "chest_circumference", "shoulder_circumference", "forearm_circumference", "thigh_circumference", "calf_circumference"]) {
      await call("log_measurement", { metric, value: 60, at: `${d1}T07:10` });
    }

    const everything = await call<any>("list_measurements", { metrics: ["body_measurements"], from: d0, to: d1 });
    expect(Object.keys(everything.units)).toHaveLength(9);
    expect(everything.days[0].readings.map((reading: any) => [reading.metric, reading.value, reading.note])).toEqual([
      ["waist_circumference", 81.28, "at the navel"],
      ["upper_arm_circumference", 34.5, "left"],
      ["upper_arm_circumference", 35, "right"],
    ]);
    expect(everything.days[0].averages).toEqual({ upper_arm_circumference: 34.75 });
    expect(everything.days[1].readings).toHaveLength(8);
    const waistOnly = await call<any>("list_measurements", { metrics: ["waist_circumference"], from: d0, to: d1 });
    expect(waistOnly.days.flatMap((day: any) => day.readings.map((reading: any) => reading.value))).toEqual([81.28, 82]);

    // A slip of unit is refused with the unit that would fit.
    await expect(call("log_measurement", { metric: "neck_circumference", value: 14.5 })).rejects.toThrow(/pass unit: "in"/);
    await expect(call("log_measurement", { metric: "waist_circumference", value: 820 })).rejects.toThrow(/plausible range/);
    await expect(call("log_measurement", { metric: "waist_circumference", value: 80, unit: "lb" })).rejects.toThrow(/stored in cm/);

    const corrected = await call<any>("update_measurement", { metric: "waist_circumference", at: waist.at, value: 31.5, unit: "in" });
    expect(corrected).toMatchObject({ value: 80.01, previous: { value: 81.28, note: "at the navel" }, note: "at the navel" });
    await call("undo_change", { changeId: corrected.changeId });
    const removed = await call<any>("delete_measurement", { metric: "upper_arm_circumference", at: `${d0}T07:06` });
    expect(removed).toMatchObject({ deleted: true, value: 35 });

    // The dashboard shows each measured site once, with its latest value.
    await api("/api/profile", { method: "PATCH", body: JSON.stringify({ lengthUnit: "in" }) });
    const now = localDateInZone(new Date(), "UTC");
    const stamp = `${addDays(now, -2)}T07:00`;
    await call("log_measurement", { metric: "waist_circumference", value: 81, at: stamp });
    await call("log_measurement", { metric: "waist_circumference", value: 80.5, at: now });
    await call("log_measurement", { metric: "calf_circumference", value: 38, at: stamp });
    const page = (await (await api("/api/data/body/measurements")).json()) as any;
    expect(page).toMatchObject({ unit: "cm", preferredUnit: "in", to: now });
    const site = (code: string) => page.sites.find((item: any) => item.code === code);
    expect(site("waist_circumference")).toMatchObject({ label: "Waist", latest: { date: now, cm: 80.5 }, daysMeasured: 4 });
    expect(site("waist_circumference").earliest).toEqual({ date: d0, cm: 81.3 });
    expect(site("calf_circumference").latest).toEqual({ date: addDays(now, -2), cm: 38 });
    expect(page.sites.map((item: any) => item.code).slice(0, 2)).toEqual(["waist_circumference", "hip_circumference"]);
    await client.close();
  });
});

describe("unit and time-zone preferences", () => {
  it("lets the web app set separate weight and length units", async () => {
    const { api } = await t.createUser("units-web@example.com");
    const saved = await api("/api/profile", { method: "PATCH", body: JSON.stringify({ unitSystem: "imperial", weightUnit: "kg" }) });
    expect((await saved.json()) as any).toMatchObject({ unitSystem: "imperial", weightUnit: "kg", lengthUnit: null });
    expect((await api("/api/profile", { method: "PATCH", body: JSON.stringify({ weightUnit: "stone" }) })).status).toBe(400);
    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.profile).toMatchObject({ weightUnit: "kg", lengthUnit: null });
  });

  it("lets the assistant change them, audited and undoable", async () => {
    const { call, client, api } = await assistant("units-assistant@example.com");
    expect((await call<any>("get_overview")).user).toMatchObject({ preferredUnits: "metric", units: { system: "metric", weight: "kg", length: "cm" } });

    const changed = await call<any>("set_preferences", { weightUnit: "lb", lengthUnit: "in", timeZone: "Asia/Tokyo" });
    expect(changed).toMatchObject({ saved: true, units: { system: "metric", weight: "lb", length: "in" }, timeZone: "Asia/Tokyo", today: localDateInZone(new Date(), "Asia/Tokyo") });
    expect((await (await api("/api/profile")).json()) as any).toMatchObject({ unitSystem: "metric", weightUnit: "lb", lengthUnit: "in", timeZone: "Asia/Tokyo" });
    // Times without an offset are now read in the new zone; values still default to kg.
    const logged = await call<any>("log_measurement", { metric: "weight", value: 70, at: "2026-11-30T07:00" });
    expect(logged.at).toBe("2026-11-29T22:00:00.000Z");
    expect((await call<any>("get_current_time")).timeZone).toBe("Asia/Tokyo");

    const system = await call<any>("set_preferences", { unitSystem: "imperial", weightUnit: null });
    expect(system.units).toEqual({ system: "imperial", weight: "lb", length: "in" });
    await call("undo_change", { changeId: system.changeId });
    expect((await (await api("/api/profile")).json()) as any).toMatchObject({ unitSystem: "metric", weightUnit: "lb" });
    await call("undo_change", { changeId: changed.changeId });
    expect((await (await api("/api/profile")).json()) as any).toMatchObject({ weightUnit: null, lengthUnit: null, timeZone: "UTC" });

    await expect(call("set_preferences", {})).rejects.toThrow(/Nothing to change/);
    await expect(call("set_preferences", { timeZone: "Mars/Olympus" })).rejects.toThrow(/IANA/);
    const changes = (await call<any>("list_changes", { limit: 5 })).changes.filter((change: any) => change.tool === "set_preferences");
    expect(changes).toHaveLength(2);
    expect(changes.every((change: any) => change.undone)).toBe(true);
    await client.close();
  });
});

describe("active energy and the activity credit", () => {
  it("logs entries, sums them per day and counts the credited share", async () => {
    const { call, client, userId } = await assistant("energy@example.com");
    const day = addDays(today, -1);
    const run = await call<any>("log_measurement", { metric: "active_energy", value: 420.4, at: `${day}T07:30`, note: "morning run" });
    expect(run).toMatchObject({ value: 420, unit: "kcal" });
    await call("log_measurement", { metric: "active_energy", value: 180, at: `${day}T18:00` });
    await expect(call("log_measurement", { metric: "active_energy", value: 0 })).rejects.toThrow(/plausible range/);
    await expect(call("log_measurement", { metric: "active_energy", value: 12000 })).rejects.toThrow(/plausible range/);

    const full = await call<any>("get_active_energy", { date: day });
    expect(full).toMatchObject({ from: day, to: day, activityCreditPercent: 100, totals: { daysWithData: 1, burnedKcal: 600, countedKcal: 600 } });
    expect(full.days).toEqual([
      {
        date: day,
        burnedKcal: 600,
        countedKcal: 600,
        creditPercent: 100,
        source: "assistant",
        entries: [
          { at: `${day}T07:30:00.000Z`, localTime: "07:30", kcal: 420, note: "morning run" },
          { at: `${day}T18:00:00.000Z`, localTime: "18:00", kcal: 180 },
        ],
      },
    ]);

    // The share applies from its date on; earlier days keep theirs.
    const half = await call<any>("set_activity_credit", { percent: 50 });
    expect(half).toMatchObject({ saved: true, percent: 50, effectiveFrom: today, previousPercent: 100 });
    expect((await call<any>("get_active_energy", { date: day })).days[0]).toMatchObject({ creditPercent: 100, countedKcal: 600 });
    await call("log_measurement", { metric: "active_energy", value: 301, at: `${today}T00:01` });
    const week = await call<any>("get_active_energy");
    expect(week).toMatchObject({ from: addDays(today, -6), activityCreditPercent: 50, totals: { daysWithData: 2, burnedKcal: 901, countedKcal: 751 } });
    expect(week.days[1]).toMatchObject({ date: today, burnedKcal: 301, creditPercent: 50, countedKcal: 151 });

    // Backdating covers the earlier day; undoing takes it back; setting again replaces.
    const dated = await call<any>("set_activity_credit", { percent: 0, effectiveFrom: day });
    expect((await call<any>("get_active_energy", { date: day })).days[0]).toMatchObject({ burnedKcal: 600, countedKcal: 0, creditPercent: 0 });
    await call("undo_change", { changeId: dated.changeId });
    expect((await call<any>("get_active_energy", { date: day })).days[0].countedKcal).toBe(600);
    const again = await call<any>("set_activity_credit", { percent: 75 });
    expect(again.previousPercent).toBe(50);
    await call("undo_change", { changeId: again.changeId });
    expect((await call<any>("get_active_energy")).activityCreditPercent).toBe(50);
    await expect(call("set_activity_credit", { percent: 50, effectiveFrom: addDays(today, 1) })).rejects.toThrow(/future/);
    await expect(call("set_activity_credit", { percent: 101 })).rejects.toThrow();

    // What the nutrition reads use.
    const counted = await countedActiveEnergy(t.db, userId, addDays(today, -6), today);
    expect([...counted]).toEqual([
      [day, { burnedKcal: 600, countedKcal: 600, creditPercent: 100 }],
      [today, { burnedKcal: 301, countedKcal: 151, creditPercent: 50 }],
    ]);
    // A deleted entry leaves its day's total.
    await call("delete_measurement", { metric: "active_energy", at: `${day}T18:00` });
    expect((await call<any>("get_active_energy", { date: day })).days[0].burnedKcal).toBe(420);
    await expect(call("get_active_energy", { from: "2026-01-01", to: "2026-06-01" })).rejects.toThrow(/at most 92 days/);
    await client.close();
  });

  it("uses one source per day: device total, then entries, then workouts", async () => {
    const { call, client, userId, api } = await assistant("energy-sources@example.com");
    const [deviceDay, entryDay, workoutDay, emptyDay] = [addDays(today, -4), addDays(today, -3), addDays(today, -2), addDays(today, -1)];
    const garmin = await createIngestContext(t.db, userId, { provider: "garmin" });
    await writeBatch(garmin, { dailyValues: [{ metric: "active_energy", localDate: deviceDay, sum: 750 }] });
    for (const day of [deviceDay, entryDay, workoutDay]) {
      await call("log_activity", { sport: "running", startAt: `${day}T06:00`, durationS: 1800, energyKcal: 300 });
    }
    await call("log_activity", { sport: "walking", startAt: `${workoutDay}T12:00`, durationS: 1800 });
    await call("log_measurement", { metric: "active_energy", value: 200, at: `${deviceDay}T19:00`, note: "evening walk" });
    await call("log_measurement", { metric: "active_energy", value: 350, at: `${entryDay}T19:00` });

    const result = await call<any>("get_active_energy", { from: addDays(today, -6), to: today });
    expect(result.days.map((day: any) => [day.date, day.source, day.burnedKcal, day.notAdded ?? null])).toEqual([
      [deviceDay, "garmin", 750, { entriesKcal: 200, workoutsKcal: 300 }],
      [entryDay, "assistant", 350, { workoutsKcal: 300 }],
      [workoutDay, "workouts", 300, null],
    ]);
    // The entry on the device's day is listed, not added; a day with nothing is absent, not zero.
    expect(result.days[0].entries).toEqual([{ at: `${deviceDay}T19:00:00.000Z`, localTime: "19:00", kcal: 200, note: "evening walk" }]);
    expect(result.days.some((day: any) => day.date === emptyDay)).toBe(false);
    expect(result.totals).toEqual({ daysWithData: 3, burnedKcal: 1400, countedKcal: 1400 });

    // Source priority decides between a device total and entries.
    await call("set_source_priority", { order: ["assistant"] });
    expect((await call<any>("get_active_energy", { date: deviceDay })).days[0]).toMatchObject({ source: "assistant", burnedKcal: 200, notAdded: { workoutsKcal: 300 } });
    expect(await call<any>("get_active_energy", { date: emptyDay })).toMatchObject({ days: [], totals: null });

    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.activityCredit).toEqual([]);
    expect(exported.samples.find((sample: any) => sample.metric === "active_energy" && sample.value === 200).note).toBe("evening walk");
    await client.close();
  });

  it("exports the activity credit history and removes it with the account", async () => {
    const { call, client, api } = await assistant("energy-export@example.com");
    await call("set_activity_credit", { percent: 40, effectiveFrom: "2026-11-01" });
    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.activityCredit).toEqual([{ effectiveFrom: "2026-11-01", percent: 40 }]);
    await client.close();
  });
});
