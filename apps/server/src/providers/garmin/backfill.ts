import type { ConsentCategory } from "@supabody/shared";
import { addDays } from "../../ingest/time.js";
import { ProviderError } from "../http.js";
import type { BackfillState, BackfillStep, SyncSession } from "../types.js";
import { splitWindow } from "../window.js";

/**
 * Garmin partner mode: asking for history. Garmin pushes only new data; older data has
 * to be requested per user, time range and data type, and then arrives through the
 * normal push webhooks. A range may cover 30 days at most, a repeated request is
 * answered 409, and the user must have allowed historical data on Garmin's screen.
 */

/** Longest range Garmin accepts in one request. */
const MAX_DAYS = 30;
/** Pause between two ranges of the same user. */
const PAUSE_SECONDS = 60;
const RETRY_SECONDS = 900;
const MAX_ATTEMPTS = 5;
/** How often one range may be put off because Garmin limits requests (waits are 1 to 60 minutes each). */
const MAX_DEFERRALS = 24;

export const HISTORY_PERMISSION = "HISTORICAL_DATA_EXPORT";

export const NO_HISTORY_TEXT =
  "Garmin was not asked for past data, because sharing historical data is switched off for this connection. To import past data, connect Garmin again and allow historical data there.";

/** The data types asked for: those Supabody maps, each with the Garmin permission and the storage consent it needs. */
const TYPES: Array<{ type: string; permission: string; consent: ConsentCategory }> = [
  { type: "activities", permission: "ACTIVITY_EXPORT", consent: "activity" },
  { type: "dailies", permission: "HEALTH_EXPORT", consent: "health_metrics" },
  { type: "sleeps", permission: "HEALTH_EXPORT", consent: "sleep" },
  { type: "hrv", permission: "HEALTH_EXPORT", consent: "health_metrics" },
  { type: "bodyComps", permission: "HEALTH_EXPORT", consent: "body" },
  { type: "userMetrics", permission: "HEALTH_EXPORT", consent: "health_metrics" },
  { type: "pulseOx", permission: "HEALTH_EXPORT", consent: "health_metrics" },
  { type: "respiration", permission: "HEALTH_EXPORT", consent: "health_metrics" },
  { type: "mct", permission: "HEALTH_EXPORT", consent: "reproductive_health" },
];

const utcDay = (instant: Date) => instant.toISOString().slice(0, 10);

/**
 * Decides which ranges to ask for. First connection: `depthDays` back from today.
 * Reconnection (an earlier plan exists): only from the day before data last arrived.
 * Returns null when history requests are switched off.
 */
export function planBackfill(options: { depthDays: number; permissions: string[]; previous: BackfillState | null; lastDataAt: Date | null; now: Date }): { state: BackfillState; skipped?: string } | null {
  const { depthDays, permissions, previous, lastDataAt, now } = options;
  if (depthDays <= 0) return null;
  if (!permissions.includes(HISTORY_PERMISSION)) {
    return { state: { from: previous?.from ?? null, to: previous?.to ?? null, pending: [], blocked: [] }, skipped: NO_HISTORY_TEXT };
  }
  const today = utcDay(now);
  const floor = addDays(today, -(depthDays - 1));
  let from = floor;
  if (previous?.to) {
    const since = lastDataAt ? addDays(utcDay(lastDataAt), -1) : previous.to;
    if (since > from) from = since;
  }
  const fresh = splitWindow({ from, to: today }, MAX_DAYS).reverse().map((window) => ({ ...window, done: [] as string[] }));
  // Older ranges an interrupted earlier plan never got to are still wanted.
  const unfinished = (previous?.pending ?? []).filter((window) => window.to < from && window.to >= floor).map((window) => ({ from: window.from > floor ? window.from : floor, to: window.to, done: window.done }));
  return { state: { from: previous?.from && previous.from < from ? previous.from : from, to: today, pending: [...fresh, ...unfinished], blocked: [] } };
}

