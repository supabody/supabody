import type { HeadlineNutrient } from "@supabody/shared";
import { z } from "zod";
import { addDays, localDateInZone, parseUserTime } from "../../ingest/time.js";
import type { NutritionDay } from "../../read/nutrition.js";
import { isCalendarDate } from "./map.js";

/**
 * Nutrition totals for the Shortcut to write into Apple Health: the pure rules.
 *
 * Apple Health can be added to but a value in it cannot be lowered from outside. So only
 * days that are over are offered, each as one entry, and Supabody remembers what the
 * Shortcut confirmed. A day that grows later gets a top-up entry with the difference; a
 * day that shrinks gets a notice telling the user how to correct it by hand.
 */

/** A day is over at this local hour of the next day; late-night entries still belong to it. */
export const CLOSE_HOUR = 5;
/** Closed days looked at per run, the latest closed day included. */
export const OFFER_WINDOW_DAYS = 7;
/** Days a record of what was sent is kept: one more than the window. */
export const SENT_RETENTION_DAYS = 8;
/** Most days of the past a user can ask to be sent when switching this on. */
export const MAX_BACKFILL_DAYS = 7;
/** A run holds the right to fetch for this long, so two runs never write the same day twice. */
export const LEASE_SECONDS = 120;
/** Top-ups per day. Each entry has its own minute (12:00, 12:01 … 12:09), so there are nine. */
export const MAX_TOP_UPS = 9;
/** An entry offered this often without being confirmed is no longer offered to automatic runs. */
export const STUCK_AFTER_OFFERS = 3;
export const MAX_ACK_ENTRIES = 20;
/** A rise this large after a day was sent looks like a logging mistake and is not added automatically. */
const JUMP_FACTOR = 1.5;
const JUMP_MIN_KCAL = 800;

interface NutritionField {
  /** Key in an entry's values; the unit is part of the name. */
  key: string;
  /** Where the total comes from in a NutritionDay. */
  from: HeadlineNutrient | "water";
  decimals: 0 | 1;
  /** A change smaller than this is not worth an entry or a notice. */
  threshold: number;
  /** Largest value a confirmation may carry. */
  max: number;
  /** How the Health app names the type, and the unit the Shortcut logs it in. */
  healthType: string;
  unit: string;
}

/** Alcohol is deliberately absent: Apple Health records only a number of drinks, not grams. */
export const NUTRITION_FIELDS = [
  { key: "energy_kcal", from: "energyKcal", decimals: 0, threshold: 20, max: 50_000, healthType: "Dietary Energy", unit: "kcal" },
  { key: "protein_g", from: "proteinG", decimals: 1, threshold: 2, max: 10_000, healthType: "Protein", unit: "g" },
  { key: "carbohydrates_g", from: "carbsG", decimals: 1, threshold: 2, max: 10_000, healthType: "Carbohydrates", unit: "g" },
  { key: "fat_g", from: "fatG", decimals: 1, threshold: 2, max: 10_000, healthType: "Total Fat", unit: "g" },
  { key: "fiber_g", from: "fibreG", decimals: 1, threshold: 2, max: 10_000, healthType: "Fiber", unit: "g" },
  { key: "caffeine_mg", from: "caffeineMg", decimals: 0, threshold: 10, max: 100_000, healthType: "Caffeine", unit: "mg" },
  { key: "water_ml", from: "water", decimals: 0, threshold: 100, max: 100_000, healthType: "Water", unit: "mL" },
] as const satisfies readonly NutritionField[];

export type NutritionKey = (typeof NUTRITION_FIELDS)[number]["key"];
/** A missing key means nothing was recorded for it. It is never sent and never treated as zero. */
export type DayValues = Partial<Record<NutritionKey, number>>;

const fieldOf = (key: NutritionKey) => NUTRITION_FIELDS.find((field) => field.key === key)!;
const isKey = (key: string): key is NutritionKey => NUTRITION_FIELDS.some((field) => field.key === key);
const round = (key: NutritionKey, value: number) => {
  const rounded = Number(value.toFixed(fieldOf(key).decimals));
  return rounded === 0 ? 0 : rounded;
};

