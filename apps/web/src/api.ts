import type { Consent, ConsentUpdate, MealPatterns, NutritionTrends, Profile, ProfileUpdate, TrendGrouping } from "@supabody/shared";
import type { MealPlanView, NutritionDayView, NutritionTrend } from "./nutritionApi.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** A sentence from the server meant for the user, when it sent one. */
    readonly detail?: string,
  ) {
    super(code);
  }
}

export async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    ...init,
    credentials: "same-origin",
    headers: init.body ? { "content-type": "application/json", ...init.headers } : { ...init.headers },
  });
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: string; message?: string } | null;
    throw new ApiError(response.status, body?.error ?? body?.message ?? `http_${response.status}`, body?.message);
  }
  return (await response.json()) as T;
}

const json = (method: string, body: unknown): RequestInit => ({ method, body: JSON.stringify(body) });

/** Times a part is sent again after a dropped connection or a server error before the upload gives up. */
const PART_RETRIES = 4;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Worth sending again: no answer at all (a dropped connection), a server or proxy error, or a part that crossed another. */
const retryable = (error: unknown) => !(error instanceof ApiError) || error.status >= 500 || error.code === "offset_mismatch" || error.code === "upload_busy";

/**
 * Uploads a file in parts, so no single request is larger than the server allows: a proxy
 * in front of it may cap requests (Cloudflare at 100 MB) while an export runs to gigabytes.
 * The parts are slices of the File, read from disk as they are sent, never all at once.
 * A part that fails is sent again from where the server says the file ends. An upload that
 * cannot be completed is cancelled, so the server drops what it received.
 */
async function uploadInParts(file: File, onProgress?: (share: number) => void): Promise<UploadResult> {
  const { id, partBytes } = await request<{ id: string; partBytes: number }>("/api/imports/uploads", json("POST", { filename: file.name, size: file.size }));
  const base = `/api/imports/uploads/${encodeURIComponent(id)}`;
  try {
    let offset = 0;
    let failures = 0;
    while (offset < file.size) {
      try {
        const part = file.slice(offset, offset + partBytes);
        ({ received: offset } = await request<{ received: number }>(`${base}${query({ offset })}`, { method: "PUT", body: part, headers: { "content-type": "application/octet-stream" } }));
        failures = 0;
      } catch (error) {
        if (!retryable(error) || ++failures > PART_RETRIES) throw error;
        await wait(1000 * 2 ** (failures - 1));
        ({ received: offset } = await request<{ received: number }>(base));
      }
      onProgress?.(file.size ? offset / file.size : 1);
    }
    return await request<UploadResult>(`${base}/finish`, json("POST", {}));
  } catch (error) {
    void request(base, { method: "DELETE" }).catch(() => undefined);
    throw error;
  }
}

export interface AppConfig {
  signInMethods: { magicLink: boolean; google: boolean; apple: boolean };
  /** Where this server's source is published (AGPL-3.0), and the commit it runs. */
  source?: { url: string; commit?: string };
  /** The operator's privacy policy and terms, when set. */
  legal?: { privacyUrl?: string; termsUrl?: string };
}
export interface Account {
  id: string;
  email: string;
}
export interface ConsentState {
  policyVersion: string;
  consents: Consent[];
}

