import { type Http, ProviderError, providerFetch, readBytes, readJson } from "../http.js";
import type { NewConnection, ProviderAdapter, SyncSession } from "../types.js";
import { planWindows, splitWindow } from "../window.js";
import { addDays } from "../../ingest/time.js";
import { HISTORY_PERMISSION, planBackfill, stepBackfill } from "./backfill.js";
import { mapPersonalCycle, mapPushCycles, personalCycleStart } from "./cycles.js";
import { mapPersonalActivity, mapPersonalDailies, mapPersonalHrv, mapPersonalSleeps, mapPersonalVo2Max, mapPersonalWeights, mapPush } from "./map.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON; mappers check every field */
type Json = Record<string, any>;

// ---------- Personal API: the user's own key, pull only ----------

const PERSONAL = "https://personal.connectapi.garmin.com";

interface PersonalCredentials {
  apiKey: string;
  /** Short-lived token obtained with the key (24 hours at most). */
  token?: string;
  tokenExpiresAt?: number;
}

/** Trades the API key for a bearer token. A rejected key means the user has to create a new one. */
async function exchangeKey(http: Http, apiKey: string): Promise<{ token: string; tokenExpiresAt: number }> {
  let response: Response;
  try {
    response = await providerFetch(http, `${PERSONAL}/personalapitoken-service/personal-api/personal-api-key/token`, { method: "POST", headers: { authorization: `ApiKey ${apiKey}`, accept: "*/*" } });
  } catch (error) {
    if (error instanceof ProviderError && error.kind === "denied") throw new ProviderError("credentials", error.message);
    throw error;
  }
  // The body is the token itself, not JSON.
  const token = (await response.text()).trim();
  if (!token) throw new ProviderError("credentials", "Garmin returned no token for this key");
  let expiresAt = Date.now() + 23 * 3600_000;
  try {
    const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8")) as { exp?: number };
    if (typeof claims.exp === "number") expiresAt = Math.min(expiresAt, claims.exp * 1000);
  } catch {
    // Not a readable JWT: keep the default lifetime.
  }
  return { token, tokenExpiresAt: expiresAt };
}

const tokenIsFresh = (credentials: { token?: string; tokenExpiresAt?: number }) => Boolean(credentials.token) && (credentials.tokenExpiresAt ?? 0) > Date.now() + 10 * 60_000;

async function personalToken(session: SyncSession): Promise<string> {
  const credentials = await session.refreshCredentials<PersonalCredentials>(tokenIsFresh, async (stored) => ({ ...stored, ...(await exchangeKey(session.http, stored.apiKey)) }));
  return credentials.token!;
}

async function personalGet(session: SyncSession, path: string, accept = "application/json"): Promise<Response> {
  const call = async () => providerFetch(session.http, `${PERSONAL}${path}`, { headers: { authorization: `Bearer ${await personalToken(session)}`, accept } });
  try {
    return await call();
  } catch (error) {
    if (!(error instanceof ProviderError) || error.kind !== "credentials") throw error;
    // The token was withdrawn early: get a new one with the key, once.
    await session.saveCredentials({ apiKey: (session.credentials as PersonalCredentials).apiKey });
    return call();
  }
}

/** Fetches one kind of data; a refusal of that kind alone (403/404) is not a failed sync. */
async function optional<T>(load: () => Promise<T | null>): Promise<T | null> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof ProviderError && (error.kind === "denied" || error.kind === "not_found")) return null;
    throw error;
  }
}

