import type { ConsentCategory, WorkoutBlock, WorkoutThresholds } from "@supabody/shared";
import type { Config } from "../config.js";
import type { CanonicalBatch, CanonicalWorkout } from "../ingest/canonical.js";
import type { IngestResult } from "../ingest/writer.js";
import type { Http } from "./http.js";

export type ProviderId = "garmin" | "intervals_icu" | "apple_health";
export type CredentialMode = "partner" | "personal";

/** One way a user can connect a provider on this instance. */
export interface ConnectMethod {
  mode: CredentialMode;
  /** sync_token: the user creates a token here and puts it into their own device (see providers/apple-health). */
  kind: "api_key" | "oauth" | "sync_token";
  /** For api_key: what the user has to paste. */
  fields?: Array<{ name: string; label: string; help?: string; secret: boolean }>;
  /** Where the user gets the key. */
  helpUrl?: string;
}

export interface NewConnection {
  credentials: unknown;
  externalUserId: string | null;
  scopes?: string | null;
}

/** What an adapter gets to work with while syncing one connection. */
export interface SyncSession {
  mode: CredentialMode;
  http: Http;
  /** Decrypted credentials. Replace through saveCredentials, never by mutation alone. */
  credentials: unknown;
  externalUserId: string | null;
  /** What the user allowed at the provider (comma-separated), as last recorded. Replace through saveScopes. */
  scopes: string | null;
  saveScopes(scopes: string | null): Promise<void>;
  /** Whether the user lets Supabody store this category. Sensitive categories are not even fetched without it. */
  allows(category: ConsentCategory): boolean;
  /** Plans history requests for this connection in the background (adapters with `backfill`). */
  requestBackfill(): Promise<void>;
  /** Adapter-owned sync position; changes are saved when the sync ends. */
  state: Record<string, unknown>;
  /** Today in the user's time zone (YYYY-MM-DD). */
  today: string;
  timeZone: string;
  connectedOn: string;
  saveCredentials(credentials: unknown): Promise<void>;
  /**
   * Refreshes an expiring token safely when several workers run: takes a lock on the
   * connection, re-reads the stored credentials and calls `refresh` only if `isFresh`
   * still says no. Returns the credentials to use.
   */
  refreshCredentials<T>(isFresh: (credentials: T) => boolean, refresh: (credentials: T) => Promise<T>): Promise<T>;
  /** Keeps the provider's original response so data can be re-mapped later. Returns false when this exact payload was seen before. */
  storeRaw(kind: string, payload: unknown): Promise<boolean>;
  /** Parses an activity file (FIT, GPX, TCX; zipped or gzipped) fetched from the provider, keeping the original. */
  parseActivityFile(file: Buffer, origin: { externalId: string; name?: string | null }): Promise<CanonicalWorkout[]>;
  /** Which of these provider activity ids are already stored. */
  knownWorkouts(externalIds: string[]): Promise<Set<string>>;
  ingest(batch: CanonicalBatch): Promise<IngestResult>;
}

export interface SyncOutcome {
  /** True when older history is still to be fetched; the runner schedules another pass. */
  more: boolean;
}

/**
 * Where a connection's history requests stand, for providers that deliver history
 * only when asked (Garmin partner mode). Days are UTC dates, inclusive.
 */
export interface BackfillState {
  /** Oldest and newest day planned so far; null until a plan was made. */
  from: string | null;
  to: string | null;
  /** Ranges still to request, newest first, with the data types already requested for each. */
  pending: Array<{ from: string; to: string; done: string[]; attempts?: number; deferrals?: number }>;
  /** Data types the provider refused; not asked again until the next plan. */
  blocked: string[];
}

export interface BackfillStep {
  /** Shown in the connection's history. */
  message: string;
  /** skipped = nothing was asked for, for the reason in `message`. */
  outcome: "success" | "skipped" | "failed";
  /** Seconds to wait before the next step; absent when nothing is left to do. */
  nextInSeconds?: number;
}