export interface ActivitySummary {
  id: string;
  name: string | null;
  sport: string;
  subSport: string;
  startAt: string;
  endAt: string;
  localDate: string;
  utcOffsetSeconds: number | null;
  source: string;
  entryMethod: string;
  elapsedTimeS: number | null;
  movingTimeS: number | null;
  distanceM: number | null;
  elevationGainM: number | null;
  avgHrBpm: number | null;
  maxHrBpm: number | null;
  avgPowerW: number | null;
  normalizedPowerW: number | null;
  avgSpeedMps: number | null;
  energyKcal: number | null;
  trainingStress: number | null;
  trainingStressMethod: string | null;
  intensityFactor: number | null;
  /** One-line description of what the workout was, e.g. "5×4 min hard, 2 min easy (50 min total)". */
  shape: string | null;
  effort: number | null;
  feel: number | null;
}
export interface Lap {
  index: number;
  startAt: string;
  elapsedTimeS: number | null;
  movingTimeS: number | null;
  distanceM: number | null;
  avgHrBpm: number | null;
  maxHrBpm: number | null;
  avgPowerW: number | null;
  avgSpeedMps: number | null;
  avgCadenceRpm: number | null;
  elevationGainM: number | null;
  triggerMethod: string | null;
}
export interface ActivityDetail extends ActivitySummary {
  device: string | null;
  maxPowerW: number | null;
  maxSpeedMps: number | null;
  avgCadenceRpm: number | null;
  elevationLossM: number | null;
  workKj: number | null;
  avgTemperatureC: number | null;
  hrZoneSeconds: number[] | null;
  powerZoneSeconds: number[] | null;
  hasStreams: boolean;
  laps: Lap[];
  /** Best average watts by duration (s) and best time (s) by distance (m) within this workout. */
  bestEfforts?: { powerW: Record<string, number>; paceS: Record<string, number> } | null;
  strength?: StrengthExercise[];
  alsoReportedBy: Array<{ id: string; source: string; primary: boolean }>;
}
export interface StrengthSet {
  setType: "warm_up" | "normal" | "drop" | "failure";
  loadType: "external" | "bodyweight" | "weighted_bodyweight" | "assisted";
  reps: number | null;
  weightKg: number | null;
  rir: number | null;
  rpe: number | null;
  durationS: number | null;
}
export interface StrengthExercise {
  name: string;
  canonicalExerciseId: string | null;
  supersetGroup: string | null;
  notes: string | null;
  sets: StrengthSet[];
}
export interface BestEffortSource {
  activityId: string;
  date: string;
}
export interface SportBestEfforts {
  sport: string;
  activities: number;
  power: Array<BestEffortSource & { durationS: number; watts: number }>;
  pace: Array<BestEffortSource & { distanceM: number; timeS: number; speedMps: number }>;
}
export interface StrengthExerciseProgress {
  name: string;
  sessions: number;
  lastDate: string;
  firstEstimate: { kg: number; date: string } | null;
  /** Exercise id, or the name when it has none: what the progress chart asks for. */
  key: string;
  latestEstimate: { kg: number; date: string } | null;
  best: { kg: number; date: string; activityId: string } | null;
}
export interface SignalReading {
  value: number | null;
  usualLow: number | null;
  usualHigh: number | null;
  status: "within_usual_range" | "above_usual_range" | "below_usual_range" | "not_enough_data";
}
export interface Readiness {
  date: string;
  status: "ready" | "normal" | "take_it_easy" | "not_enough_data";
  reasons: string[];
  signals: { hrv: SignalReading; restingHr: SignalReading; sleep: SignalReading; form: number | null };
}
export type RampStatus = "easing" | "steady" | "building" | "too_fast" | "not_enough_data";
export interface ZonePeriod {
  start: string;
  activities: number;
  hrZoneSeconds: number[] | null;
  powerZoneSeconds: number[] | null;
}
export interface MetricTrend {
  unit: string;
  latest: { date: string; value: number } | null;
  recentAvg: number | null;
  recentDaysWithData: number;
  baselineAvg: number | null;
  baselineDaysWithData: number;
  usualLow: number | null;
  usualHigh: number | null;
  delta: number | null;
  deltaPct: number | null;
  status: "within_usual_range" | "above_usual_range" | "below_usual_range" | "not_enough_data";
  series: Array<{ date: string; value: number | null; recentAvg: number | null; usualLow: number | null; usualHigh: number | null }>;
}
export type StreamChannel = "elapsed_s" | "heart_rate" | "power" | "speed" | "cadence" | "altitude" | "distance" | "temperature" | "lat" | "lng";
export interface Streams {
  totalSamples: number;
  samples: number;
  channels: Partial<Record<StreamChannel, Array<number | null>>>;
}
export interface LoadDay {
  date: string;
  trainingStress: number;
  fitness: number;
  fatigue: number;
  form: number;
}
export interface SportTotals {
  sport: string;
  count: number;
  distanceM: number;
  movingTimeS: number;
  trainingStress: number;
}
export interface DailyValue {
  date: string;
  value: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  readings: number | null;
  source: string;
}
export interface Night {
  id: string;
  date: string;
  startAt: string;
  endAt: string;
  isNap: boolean;
  inBedS: number | null;
  asleepS: number | null;
  deepS: number | null;
  lightS: number | null;
  remS: number | null;
  awakeS: number | null;
  efficiencyPct: number | null;
  score: number | null;
  source: string;
}
export interface ImportRow {
  id: string;
  filename: string | null;
  kind: string;
  status: "pending" | "processed" | "failed" | "skipped";
  error: string | null;
  receivedAt: string;
  processedAt: string | null;
}
export interface UploadResult {
  accepted: number;
  alreadyImported: number;
  ignored: unknown[];
}
export interface ConnectMethod {
  mode: "personal" | "partner";
  kind: "api_key" | "oauth" | "sync_token";
  fields?: Array<{ name: string; label: string; help?: string; secret: boolean }>;
  helpUrl?: string;
}
/** One sync, handled push or history request of a connection. */
export interface SyncRun {
  trigger: "schedule" | "manual" | "push" | "backfill";
  startedAt: string;
  finishedAt: string;
  outcome: "success" | "failed" | "skipped";
  /** Records written, of all kinds together. */
  records: number;
  errorKind: string | null;
  message: string | null;
}
export interface ProviderInfo {
  id: string;
  name: string;
  description: string;
  methods: ConnectMethod[];
  connection: null | {
    mode: "personal" | "partner";
    status: "active" | "error" | "revoked";
    statusDetail: string | null;
    lastSyncedAt: string | null;
    connectedAt: string;
    /** Newest first. */
    recentRuns?: SyncRun[];
  };
}
/** An AI assistant the user has let in. */
export interface ConnectedAssistant {
  clientId: string;
  name: string | null;
  host: string | null;
  connectedAt: string | null;
  access: { read: boolean; write: boolean; clinical: boolean; staysConnected: boolean };
  lastActiveAt: string | null;
}