async function pullPersonal(session: SyncSession, window: { from: string; to: string }): Promise<void> {
  const json = <T>(path: string) => optional(async () => readJson<T>(await personalGet(session, path)));

  // Each kind is asked for only when the user lets Supabody store it, so nothing else is kept even as received.
  // Activities: the list gives ids; the original FIT file holds the detail.
  for (let start = 0; session.allows("activity"); start += 100) {
    const page = (await json<Json[]>(`/activitylist-service/activities/search/activities?startDate=${window.from}&endDate=${window.to}&start=${start}&limit=100`)) ?? [];
    await session.storeRaw("activities", page);
    const known = await session.knownWorkouts(page.map((activity) => String(activity.activityId)));
    for (const activity of page) {
      const id = String(activity.activityId);
      if (known.has(id)) continue;
      const file = await optional(async () => readBytes(await personalGet(session, `/download-service/files/activity/${encodeURIComponent(id)}`, "*/*")));
      let workouts = file ? await session.parseActivityFile(file, { externalId: id, name: typeof activity.activityName === "string" ? activity.activityName : null }) : [];
      if (!workouts.length) {
        const summary = mapPersonalActivity(activity);
        workouts = summary ? [summary] : [];
      }
      if (workouts.length) await session.ingest({ workouts });
    }
    if (page.length < 100) break;
  }

  const range = `${window.from}/${window.to}`;
  const dailies = session.allows("health_metrics") ? await json<{ data?: Json[] }>(`/usersummary-service/v2/dailysummaries?startDate=${window.from}&endDate=${window.to}`) : null;
  if (dailies?.data?.length && (await session.storeRaw("dailies", dailies.data))) await session.ingest(mapPersonalDailies(dailies.data));

  const sleeps = session.allows("sleep") ? await json<Json[]>(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${window.from}&endDate=${window.to}`) : null;
  if (sleeps?.length && (await session.storeRaw("sleeps", sleeps))) await session.ingest({ sleeps: mapPersonalSleeps(sleeps) });

  const hrv = session.allows("health_metrics") ? await json<{ hrvSummaries?: Json[] }>(`/hrv-service/hrv/daily/${range}`) : null;
  if (hrv?.hrvSummaries?.length && (await session.storeRaw("hrv", hrv.hrvSummaries))) await session.ingest({ dailyValues: mapPersonalHrv(hrv.hrvSummaries) });

  const weights = session.allows("body") ? await json<Json[]>(`/weight-service/weight/all/${range}`) : null;
  if (weights?.length && (await session.storeRaw("weights", weights))) await session.ingest({ samples: mapPersonalWeights(weights) });

  const vo2 = session.allows("health_metrics") ? await json<Json[]>(`/metrics-service/metrics/maxmet/daily/${range}`) : null;
  if (vo2?.length && (await session.storeRaw("vo2max", vo2))) await session.ingest({ dailyValues: mapPersonalVo2Max(vo2) });

  // Cycle tracking is asked for only when the user lets Supabody store it. The endpoint answers
  // for one date with the cycle that date falls in, so the window is walked back cycle by cycle.
  if (session.allows("reproductive_health")) {
    const summaries: Json[] = [];
    for (let date = window.to, guard = 0; date >= window.from && guard < 8; guard++) {
      const summary = await json<Json>(`/periodichealth-service/menstrualcycle/summary/${date}`);
      const start = personalCycleStart(summary);
      if (!summary || !start || start > date) break;
      summaries.push(summary);
      date = addDays(start, -1);
    }
    if (summaries.length && (await session.storeRaw("menstrualCycles", summaries))) {
      await session.ingest({ cycles: summaries.map(mapPersonalCycle).filter((cycle) => cycle !== null) });
    }
  }
}

// ---------- Partner API: Supabody's approved app, OAuth sign-in, data pushed by Garmin ----------

const PARTNER = "https://apis.garmin.com";
const TOKEN_URL = "https://diauth.garmin.com/di-oauth2-service/oauth/token";

interface PartnerCredentials {
  token: string;
  tokenExpiresAt: number;
  refreshToken: string;
}

async function requestTokens(http: Http, body: Record<string, string>, previousRefreshToken?: string): Promise<PartnerCredentials> {
  let token: Json | null;
  try {
    token = await readJson<Json>(await providerFetch(http, TOKEN_URL, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) }));
  } catch (error) {
    // A refused refresh means the user withdrew access or the refresh token ran out (about 90 days unused).
    if (error instanceof ProviderError && error.kind === "denied") throw new ProviderError("credentials", error.message);
    throw error;
  }
  const refreshToken = token?.refresh_token ?? previousRefreshToken;
  if (!token?.access_token || !refreshToken) throw new ProviderError("credentials", "Garmin returned no token");
  // Garmin asks clients to treat tokens as expiring ten minutes early.
  return { token: String(token.access_token), refreshToken: String(refreshToken), tokenExpiresAt: Date.now() + (Number(token.expires_in ?? 86_400) - 600) * 1000 };
}

async function partnerToken(session: SyncSession, config: { clientId: string; clientSecret: string }): Promise<string> {
  const credentials = await session.refreshCredentials<PartnerCredentials>(
    (stored) => stored.tokenExpiresAt > Date.now() + 60_000,
    (stored) => requestTokens(session.http, { grant_type: "refresh_token", client_id: config.clientId, client_secret: config.clientSecret, refresh_token: stored.refreshToken }, stored.refreshToken),
  );
  return credentials.token;
}

/**
 * Reads what the user currently shares with this app and records it. Also the check that the
 * grant still exists: Garmin's notices can be old ones arriving late, so they are never
 * believed without it. A refusal here means the user really withdrew access.
 */
async function currentPermissions(session: SyncSession, config: { clientId: string; clientSecret: string }): Promise<string[]> {
  const token = await partnerToken(session, config);
  let body: Json | null;
  try {
    body = await readJson<Json>(await providerFetch(session.http, `${PARTNER}/partner-gateway/rest/user/permissions`, { headers: { authorization: `Bearer ${token}` } }));
  } catch (error) {
    if (error instanceof ProviderError && (error.kind === "denied" || error.kind === "not_found")) throw new ProviderError("credentials", error.message);
    throw error;
  }
  const permissions = Array.isArray(body?.permissions) ? body.permissions.map(String) : [];
  await session.saveScopes(permissions.join(","));
  return permissions;
}

/** Garmin's file links must point at Garmin: the user's token is never sent anywhere else. */
function garminUrl(callbackUrl: unknown): string | null {
  try {
    const url = new URL(String(callbackUrl));
    return url.protocol === "https:" && (url.hostname === "garmin.com" || url.hostname.endsWith(".garmin.com")) ? url.toString() : null;
  } catch {
    return null;
  }
}

export const garminAdapter: ProviderAdapter = {
  id: "garmin",
  name: "Garmin",
  description:
    "Activities with their routes and files, sleep, steps, heart rate, HRV, stress, Body Battery, weight, body composition and VO2 max from Garmin Connect, from the day you connect. Cycle tracking too, if you switch that on in Settings → Privacy and data. Each kind is kept only if you allow it there.",

  methods(config) {
    return [
      // The hosted service signs users in through its Developer Program app; self-hosted servers use personal keys.
      ...(config.garmin ? [{ mode: "partner" as const, kind: "oauth" as const }] : []),
      ...(config.garminPersonalKeys
        ? [
            {
              mode: "personal" as const,
              kind: "api_key" as const,
              fields: [{ name: "apiKey", label: "Personal API key", help: "Create a key in Garmin Connect under Settings. Garmin shows it once and it expires after the period you choose, so you will need to paste a new one then.", secret: true }],
              helpUrl: "https://connect.garmin.com/app/settings/personalApiToken",
            },
          ]
        : []),
    ];
  },

  async connectPersonal(fields, http): Promise<NewConnection> {
    const apiKey = fields.apiKey!;
    const exchanged = await exchangeKey(http, apiKey);
    return { credentials: { apiKey, ...exchanged } satisfies PersonalCredentials, externalUserId: null };
  },

  oauth: {
    authorizeUrl(config, { state, redirectUri, codeChallenge }) {
      // No scope parameter: the user chooses what to share on Garmin's screen.
      const query = new URLSearchParams({ response_type: "code", client_id: config.garmin!.clientId, code_challenge: codeChallenge, code_challenge_method: "S256", redirect_uri: redirectUri, state });
      return `https://connect.garmin.com/oauth2Confirm?${query}`;
    },
    async exchange(config, http, { code, redirectUri, codeVerifier }) {
      const credentials = await requestTokens(http, { grant_type: "authorization_code", client_id: config.garmin!.clientId, client_secret: config.garmin!.clientSecret, code, code_verifier: codeVerifier, redirect_uri: redirectUri });
      const headers = { authorization: `Bearer ${credentials.token}` };
      const user = await readJson<Json>(await providerFetch(http, `${PARTNER}/partner-gateway/rest/user/id`, { headers }));
      if (!user?.userId) throw new ProviderError("credentials", "Garmin did not return a user id");
      const permissions = await readJson<Json>(await providerFetch(http, `${PARTNER}/partner-gateway/rest/user/permissions`, { headers })).catch(() => null);
      return { credentials, externalUserId: String(user.userId), scopes: Array.isArray(permissions?.permissions) ? permissions.permissions.join(",") : null };
    },
  },

  // Partner connections receive everything by push; personal keys can only be polled.
  polls: (mode) => mode === "personal",

  // No upsert or remove here on purpose: see `support`. Tools read the reason and offer the alternative.
  pushWorkout: {
    support(mode) {
      const alternative = "Alternatives: connect Intervals.icu, which forwards planned workouts to Garmin, or download the workout as a FIT file from its page in Supabody and copy it to the watch.";
      return {
        supported: false,
        reason: mode === "personal" ? `The Garmin Personal API is read-only and cannot receive workouts. ${alternative}` : `Sending workouts through Garmin's Training API is not built into Supabody yet. ${alternative}`,
      };
    },
    upsert: () => Promise.reject(new ProviderError("denied", "Garmin workout push is not available")),
    remove: () => Promise.resolve(),
  },

  async sync(session) {
    if (session.mode === "partner") return { more: false };
    const { windows, more } = planWindows(session, { historyDays: 365, chunkDays: 28, recentDays: 3 });
    for (const window of windows) for (const piece of splitWindow(window, 28)) await pullPersonal(session, piece);
    return { more };
  },

  async handlePush(session, config, { kind, items }) {
    const rows = items as Json[];
    if (!config.garmin) return;
    if (kind === "deregistrations") {
      // This notice can be an old one arriving after the user reconnected, so the grant is checked before believing it.
      const token = await partnerToken(session, config.garmin);
      try {
        await providerFetch(session.http, `${PARTNER}/partner-gateway/rest/user/id`, { headers: { authorization: `Bearer ${token}` } });
      } catch (error) {
        if (error instanceof ProviderError && (error.kind === "denied" || error.kind === "not_found")) throw new ProviderError("credentials", error.message);
        throw error;
      }
      return;
    }
    if (kind === "userPermissionsChange") {
      // The notice lists permissions, but it may be stale: what counts is what Garmin says now.
      const before = (session.scopes ?? "").split(",");
      const now = await currentPermissions(session, config.garmin);
      if (now.includes(HISTORY_PERMISSION) && !before.includes(HISTORY_PERMISSION)) await session.requestBackfill();
      return now.length
        ? `What you share with Supabody at Garmin changed. It is now: ${now.join(", ")}.`
        : "Everything you shared with Supabody at Garmin was switched off, so no new data will arrive. Connect Garmin again to change this.";
    }
    if (kind === "mct") {
      const cycles = mapPushCycles(rows);
      if (cycles.length) await session.ingest({ cycles });
      return;
    }
    if (kind === "activityFiles") {
      const token = await partnerToken(session, config.garmin);
      for (const row of rows) {
        const url = garminUrl(row.callbackURL);
        const id = row.activityId ?? row.summaryId;
        if (!url || id === undefined || id === null) continue;
        let file: Buffer;
        try {
          file = await readBytes(await providerFetch(session.http, url, { headers: { authorization: `Bearer ${token}` } }));
        } catch (error) {
          // Gone or refused for good: the summary pushed separately still records the workout.
          if (error instanceof ProviderError && (error.kind === "not_found" || error.kind === "denied")) continue;
          throw error;
        }
        const workouts = await session.parseActivityFile(file, { externalId: String(id), name: typeof row.activityName === "string" ? row.activityName : null });
        if (workouts.length) await session.ingest({ workouts });
      }
      return;
    }
    const batch = mapPush(kind, rows);
    if (batch) await session.ingest(batch);
  },

  // Pushes (partner) and pulls (personal keys) by kind. Garmin can push more summary types than
  // Supabody maps (epochs, stress details, ...): those are not listed, so they are dropped unstored.
  rawKinds: {
    activities: ["activity"],
    manuallyUpdatedActivities: ["activity"],
    activityFiles: ["activity"],
    fit: ["activity"],
    gpx: ["activity"],
    tcx: ["activity"],
    dailies: ["health_metrics"],
    hrv: ["health_metrics"],
    userMetrics: ["health_metrics"],
    vo2max: ["health_metrics"],
    pulseox: ["health_metrics"],
    allDayRespiration: ["health_metrics"],
    sleeps: ["sleep"],
    bodyComps: ["body"],
    weights: ["body"],
    mct: ["reproductive_health"],
    menstrualCycles: ["reproductive_health"],
    deregistrations: [],
    userPermissionsChange: [],
  },

  backfill: {
    async plan(session, config, previous, lastDataAt) {
      if (!config.garmin || config.garmin.backfillDays <= 0) return null;
      const permissions = await currentPermissions(session, config.garmin);
      return planBackfill({ depthDays: config.garmin.backfillDays, permissions, previous, lastDataAt, now: new Date() });
    },
    async step(session, config, state) {
      const garmin = config.garmin!;
      const token = await partnerToken(session, garmin);
      return stepBackfill(session, state, {
        request: (path) => providerFetch(session.http, `${PARTNER}${path}`, { headers: { authorization: `Bearer ${token}` } }),
        paceMs: Math.ceil(60_000 / garmin.backfillRequestsPerMinute),
        now: new Date(),
      });
    },
  },

  async disconnect(session, config) {
    if (session.mode !== "partner" || !config.garmin) return;
    const credentials = session.credentials as PartnerCredentials;
    const fresh = credentials.tokenExpiresAt > Date.now() ? credentials : await requestTokens(session.http, { grant_type: "refresh_token", client_id: config.garmin.clientId, client_secret: config.garmin.clientSecret, refresh_token: credentials.refreshToken }, credentials.refreshToken);
    await providerFetch(session.http, `${PARTNER}/partner-gateway/rest/user/registration`, { method: "DELETE", headers: { authorization: `Bearer ${fresh.token}` } });
  },
};
