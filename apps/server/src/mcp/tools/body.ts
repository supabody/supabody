import { CLINICAL_METRIC_CODES, type MetricCode, type Profile, TAPE_SITES, WELLBEING_SCALES, cmFrom, kgFrom, lengthUnitSchema, metricByCode, preferredLengthUnit, preferredWeightUnit, unitSystemSchema, weightUnitSchema } from "@supabody/shared";
import type { McpServer } from "@modelcontextprotocol/server";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { garminDataIn } from "../../read/attribution.js";
import { readProfile } from "../../api/profile.js";
import { activityCredit, type auditLog, profiles, samples } from "../../db/schema/index.js";
import { localDateInZone } from "../../ingest/time.js";
import { deleteSample } from "../../ingest/writer.js";
import { TREND_RANGES, activityCreditOn, getActiveEnergy, getActivityCreditHistory, getWeightTrend, listMeasurements, presentWeightTrend } from "../../read/body.js";
import { targetWeightKg } from "../../read/target-weight.js";
import { type ToolContext, ToolError, audit, dateRange, defineTool } from "../context.js";
import { weightSeries } from "../widgets.js";
import { LOGGABLE, LOGGABLE_CODES, type MeasurementKey, assistantSourceId, needConsent, putMeasurement, userTime, when } from "./write.js";

const localDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((text) => !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text, "That date does not exist. Use YYYY-MM-DD");

export const measurementUnit = z
  .enum(["kg", "lb", "cm", "in"])
  .describe("Unit of the value when it is not the metric's own: \"lb\" for weights, \"in\" for lengths. Pass the number as the user said it; Supabody converts and stores kg or cm.");
export const measurementNote = z.string().max(200).describe("A short remark, e.g. \"after breakfast\", \"left arm\", \"morning run\".");

/** How the user wants values shown. Tools return metric values; convert to these when talking to the user. */
export const unitPreferences = (profile: Profile) => ({ system: profile.unitSystem, weight: preferredWeightUnit(profile), length: preferredLengthUnit(profile) });

const inRange = (code: MetricCode, value: number) => value >= LOGGABLE[code]![0] && value <= LOGGABLE[code]![1];

/** Converts a stated value to the metric's own unit and checks that it is plausible. */
export function storedValue(code: MetricCode, value: number, unit: z.infer<typeof measurementUnit> | undefined): number {
  const type = metricByCode(code)!;
  const scale = WELLBEING_SCALES[code];
  if (scale && !Number.isInteger(value)) throw new ToolError(`${code} is a whole-number score: ${scale.meaning}.`);
  const other = type.unit === "kg" ? "lb" : type.unit === "cm" ? "in" : null;
  let stored = value;
  if (unit !== undefined && unit !== type.unit) {
    if (unit !== other) throw new ToolError(`${type.label} is stored in ${type.unit}, so "${unit}" cannot be used for it. Give the value in ${type.unit}${other ? ` or ${other}` : ""}.`);
    stored = other === "lb" ? kgFrom(value, "lb") : cmFrom(value, "in");
  }
  // Grams and tenths of a millimetre are finer than any scale or tape; energy is whole kilocalories.
  stored = Number(stored.toFixed(type.unit === "kg" ? 3 : type.unit === "kcal" ? 0 : 2));
  if (!inRange(code, stored)) {
    const [min, max] = LOGGABLE[code]!;
    const asOther = other === "lb" ? kgFrom(value, "lb") : other === "in" ? cmFrom(value, "in") : null;
    const hint = unit === undefined && asOther !== null && inRange(code, asOther) ? ` If the value is in ${other}, pass unit: "${other}".` : "";
    throw new ToolError(`${value} ${unit ?? type.unit} is outside the plausible range for ${type.label.toLowerCase()} (${min}–${max} ${type.unit}). Check the number and the unit, and ask the user if unsure.${hint}`);
  }
  return stored;
}

/** Echoes the value as it was given when it was converted, so a wrong unit is easy to spot. */
export const enteredAs = (value: number, unit: string | undefined, storedUnit: string) => (unit !== undefined && unit !== storedUnit ? { entered: { value, unit } } : {});

const wholeSecond = (instant: Date) => new Date(Math.floor(instant.getTime() / 1000) * 1000);