const query = (params: Record<string, string | number | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== "") search.set(key, String(value));
  const text = search.toString();
  return text ? `?${text}` : "";
};

export const api = {
  config: () => request<AppConfig>("/api/config"),
  /** Resolves to null when nobody is signed in. */
  account: () =>
    request<Account>("/api/account").catch((error: unknown) => {
      if (error instanceof ApiError && error.status === 401) return null;
      throw error;
    }),
  profile: () => request<Profile>("/api/profile"),
  updateProfile: (changes: ProfileUpdate) => request<Profile>("/api/profile", json("PATCH", changes)),
  consents: () => request<ConsentState>("/api/consents"),
  setConsent: (update: ConsentUpdate) => request<ConsentState>("/api/consents", json("POST", update)),
  deleteAccount: (confirmEmail: string) => request<{ deleted: true }>("/api/account", json("DELETE", { confirmEmail })),
  requestMagicLink: (input: { email: string; callbackURL: string }) => request<unknown>("/api/auth/sign-in/magic-link", json("POST", input)),
  socialSignInUrl: (input: { provider: "google" | "apple"; callbackURL: string }) =>
    request<{ url: string }>("/api/auth/sign-in/social", json("POST", input)),

  attribution: () => request<{ garmin: string[] | null }>("/api/data/attribution"),
  activities: (filter: { sport?: string; limit: number; offset: number }) =>
    request<{ activities: ActivitySummary[]; total: number }>(`/api/data/activities${query(filter)}`),
  activity: (id: string) => request<ActivityDetail>(`/api/data/activities/${id}`),
  activityStreams: (id: string) => request<Streams>(`/api/data/activities/${id}/streams?maxPoints=400`),
  trainingLoad: (range: { from?: string; to?: string } = {}) =>
    request<{ from: string; to: string; days: LoadDay[]; bySport: SportTotals[] }>(`/api/data/training-load${query(range)}`),
  metrics: (codes: string[]) => request<{ from: string; to: string; metrics: Record<string, DailyValue[]> }>(`/api/data/metrics${query({ codes: codes.join(",") })}`),
  sleep: () => request<{ from: string; to: string; nights: Night[] }>("/api/data/sleep"),
  nutritionDay: (date?: string) => request<NutritionDayView>(`/api/data/nutrition/day${query({ date })}`),
  nutritionDays: () => request<NutritionTrend>("/api/data/nutrition/days"),
  mealPlan: (range: { from?: string; to?: string } = {}) => request<MealPlanView>(`/api/data/nutrition/planned${query(range)}`),
  nutritionTrends: (groupBy: TrendGrouping) => request<NutritionTrends>(`/api/data/nutrition/insights/trends${query({ groupBy })}`),
  nutritionPatterns: () => request<MealPatterns>("/api/data/nutrition/insights/patterns"),
  bestEfforts: (range: { from?: string; to?: string } = {}) => request<{ from: string; to: string; sports: SportBestEfforts[] }>(`/api/data/training/best-efforts${query(range)}`),
  zones: (filter: { bucket: "week" | "month"; from?: string; to?: string }) =>
    request<{ from: string; to: string; bucket: "week" | "month"; periods: ZonePeriod[] }>(`/api/data/training/zones${query(filter)}`),
  strength: () => request<{ from: string; to: string; exercises: StrengthExerciseProgress[] }>("/api/data/training/strength"),
  readiness: () => request<{ today: string; readiness: Readiness | null; ramp: { perWeek: number | null; status: RampStatus } }>("/api/data/training/readiness"),
  metricTrends: (codes: string[]) =>
    request<{ from: string; to: string; recentDays: number; baselineDays: number; metrics: Record<string, MetricTrend> }>(`/api/data/training/metric-trends${query({ codes: codes.join(",") })}`),

  imports: () => request<{ imports: ImportRow[] }>("/api/imports"),
  /** Sends a file in parts (see uploadInParts), reporting the share sent so far between 0 and 1. */
  upload: (file: File, onProgress?: (share: number) => void) => uploadInParts(file, onProgress),

  connections: () => request<{ providers: ProviderInfo[] }>("/api/connections"),
  connectPersonal: (provider: string, fields: Record<string, string>) => request<{ ok: true }>(`/api/connections/${provider}/personal`, json("POST", fields)),
  connectUrl: (provider: string) => request<{ url: string }>(`/api/connections/${provider}/authorize`),
  syncConnection: (provider: string) => request<{ ok: true }>(`/api/connections/${provider}/sync`, json("POST", {})),
  disconnect: (provider: string) => request<{ ok: true }>(`/api/connections/${provider}`, { method: "DELETE" }),

  assistants: () => request<{ assistants: ConnectedAssistant[] }>("/api/assistants"),
  disconnectAssistant: (clientId: string) => request<{ ok: true }>(`/api/assistants/${encodeURIComponent(clientId)}`, { method: "DELETE" }),

  oauthClient: (clientId: string) =>
    request<{ client_name?: string; client_uri?: string; logo_uri?: string }>(`/api/auth/oauth2/public-client${query({ client_id: clientId })}`),
  oauthConsent: (body: { accept: boolean; scope?: string; oauth_query: string }) => request<{ url: string }>("/api/auth/oauth2/consent", json("POST", body)),
  signOut: () => request<unknown>("/api/auth/sign-out", json("POST", {})),
};