/**
 * Sends the requests for the newest range still waiting: one per data type, spaced
 * `paceMs` apart. `request` performs one authorised GET against Garmin and throws
 * ProviderError on a refusal.
 */
export async function stepBackfill(session: SyncSession, state: BackfillState, options: { request: (path: string) => Promise<unknown>; paceMs: number; now: Date }): Promise<BackfillStep> {
  const window = state.pending[0];
  if (!window) return { outcome: "skipped", message: "No history requests are waiting." };
  const start = Date.parse(`${window.from}T00:00:00Z`) / 1000;
  const end = Math.min(Date.parse(`${addDays(window.to, 1)}T00:00:00Z`) / 1000, Math.floor(options.now.getTime() / 1000));
  const permissions = session.scopes === null ? null : session.scopes.split(",");
  const asked: string[] = [];
  const refused: string[] = [];
  const range = `${window.from} to ${window.to}`;

  for (const { type, permission, consent } of TYPES) {
    if (window.done.includes(type) || state.blocked.includes(type)) continue;
    // Not asked for at all: data the user does not let Supabody store, or did not share with it at Garmin.
    if (!session.allows(consent) || (permissions && !permissions.includes(permission))) continue;
    await new Promise((resolve) => setTimeout(resolve, options.paceMs));
    try {
      await options.request(`/wellness-api/rest/backfill/${type}?summaryStartTimeInSeconds=${start}&summaryEndTimeInSeconds=${end}`);
      window.done.push(type);
      asked.push(type);
    } catch (error) {
      if (!(error instanceof ProviderError) || error.kind === "credentials") throw error;
      if (error.status === 409) {
        // Garmin already has this request (an earlier connection, or a retry): its data is on the way or was delivered.
        window.done.push(type);
      } else if (error.status === 412) {
        state.pending = [];
        return { outcome: "skipped", message: NO_HISTORY_TEXT };
      } else if (error.kind === "rate_limited") {
        window.deferrals = (window.deferrals ?? 0) + 1;
        if (window.deferrals >= MAX_DEFERRALS) {
          // Limited for a day or more: stop asking rather than try for ever. A later reconnect plans this range again.
          state.pending.shift();
          return { outcome: "failed", message: `Garmin kept limiting requests, so the history from ${range} was given up.`, ...(state.pending.length ? { nextInSeconds: RETRY_SECONDS } : {}) };
        }
        return {
          outcome: asked.length ? "success" : "skipped",
          message: `Garmin is limiting requests. The history from ${range} will be asked for later.`,
          nextInSeconds: Math.min(Math.max(error.retryAfterSeconds ?? RETRY_SECONDS, PAUSE_SECONDS), 3600),
        };
      } else if (error.kind === "unavailable") {
        window.attempts = (window.attempts ?? 0) + 1;
        if (window.attempts < MAX_ATTEMPTS) return { outcome: "failed", message: `Garmin could not be reached to ask for the history from ${range}. It will be tried again.`, nextInSeconds: RETRY_SECONDS };
        state.pending.shift();
        return { outcome: "failed", message: `Garmin could not be reached to ask for the history from ${range}. This range was given up.`, ...(state.pending.length ? { nextInSeconds: PAUSE_SECONDS } : {}) };
      } else {
        // 400, 403 and the like: Garmin does not hand out this type that far back, or not for this user. Older ranges would fare no better.
        state.blocked.push(type);
        refused.push(type);
      }
    }
  }

  state.pending.shift();
  if (TYPES.every(({ type }) => state.blocked.includes(type))) state.pending = [];
  const next = state.pending.length ? { nextInSeconds: PAUSE_SECONDS } : {};
  const refusal = refused.length ? ` Garmin refused: ${refused.join(", ")}.` : "";
  if (!asked.length) return { outcome: "skipped", message: `Nothing new to ask Garmin for from ${range}.${refusal}`, ...next };
  return { outcome: "success", message: `Asked Garmin for the history from ${range} (${asked.join(", ")}). Garmin sends it over the next minutes.${refusal}`, ...next };
}