export interface ProviderAdapter {
  id: ProviderId;
  name: string;
  description: string;
  /** Ways to connect on this instance; empty when nothing is configured. */
  methods(config: Config): ConnectMethod[];
  /** Checks pasted personal credentials against the provider. Throws ProviderError("credentials") when they do not work. */
  connectPersonal?(fields: Record<string, string>, http: Http, config: Config): Promise<NewConnection>;
  oauth?: {
    authorizeUrl(config: Config, request: { state: string; redirectUri: string; codeChallenge: string }): string;
    exchange(config: Config, http: Http, request: { code: string; redirectUri: string; codeVerifier: string }): Promise<NewConnection>;
  };
  /** Whether a connection in this mode needs to be polled (false when the provider pushes everything). */
  polls(mode: CredentialMode): boolean;
  /** Pulls new data. Called on connect, on a schedule for polled connections and on request. */
  sync(session: SyncSession, config: Config): Promise<SyncOutcome>;
  /** Handles one stored push payload addressed to this connection. */
  handlePush?(session: SyncSession, config: Config, push: { kind: string; items: unknown[] }): Promise<void | string>;
  /**
   * Every kind of raw payload this adapter stores (`storeRaw`, pushes, activity files), with the
   * consent categories its content can hold; an empty list means no health data (sign-up and
   * permission notices). A push is kept only if its kind is listed here and the user allows at
   * least one of its categories; anything else is dropped on arrival, unstored. Withdrawing a
   * category deletes the stored payloads of every kind that can hold it.
   */
  rawKinds: Readonly<Record<string, readonly ConsentCategory[]>>;
  /**
   * History requests whose results arrive later by push. `plan` decides the ranges after a
   * connect (the whole depth) or reconnect (only the gap since data last arrived); `step`
   * sends the requests for one range. Both change `state`, which the runner saves.
   */
  backfill?: {
    plan(session: SyncSession, config: Config, previous: BackfillState | null, lastDataAt: Date | null): Promise<{ state: BackfillState; skipped?: string } | null>;
    step(session: SyncSession, config: Config, state: BackfillState): Promise<BackfillStep>;
  };
  /** Tells the provider the user disconnected. Failures are ignored. */
  disconnect?(session: Pick<SyncSession, "credentials" | "http" | "mode">, config: Config): Promise<void>;
  /** Sending planned workouts to the provider's calendar. Absent = the provider has no such thing. */
  pushWorkout?: WorkoutPush;
}

/** A planned workout in the form adapters turn into the provider's own format. */
export interface PushableWorkout {
  /** Supabody's id of the planned workout. */
  id: string;
  name: string;
  description: string | null;
  sport: string;
  subSport: string;
  environment: "indoor" | "outdoor" | null;
  /** Local date (YYYY-MM-DD) and optional wall-clock time (HH:MM). */
  date: string;
  timeOfDay: string | null;
  durationS: number | null;
  distanceM: number | null;
  load: number | null;
  /** Null for an unstructured workout. */
  blocks: WorkoutBlock[] | null;
  thresholds: WorkoutThresholds;
}

export type PushSession = Pick<SyncSession, "credentials" | "http" | "mode" | "externalUserId">;

export interface WorkoutPush {
  /**
   * Whether a connection in this mode with these granted scopes can receive
   * workouts. When it cannot, `reason` says why and what the user can do
   * instead, in words the assistant can pass on.
   */
  support(mode: CredentialMode, scopes: string | null): { supported: true } | { supported: false; reason: string };
  /** Creates the calendar entry, or updates the one with `externalId`. Warnings list what could not be represented. */
  upsert(session: PushSession, workout: PushableWorkout, externalId: string | null): Promise<{ externalId: string; warnings: string[] }>;
  /** Removes the calendar entry. An entry that is already gone is not an error. */
  remove(session: PushSession, externalId: string): Promise<void>;
}

/** A value that is a finite number, else null. Providers send nulls, strings and NaN in number fields. */
export function num(value: unknown): number | null {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : null;
}

/** As num, but treats zero and negatives as "not reported" — for fields where providers send 0 for missing. */
export function positive(value: unknown): number | null {
  const n = num(value);
  return n !== null && n > 0 ? n : null;
}