/** The fields a connection sends: water only when the user asked for it. */
export function enabledFields(includeWater: boolean): NutritionKey[] {
  return NUTRITION_FIELDS.filter((field) => field.from !== "water" || includeWater).map((field) => field.key);
}

/** A day's totals in the Shortcut's keys. Nutrients nothing was recorded for are left out; a recorded zero stays. */
export function dayValues(day: NutritionDay | undefined, fields: readonly NutritionKey[]): DayValues {
  const values: DayValues = {};
  if (!day) return values;
  for (const key of fields) {
    const field = fieldOf(key);
    const total = field.from === "water" ? day.waterMl : day.totals[field.from];
    if (total !== null) values[key] = round(key, total);
  }
  return values;
}

/** The instant a local day is over: 05:00 on the next day in that zone, also across a clock change. */
export function closeInstant(date: string, timeZone: string): Date {
  return parseUserTime(`${addDays(date, 1)}T${String(CLOSE_HOUR).padStart(2, "0")}:00`, timeZone)!.instant;
}

/** The latest day that is over. */
export function lastClosedDate(now: Date, timeZone: string): string {
  const yesterday = addDays(localDateInZone(now, timeZone), -1);
  return closeInstant(yesterday, timeZone) <= now ? yesterday : addDays(yesterday, -1);
}

/** The days a run looks at: the last seven closed days, never before the day sending was switched on for. */
export function offerWindow(now: Date, timeZone: string, firstDate: string): { dates: string[]; to: string; nextDayReadyAt: Date } {
  const to = lastClosedDate(now, timeZone);
  const earliest = addDays(to, -(OFFER_WINDOW_DAYS - 1));
  const dates: string[] = [];
  for (let date = firstDate > earliest ? firstDate : earliest; date <= to; date = addDays(date, 1)) dates.push(date);
  return { dates, to, nextDayReadyAt: closeInstant(addDays(to, 1), timeZone) };
}

/** The days a confirmation may name: the window plus the day that left it when the clock passed 05:00 mid-run. */
export function ackRange(now: Date, timeZone: string, firstDate: string): { from: string; to: string } | null {
  const to = lastClosedDate(now, timeZone);
  const earliest = addDays(to, -OFFER_WINDOW_DAYS);
  const from = firstDate > earliest ? firstDate : earliest;
  return from <= to ? { from, to } : null;
}

/** What is remembered about one day. */
export interface SentDay {
  date: string;
  /** What Apple Health holds from Supabody; null until the first entry is confirmed. */
  sent: DayValues | null;
  topUps: number;
  offers: number;
  notified: Record<string, string | number | boolean>;
  firstSentAt: Date | null;
  lastSentAt: Date | null;
}

export interface Entry {
  /** "<date>:i" for a day's first entry, "<date>:t<n>" for its n-th top-up. */
  entry_id: string;
  date: string;
  kind: "initial" | "topup";
  /** Local time to log the samples at. Each entry has its own minute, so it can be found again in Health. */
  sample_local: string;
  values: DayValues;
  /** Nutrients some of the day's foods have no figure for: their totals are a lower bound. */
  incomplete?: NutritionKey[];
}

const entryFor = (date: string, topUp: number, values: DayValues): Entry => ({
  entry_id: topUp ? `${date}:t${topUp}` : `${date}:i`,
  date,
  kind: topUp ? "topup" : "initial",
  sample_local: `${date} 12:0${topUp}:00`,
  values,
});

export function parseEntryId(id: string): { date: string; topUp: number } | null {
  const match = /^(\d{4}-\d{2}-\d{2}):(?:i|t([1-9]))$/.exec(id);
  return match && isCalendarDate(match[1]!) ? { date: match[1]!, topUp: match[2] ? Number(match[2]) : 0 } : null;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDate = (date: string) => `${Number(date.slice(8))} ${MONTHS[Number(date.slice(5, 7)) - 1]}`;
const amount = (key: NutritionKey, value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: fieldOf(key).decimals })} ${fieldOf(key).unit} ${fieldOf(key).healthType}`;
const list = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`);

