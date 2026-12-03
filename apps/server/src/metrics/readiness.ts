import { addDays } from "../ingest/time.js";
import { type TrendOptions, trendOn } from "./trends.js";

/**
 * One plain daily answer to "how recovered is this person today?", built from
 * values Supabody already stores, each compared with the person's own recent
 * past rather than with population norms:
 *
 * - HRV (rMSSD) and resting heart rate: the last three days against the 28
 *   days before them. HRV below its usual range or resting heart rate above it
 *   is a sign of incomplete recovery; both together is a strong one.
 * - Last night's sleep against the usual range of the nights before.
 * - Form (fitness minus fatigue): below -30 fatigue is well above fitness.
 * - What the user told their assistant today: illness or injury, soreness,
 *   stress, sleep quality, mood and motivation, and how yesterday's workout felt.
 *
 * It describes recovery for training purposes only, never health.
 */
export type ReadinessStatus = "ready" | "normal" | "take_it_easy" | "not_enough_data";

export interface ReadinessInputs {
  hrv: ReadonlyMap<string, number>;
  restingHr: ReadonlyMap<string, number>;
  /** Seconds asleep per night, keyed by the date the night ended. */
  sleep: ReadonlyMap<string, number>;
  /** Form (TSB) per day. */
  form: ReadonlyMap<string, number>;
  /** Scores the user gave per day (wellbeing metric codes, see WELLBEING_SCALES). */
  feelings?: Readonly<Record<string, ReadonlyMap<string, number>>>;
  /** The lowest "feel" (1–5) of the workouts on each day. */
  workoutFeel?: ReadonlyMap<string, number>;
}

export interface SignalReading {
  value: number | null;
  usualLow: number | null;
  usualHigh: number | null;
  status: "within_usual_range" | "above_usual_range" | "below_usual_range" | "not_enough_data";
}

export interface Readiness {
  date: string;
  status: ReadinessStatus;
  /** At most three short, plain reasons, most important first. */
  reasons: string[];
  signals: { hrv: SignalReading; restingHr: SignalReading; sleep: SignalReading; form: number | null };
}

/** Recent = the last three days (two needed); baseline = the 28 days before (ten needed). */
const RECOVERY_WINDOW: TrendOptions = { recentDays: 3, baselineDays: 28, minRecent: 2, minBaseline: 10 };
/** Last night alone against the nights before. */
const SLEEP_WINDOW: TrendOptions = { recentDays: 1, baselineDays: 28, minRecent: 1, minBaseline: 10 };
const VERY_TIRED_FORM = -30;
const FRESH_FORM = -10;

const round = (value: number | null, digits: number) => (value === null ? null : Number(value.toFixed(digits)));

function reading(values: ReadonlyMap<string, number>, date: string, window: TrendOptions, digits: number): SignalReading {
  const trend = trendOn(values, date, window);
  return { value: round(trend.recentAvg, digits), usualLow: round(trend.usualLow, digits), usualHigh: round(trend.usualHigh, digits), status: trend.status };
}

const hours = (seconds: number | null) => (seconds === null ? "" : ` (${(seconds / 3600).toFixed(1)} h)`);

export function readinessOn(inputs: ReadinessInputs, date: string): Readiness {
  const hrv = reading(inputs.hrv, date, RECOVERY_WINDOW, 1);
  const restingHr = reading(inputs.restingHr, date, RECOVERY_WINDOW, 1);
  const sleep = reading(inputs.sleep, date, SLEEP_WINDOW, 0);
  // Form at the start of the day; a day without a load row yet (e.g. today before the job ran) uses the day before.
  const form = inputs.form.get(date) ?? inputs.form.get(addDays(date, -1)) ?? null;

  const concerns: string[] = [];
  let strong = false;
  const said = (code: string) => inputs.feelings?.[code]?.get(date);
  // An illness or injury reported yesterday still counts today unless today's answer replaces it.
  const illness = said("illness_or_injury") ?? inputs.feelings?.illness_or_injury?.get(addDays(date, -1));
  if (illness !== undefined && illness >= 2) {
    strong = true;
    concerns.push("You said you are ill or injured enough to change training.");
  } else if (illness === 1) {
    concerns.push("You mentioned a minor niggle or cold.");
  }
  const hrvLow = hrv.status === "below_usual_range";
  const restingHigh = restingHr.status === "above_usual_range";
  if (hrvLow && restingHigh) {
    strong = true;
    concerns.push("HRV is below and resting heart rate above your usual range over the last few days.");
  } else if (hrvLow) {
    concerns.push("HRV is below your usual range over the last few days.");
  } else if (restingHigh) {
    concerns.push("Resting heart rate is above your usual range over the last few days.");
  }
  if (form !== null && form < VERY_TIRED_FORM) {
    strong = true;
    concerns.push(`Form is ${Math.round(form)}: fatigue from recent training is well above fitness.`);
  }
  if (sleep.status === "below_usual_range") concerns.push(`Last night's sleep was shorter than usual${hours(sleep.value)}.`);
  const soreness = said("soreness");
  if (soreness !== undefined && soreness >= 4) concerns.push("You reported being very sore.");
  const stress = said("perceived_stress");
  if (stress !== undefined && stress >= 4) concerns.push("You reported feeling stressed.");
  const sleepQuality = said("sleep_quality");
  if (sleepQuality !== undefined && sleepQuality <= 2) concerns.push("You rated last night's sleep as poor.");
  const mood = said("mood");
  const motivation = said("motivation");
  if ((mood !== undefined && mood <= 2) || (motivation !== undefined && motivation <= 2)) concerns.push("Your mood or motivation is low today.");
  const lastFeel = inputs.workoutFeel?.get(addDays(date, -1));
  if (lastFeel !== undefined && lastFeel <= 2) concerns.push("Yesterday's workout felt poor.");

  const answered = Object.values(inputs.feelings ?? {}).filter((values) => values.has(date)).length;
  const known = [hrv, restingHr, sleep].filter((signal) => signal.status !== "not_enough_data").length + answered;
  let status: ReadinessStatus;
  const reasons = [...concerns];
  if (known === 0 && form === null) {
    status = "not_enough_data";
    reasons.push("Not enough recent HRV, resting heart rate, sleep or training data to compare with the usual range.");
  } else if (strong || concerns.length >= 2) {
    status = "take_it_easy";
  } else if (concerns.length === 1) {
    status = "normal";
  } else if (known > 0 && (form === null || form >= FRESH_FORM)) {
    status = "ready";
    reasons.push(known === answered ? "Nothing you reported today points to poor recovery." : "Recovery values are within or better than your usual range.");
    if (form !== null) reasons.push(`Form is ${Math.round(form)}: you are not carrying much fatigue.`);
  } else {
    status = "normal";
    reasons.push(form !== null && form < FRESH_FORM ? `Recovery values look usual; form is ${Math.round(form)} from recent training.` : "Only training load is known; no recovery values to compare.");
  }
  return { date, status, reasons: reasons.slice(0, 3), signals: { hrv, restingHr, sleep, form: round(form, 1) } };
}
