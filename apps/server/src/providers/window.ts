import { addDays } from "../ingest/time.js";
import type { SyncSession } from "./types.js";

export interface DateWindow {
  /** Local dates, inclusive. */
  from: string;
  to: string;
}

/**
 * Decides which date ranges a pull covers. Every pass re-reads the last few days
 * (providers revise recent data), and walks one chunk further back into history
 * until `historyDays` before the connection was made. Newest data comes first so
 * the user sees something useful straight away.
 */
export function planWindows(session: SyncSession, options: { historyDays: number; chunkDays: number; recentDays: number }): { windows: DateWindow[]; more: boolean } {
  const state = session.state as { cursor?: string; floor?: string };
  state.floor ??= addDays(session.connectedOn, -options.historyDays);
  const windows: DateWindow[] = [];
  if (!state.cursor) {
    const from = addDays(session.today, -(options.chunkDays - 1));
    windows.push({ from, to: session.today });
    state.cursor = from;
  } else {
    const recentFrom = addDays(session.today, -(options.recentDays - 1));
    // After a long pause the gap since the last pass is larger than the usual look-back.
    const lastRun = (session.state as { lastRunOn?: string }).lastRunOn;
    windows.push({ from: lastRun && lastRun < recentFrom ? (lastRun > state.cursor ? lastRun : state.cursor) : recentFrom, to: session.today });
    if (state.cursor > state.floor) {
      const to = addDays(state.cursor, -1);
      const candidate = addDays(state.cursor, -options.chunkDays);
      const from = candidate > state.floor ? candidate : state.floor;
      windows.push({ from, to });
      state.cursor = from;
    }
  }
  (session.state as { lastRunOn?: string }).lastRunOn = session.today;
  return { windows, more: state.cursor > state.floor };
}

/** Splits a window into pieces no longer than `maxDays`, for endpoints with a range limit. */
export function splitWindow(window: DateWindow, maxDays: number): DateWindow[] {
  const pieces: DateWindow[] = [];
  let from = window.from;
  while (from <= window.to) {
    const end = addDays(from, maxDays - 1);
    pieces.push({ from, to: end < window.to ? end : window.to });
    from = addDays(end, 1);
  }
  return pieces;
}