export interface OfferPlan {
  entries: Entry[];
  /** Sentences for the Shortcut to show as they are. */
  notices: string[];
  /** Days whose record changed (offer counts, notices shown). What was sent changes only on confirmation. */
  updates: SentDay[];
  /** The latest date up to which every day is in Apple Health or had nothing to send; null when unknown. */
  sentThrough: string | null;
}

/**
 * Decides what one run is offered, day by day:
 * - nothing confirmed yet: one entry with every recorded total (a day with nothing gets none);
 * - confirmed, and a total rose by its threshold or more: a top-up with the differences;
 * - a total fell by its threshold or more: a notice, once for each new value;
 * - a rise that looks like a mistake, or a tenth top-up: a notice instead of an entry;
 * - an entry offered three times without confirmation: one notice, then silence, until the
 *   user runs the Shortcut by hand (`manual`), which offers it afresh.
 */
export function planOffers(input: { dates: readonly string[]; totals: ReadonlyMap<string, NutritionDay>; ledger: readonly SentDay[]; fields: readonly NutritionKey[]; manual?: boolean }): OfferPlan {
  const known = new Map(input.ledger.map((row) => [row.date, row]));
  const plan: OfferPlan = { entries: [], notices: [], updates: [], sentThrough: null };
  const stuck: string[] = [];
  let firstOpen: string | null = null;

  for (const date of input.dates) {
    const before = known.get(date);
    const row: SentDay = before ? { ...before, sent: before.sent && { ...before.sent }, notified: { ...before.notified } } : { date, sent: null, topUps: 0, offers: 0, notified: {}, firstSentAt: null, lastSentAt: null };
    const day = input.totals.get(date);
    const current = dayValues(day, input.fields);
    let changed = false;
    let open = false;

    const offer = (entry: Entry) => {
      open = true;
      if (input.manual && row.offers >= STUCK_AFTER_OFFERS) {
        row.offers = 0;
        delete row.notified.stuck;
      }
      if (row.offers >= STUCK_AFTER_OFFERS) {
        if (row.notified.stuck === entry.entry_id) return;
        row.notified.stuck = entry.entry_id;
        stuck.push(date);
      } else {
        row.offers += 1;
        const incomplete = input.fields.filter((key) => key in entry.values && fieldOf(key).from !== "water" && day?.incomplete.includes(fieldOf(key).from as HeadlineNutrient));
        plan.entries.push(incomplete.length ? { ...entry, incomplete } : entry);
      }
      changed = true;
    };

    if (row.sent === null) {
      if (Object.keys(current).length > 0) offer(entryFor(date, 0, current));
    } else {
      const sent = row.sent;
      const rises: DayValues = {};
      const falls: NutritionKey[] = [];
      for (const key of input.fields) {
        const now = current[key] ?? 0;
        const difference = round(key, now - (sent[key] ?? 0));
        const mark = `down:${key}`;
        if (-difference >= fieldOf(key).threshold) {
          if (row.notified[mark] !== now) {
            row.notified[mark] = now;
            falls.push(key);
            changed = true;
          }
          continue;
        }
        if (difference >= fieldOf(key).threshold) rises[key] = difference;
        // No longer lower: forget the notice, so a later fall to the same value is announced again.
        if (mark in row.notified) {
          delete row.notified[mark];
          changed = true;
        }
      }
      if (falls.length) {
        const times = row.topUps ? `12:00 to 12:0${row.topUps}` : "12:00";
        plan.notices.push(
          `${shortDate(date)} is now lower in Supabody than in Apple Health (${list(falls.map((key) => amount(key, round(key, (sent[key] ?? 0) - (current[key] ?? 0)))))} less). Health cannot lower a value. To correct it, open Health, Browse, Nutrition, ${list(falls.map((key) => fieldOf(key).healthType))}, Show All Data, delete the ${shortDate(date)} entries from Shortcuts (${times}) and enter the new total by hand: ${list(falls.map((key) => amount(key, current[key] ?? 0)))}.`,
        );
      }
      if (Object.keys(rises).length) {
        const energyNow = current.energy_kcal ?? 0;
        const energySent = sent.energy_kcal ?? 0;
        if (input.fields.includes("energy_kcal") && energyNow > JUMP_FACTOR * energySent && energyNow - energySent > JUMP_MIN_KCAL) {
          open = true;
          if (row.notified.jump !== energyNow) {
            row.notified.jump = energyNow;
            changed = true;
            plan.notices.push(`${shortDate(date)} rose by ${amount("energy_kcal", round("energy_kcal", energyNow - energySent))} after it was sent to Apple Health. That is a large change, so it was not added. If it is right, enter the difference in Health by hand.`);
          }
        } else if (row.topUps >= MAX_TOP_UPS) {
          open = true;
          if (row.notified.cap !== true) {
            row.notified.cap = true;
            changed = true;
            plan.notices.push(`${shortDate(date)} changed again after ${MAX_TOP_UPS} updates to Apple Health. Further changes to that day are not sent; enter them in Health by hand.`);
          }
        } else {
          offer(entryFor(date, row.topUps + 1, rises));
        }
      }
    }
    if (changed) plan.updates.push(row);
    if (open && firstOpen === null) firstOpen = date;
  }

  if (stuck.length) {
    plan.notices.push(`${list(stuck.map(shortDate))} did not reach Apple Health after ${STUCK_AFTER_OFFERS} tries. Check that Shortcuts may write every nutrition type (Health, Sharing, Apps, Shortcuts), then run the shortcut by hand.`);
  }
  if (input.dates.length) {
    const before = firstOpen === null ? input.dates.at(-1)! : addDays(firstOpen, -1);
    plan.sentThrough = before >= input.dates[0]! ? before : null;
  }
  return plan;
}