export function registerBodyTools(server: McpServer, ctx: ToolContext): void {
  const { db, userId } = ctx;

  defineTool(server, ctx, z, {
    name: "list_measurements",
    title: "List single measurements",
    description:
      "Lists single readings by local day, oldest first: body weight, tape measurements (waist, hips, neck, chest, shoulders, upper arm, forearm, thigh, calf), active-energy entries and the other metrics log_measurement accepts. " +
      "Each reading has its exact time (\"at\"), which update_measurement and delete_measurement need, its note, its source and whether it can be changed (only readings entered through an assistant can). " +
      "When a metric has several readings on a day, the day's average is given too. Values are in kg and cm; preferredUnits says what the user wants to see. " +
      "Defaults to weight over the last 30 days; pass \"body_measurements\" for all tape sites. For one value per day over long ranges use get_daily_metrics.",
    access: "read",
    input: {
      metrics: z.array(z.string()).min(1).max(20).optional().describe("Metric codes such as weight or waist_circumference, or \"body_measurements\" for every tape site. Default: weight."),
      date: localDate.optional().describe("One local date (YYYY-MM-DD). Give this, or from and to."),
      from: localDate.optional().describe("First local date to include (YYYY-MM-DD)."),
      to: localDate.optional().describe("Last local date to include (YYYY-MM-DD). Defaults to today in the user's time zone."),
    },
    run: async (input) => {
      if (input.date && (input.from || input.to)) throw new ToolError("Give either date, or from and to, not both.");
      const codes = [...new Set((input.metrics ?? ["weight"]).flatMap((code) => (code === "body_measurements" ? [...TAPE_SITES] : [code])))];
      const unknown = codes.filter((code) => !(code in LOGGABLE));
      if (unknown.length) throw new ToolError(`Single readings are not listed for: ${unknown.join(", ")}. Use one of: ${LOGGABLE_CODES.join(", ")}, or "body_measurements". Other metrics are in get_daily_metrics.`);
      const clinical = codes.filter((code) => CLINICAL_METRIC_CODES.has(code));
      if (clinical.length && !ctx.scopes.has("clinical:read")) {
        throw new ToolError(`This connection is not allowed to read clinical readings (${clinical.join(", ")}). The user can allow it by reconnecting Supabody and ticking clinical readings.`);
      }
      const range = dateRange(ctx, input.date ?? input.from, input.date ?? input.to, 30, 366);
      const { entries, truncated } = await listMeasurements(db, userId, codes, range.from, range.to);
      const days = new Map<string, typeof entries>();
      for (const entry of entries) days.set(entry.date, [...(days.get(entry.date) ?? []), entry]);
      return {
        ...range,
        units: Object.fromEntries(codes.map((code) => [code, metricByCode(code)!.unit])),
        preferredUnits: unitPreferences(ctx.profile),
        days: [...days].map(([date, readings]) => {
          const averages = Object.fromEntries(
            codes.flatMap((code) => {
              const values = readings.filter((reading) => reading.metric === code).map((reading) => reading.value);
              return values.length > 1 ? [[code, Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2))]] : [];
            }),
          );
          return {
            date,
            readings: readings.map(({ date: _date, unit: _unit, note, ...reading }) => ({ ...reading, ...(note ? { note } : {}) })),
            ...(Object.keys(averages).length ? { averages } : {}),
          };
        }),
        ...(entries.length === 0 ? { note: "No readings in this range." } : {}),
        ...(truncated ? { truncated: `Only the first ${entries.length} readings are listed. Ask again with from set to ${entries.at(-1)!.date}, or for fewer metrics.` } : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "update_measurement",
    title: "Update a logged measurement",
    description:
      "Corrects a reading that was entered through an assistant: its value, its time, its note, or several at once. Name the reading by metric and the exact time from list_measurements (\"at\"). " +
      "Readings from connected devices cannot be changed. Pass unit \"lb\" or \"in\" when the new value is in pounds or inches. The change can be reversed with undo_change.",
    access: "write",
    destructive: true,
    input: {
      metric: z.enum(LOGGABLE_CODES).describe("What was measured."),
      at: when.describe("The reading's current time, exactly as list_measurements or log_measurement returned it."),
      value: z.number().optional().describe("The corrected reading."),
      unit: measurementUnit.optional(),
      newAt: when.optional().describe("The corrected time: local time like 2026-12-02T07:30, or a date."),
      note: measurementNote.nullable().optional().describe("New note; null removes it."),
    },
    run: async (input) => {
      if (input.unit !== undefined && input.value === undefined) throw new ToolError("unit only applies to a new value. Give value as well.");
      if (input.value === undefined && input.newAt === undefined && input.note === undefined) throw new ToolError("Nothing to change. Give value, newAt or note.");
      const type = metricByCode(input.metric)!;
      // Without storage consent the writer would drop the corrected reading.
      needConsent(ctx, type.category === "clinical" ? "clinical_readings" : type.category === "body" ? "body" : "health_metrics");
      const current = userTime(ctx, input.at);
      const recordedAt = wholeSecond(current.instant);
      const dataSourceId = await assistantSourceId(ctx);
      const find = (at: Date) => db.select().from(samples).where(and(eq(samples.dataSourceId, dataSourceId), eq(samples.metricId, type.id), eq(samples.recordedAt, at)));
      const [stored] = await find(recordedAt);
      if (!stored) {
        throw new ToolError(`No assistant-entered ${type.label.toLowerCase()} reading at ${recordedAt.toISOString()}. Call list_measurements for the exact times; readings from devices cannot be changed.`);
      }
      const before = { dataSourceId, metricId: type.id, recordedAt: recordedAt.toISOString(), utcOffsetSeconds: stored.utcOffsetSeconds ?? current.utcOffsetSeconds, value: stored.value, note: stored.note };
      const moved = input.newAt === undefined ? null : userTime(ctx, input.newAt);
      const after = {
        ...before,
        ...(moved ? { recordedAt: wholeSecond(moved.instant).toISOString(), utcOffsetSeconds: moved.utcOffsetSeconds } : {}),
        value: input.value === undefined ? stored.value : storedValue(input.metric, input.value, input.unit),
        note: input.note === undefined ? stored.note : input.note?.trim() || null,
      };
      const timeChanged = after.recordedAt !== before.recordedAt;
      if (timeChanged) {
        const [taken] = await find(new Date(after.recordedAt));
        if (taken) throw new ToolError(`There is already a ${type.label.toLowerCase()} reading at ${after.recordedAt}. Delete it first with delete_measurement, or choose another time.`);
        await deleteSample(db, userId, { dataSourceId, metricId: type.id, recordedAt });
      }
      const { value, note, ...key } = after;
      await putMeasurement(ctx, key satisfies MeasurementKey, value, note);
      const changeId = await audit(ctx, { tool: "update_measurement", entityType: "measurement", entityId: `${input.metric}@${after.recordedAt}`, action: "update", before, after });
      return {
        saved: true,
        metric: input.metric,
        value,
        unit: type.unit,
        ...(input.value === undefined ? {} : enteredAs(input.value, input.unit, type.unit)),
        at: after.recordedAt,
        ...(note ? { note } : {}),
        previous: { value: before.value, at: before.recordedAt, ...(before.note ? { note: before.note } : {}) },
        changeId,
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_weight_trend",
    title: "Get weight trend",
    description:
      "Summarises body weight over the last 7 days, 30 days, 90 days, year or all history: the latest reading, a smoothed trend weight that evens out day-to-day swings, the trend's rate of change per week, " +
      "the change across the window, the lowest and highest day, and how far the latest reading is from the target weight when one is set. Several readings on a day count as their average. " +
      "weeklyRateKg is null when the last three weeks hold too few readings to say. Values are in kg; preferredUnit says what the user wants to see. This describes the readings; it is not advice.",
    access: "read",
    widget: { key: "weight-trend", callableBy: "model_and_widget", data: weightSeries },
    input: {
      range: z.enum(TREND_RANGES).optional().describe("Window ending on \"to\": 7d, 30d (default), 90d, 1y or all."),
      to: localDate.optional().describe("Last local date of the window (YYYY-MM-DD). Defaults to today."),
      includeSeries: z.boolean().optional().describe("Also return the readings and trend per day (per week or month for long windows). Default false."),
    },
    run: async (input) => {
      const to = input.to ?? ctx.today;
      if (to > ctx.today) throw new ToolError(`to (${to}) is in the future; today is ${ctx.today} for the user.`);
      const range = input.range ?? "30d";
      const trend = await getWeightTrend(db, userId, { range, to, targetKg: await targetWeightKg(db, userId, to) });
      const view = presentWeightTrend(trend, range, input.includeSeries ?? false);
      // Shown in the widget as "Garmin [device model]" when any reading in the window came from Garmin.
      const garminData = await garminDataIn(db, userId, ["weight"], view.from ?? "1900-01-01", view.to);
      return {
        ...view,
        ...(garminData ? { garminData } : {}),
        preferredUnit: preferredWeightUnit(ctx.profile),
        ...(view.latest === null
          ? { note: "No weight readings in this window. Try a longer range, or log one with log_measurement." }
          : view.weeklyRateKg === null
            ? { rateNote: "Too few readings in the last three weeks for a weekly rate: it needs at least four days with a reading, ten or more days apart." }
            : {}),
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "get_active_energy",
    title: "Get active energy per day",
    description:
      "Returns the energy burned in exercise per local day (kcal) beside the part of it that counts against calorie intake (countedKcal = burnedKcal × the user's activity credit). " +
      "Each day uses one source so nothing is counted twice: a day total from a device when there is one (it already contains that day's workouts), otherwise entries logged with log_measurement (metric active_energy), otherwise the energy of the day's workouts. " +
      "Entries and workouts that were left out for that reason are shown under notAdded. Days without any figure are absent, never zero. The calorie target is never changed by activity. Defaults to the last 7 days.",
    access: "read",
    input: {
      date: localDate.optional().describe("One local date (YYYY-MM-DD). Give this, or from and to."),
      from: localDate.optional().describe("First local date to include (YYYY-MM-DD)."),
      to: localDate.optional().describe("Last local date to include (YYYY-MM-DD). Defaults to today in the user's time zone."),
    },
    run: async (input) => {
      if (input.date && (input.from || input.to)) throw new ToolError("Give either date, or from and to, not both.");
      const range = dateRange(ctx, input.date ?? input.from, input.date ?? input.to, 7, 92);
      const days = await getActiveEnergy(db, userId, range.from, range.to);
      return {
        ...range,
        activityCreditPercent: activityCreditOn(await getActivityCreditHistory(db, userId), ctx.today),
        days: days.map(({ entries, ...day }) => ({ ...day, ...(entries.length ? { entries: entries.map(({ note, ...entry }) => ({ ...entry, ...(note ? { note } : {}) })) } : {}) })),
        totals: days.length ? { daysWithData: days.length, burnedKcal: days.reduce((sum, day) => sum + day.burnedKcal, 0), countedKcal: days.reduce((sum, day) => sum + day.countedKcal, 0) } : null,
      };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_activity_credit",
    title: "Set the activity credit",
    description:
      "Sets what share of active energy (energy burned in exercise) counts against calorie intake, from 0 to 100 per cent. Without a setting it is 100. " +
      "The share applies from the given date on (today when left out); earlier days keep the share they had. It only changes how burned energy is set against intake; the calorie target stays as it is. Change it only when the user asks.",
    access: "write",
    destructive: true,
    input: {
      percent: z.number().int().min(0).max(100).describe("Whole per cent from 0 (activity does not count) to 100 (all of it counts)."),
      effectiveFrom: localDate.optional().describe("First local date the share applies to (YYYY-MM-DD). Defaults to today."),
    },
    run: async (input) => {
      const effectiveFrom = input.effectiveFrom ?? ctx.today;
      if (effectiveFrom > ctx.today) throw new ToolError(`effectiveFrom (${effectiveFrom}) is in the future; today is ${ctx.today} for the user.`);
      const history = await getActivityCreditHistory(db, userId);
      const previous = history.find((setting) => setting.effectiveFrom === effectiveFrom) ?? null;
      await saveActivityCredit(ctx, effectiveFrom, input.percent);
      const changeId = await audit(ctx, { tool: "set_activity_credit", entityType: "activity_credit", entityId: effectiveFrom, action: previous ? "update" : "create", before: previous, after: { effectiveFrom, percent: input.percent } });
      return { saved: true, changeId, percent: input.percent, effectiveFrom, previousPercent: activityCreditOn(history, effectiveFrom), note: "The calorie target is unchanged." };
    },
  });

  defineTool(server, ctx, z, {
    name: "set_preferences",
    title: "Set units, time zone and widgets",
    description:
      "Changes how the user wants values shown, and their time zone: the general unit system (metric or imperial), a separate unit for body weight (kg or lb) and for tape measurements (cm or in), and the IANA time zone used for \"today\" and for times given without an offset. " +
      "Also switches the in-chat widgets on or off (the cards and charts some assistants show with nutrition and weight results) and sets whether they open with their details shown. With widgets off the same tools return text and data only. A change to widgets shows in new conversations. " +
      "Give only what changes. Stored data is not converted or moved: units affect display only, and a new time zone applies to what is logged from now on. Change these only when the user asks; they can also edit them on their Supabody profile page.",
    access: "write",
    destructive: true,
    input: {
      unitSystem: unitSystemSchema.optional().describe("metric (km, kg, cm) or imperial (mi, lb, in)."),
      weightUnit: weightUnitSchema.nullable().optional().describe("Unit for body weight: kg or lb. null follows the unit system."),
      lengthUnit: lengthUnitSchema.nullable().optional().describe("Unit for tape measurements: cm or in. null follows the unit system."),
      timeZone: z.string().min(1).max(64).optional().describe("IANA time zone, e.g. Europe/Helsinki or America/New_York."),
      widgets: z.boolean().optional().describe("true to show in-chat widgets with results (the default), false for text and data only."),
      widgetsExpanded: z.boolean().optional().describe("true to open widgets with their details shown, false to open them folded (the default)."),
    },
    run: async (input) => {
      const { widgets, ...rest } = input;
      const changes = Object.fromEntries(Object.entries({ ...rest, widgetsEnabled: widgets }).filter(([, value]) => value !== undefined)) as PreferenceFields;
      if (Object.keys(changes).length === 0) throw new ToolError("Nothing to change. Give unitSystem, weightUnit, lengthUnit, timeZone, widgets or widgetsExpanded.");
      if (changes.timeZone !== undefined) {
        try {
          new Intl.DateTimeFormat("en", { timeZone: changes.timeZone });
        } catch {
          throw new ToolError(`"${changes.timeZone}" is not a time zone I know. Use an IANA name such as Europe/Helsinki or America/New_York.`);
        }
      }
      const current = await readProfile(db, userId);
      const before = Object.fromEntries(Object.keys(changes).map((key) => [key, current[key as keyof Profile]]));
      await saveProfileFields(ctx, changes);
      const changeId = await audit(ctx, { tool: "set_preferences", entityType: "preferences", entityId: userId, action: "update", before, after: changes });
      const profile = await readProfile(db, userId);
      return {
        saved: true, changeId, units: unitPreferences(profile), timeZone: profile.timeZone, today: localDateInZone(new Date(), profile.timeZone),
        widgets: { shown: profile.widgetsEnabled, openExpanded: profile.widgetsExpanded },
        ...(changes.widgetsEnabled !== undefined || changes.widgetsExpanded !== undefined ? { widgetsNote: "The assistant app reads which tools carry a widget when a conversation starts, so this shows in new conversations." } : {}),
      };
    },
  });
}

async function saveActivityCredit(ctx: ToolContext, effectiveFrom: string, percent: number): Promise<void> {
  await ctx.db
    .insert(activityCredit)
    .values({ userId: ctx.userId, effectiveFrom, percent })
    .onConflictDoUpdate({ target: [activityCredit.userId, activityCredit.effectiveFrom], set: { percent } });
}

type PreferenceFields = Partial<Pick<Profile, "unitSystem" | "weightUnit" | "lengthUnit" | "timeZone" | "widgetsEnabled" | "widgetsExpanded">>;

async function saveProfileFields(ctx: ToolContext, fields: PreferenceFields): Promise<void> {
  await ctx.db
    .insert(profiles)
    .values({ userId: ctx.userId, ...fields })
    .onConflictDoUpdate({ target: profiles.userId, set: { ...fields, updatedAt: new Date() } });
}

/** Undoes a change to the activity credit or to units and time zone. Returns false for other kinds of change. */
export async function revertBody(ctx: ToolContext, change: typeof auditLog.$inferSelect): Promise<boolean> {
  if (change.entityType === "activity_credit") {
    const before = change.before as { percent: number } | null;
    if (before) await saveActivityCredit(ctx, change.entityId, before.percent);
    else await ctx.db.delete(activityCredit).where(and(eq(activityCredit.userId, ctx.userId), eq(activityCredit.effectiveFrom, change.entityId)));
    return true;
  }
  if (change.entityType === "preferences") {
    await saveProfileFields(ctx, change.before as PreferenceFields);
    return true;
  }
  return false;
}