const ackEntrySchema = z
  .object({
    entry_id: z.string().max(20),
    date: z.string().max(10),
    // The Shortcut echoes the entry as it got it; only these three fields matter.
    values: z.record(z.string().max(30), z.number()),
  })
  .refine((entry) => parseEntryId(entry.entry_id)?.date === entry.date, "must be an entry from the last fetch, unchanged");

export const ackBodySchema = z.object({
  entries: z.array(ackEntrySchema).max(MAX_ACK_ENTRIES, `must hold at most ${MAX_ACK_ENTRIES} entries`).default([]),
  done: z.boolean().default(false),
  /** The lease the fetch returned; with `done` it ends that run. */
  lease_until: z.iso.datetime({ offset: true }).nullish(),
});
export type AckBody = z.infer<typeof ackBodySchema>;
export type AckEntry = AckBody["entries"][number];

/** The values of a confirmation that this connection sends and that are plausible; null when any is not. */
export function ackValues(entry: AckEntry, fields: readonly NutritionKey[]): DayValues | null {
  const values: DayValues = {};
  for (const [key, value] of Object.entries(entry.values)) {
    if (!isKey(key) || !fields.includes(key) || !Number.isFinite(value) || value < 0 || value > fieldOf(key).max) return null;
    values[key] = round(key, value);
  }
  return Object.keys(values).length ? values : null;
}

/**
 * Records one confirmed entry. Safe to repeat: a first entry counts only while nothing is
 * recorded for the day, top-up n only when n is the next one. Returns the new record, or
 * null when the confirmation changes nothing. What is recorded is what the phone says it
 * logged, not a fresh calculation.
 */
export function applyAck(row: SentDay | undefined, entryId: string, values: DayValues, now: Date): SentDay | null {
  const parsed = parseEntryId(entryId);
  // A day that was never offered has no record, and a confirmation cannot create one.
  if (!parsed || !row || row.date !== parsed.date) return null;
  if (parsed.topUp === 0) return row.sent === null ? { ...row, sent: values, offers: 0, firstSentAt: now, lastSentAt: now } : null;
  if (row.sent === null || parsed.topUp !== row.topUps + 1) return null;
  const sent = { ...row.sent };
  for (const [key, value] of Object.entries(values) as Array<[NutritionKey, number]>) sent[key] = round(key, (sent[key] ?? 0) + value);
  return { ...row, sent, topUps: parsed.topUp, offers: 0, lastSentAt: now };
}
