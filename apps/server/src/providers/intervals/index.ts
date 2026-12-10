import { type Http, ProviderError, providerFetch, readBytes, readJson } from "../http.js";
import type { NewConnection, ProviderAdapter, SyncSession } from "../types.js";
import { planWindows } from "../window.js";
import { isStub, mapActivitySummary, mapWellness } from "./map.js";
import { toIntervalsEvent } from "./workout.js";

const BASE = "https://intervals.icu";
const USER_AGENT = "Supabody/1.0";

/** Personal mode: the user's own API key. Partner mode: an OAuth token (it does not expire; there is no refresh). */
type Credentials = { apiKey: string } | { accessToken: string };

/* eslint-disable @typescript-eslint/no-explicit-any -- provider JSON; mappers check every field */
type Json = Record<string, any>;

function authHeader(credentials: Credentials): string {
  return "apiKey" in credentials ? `Basic ${Buffer.from(`API_KEY:${credentials.apiKey}`).toString("base64")}` : `Bearer ${credentials.accessToken}`;
}

function get(http: Http, credentials: Credentials, path: string): Promise<Response> {
  return providerFetch(http, `${BASE}${path}`, { headers: { authorization: authHeader(credentials), accept: "*/*", "user-agent": USER_AGENT } });
}

async function pull(session: SyncSession, window: { from: string; to: string }): Promise<void> {
  const credentials = session.credentials as Credentials;
  // "0" means "the athlete this key or token belongs to".
  const athlete = `/api/v1/athlete/${encodeURIComponent(session.externalUserId ?? "0")}`;
  const stats = session.state as { withheld?: number };

  // Each kind is asked for only when the user lets Supabody store some of it.
  const activities = session.allows("activity") ? ((await readJson<Json[]>(await get(session.http, credentials, `${athlete}/activities?oldest=${window.from}&newest=${window.to}T23:59:59`))) ?? []) : [];
  if (activities.length) await session.storeRaw("activities", activities);
  const known = await session.knownWorkouts(activities.map((activity) => String(activity.id)));
  let withheld = 0;
  for (const activity of activities) {
    const id = String(activity.id);
    if (known.has(id)) continue;
    if (isStub(activity)) {
      // Intervals.icu may not pass on data that reached it from some services (Strava, and Garmin for some apps).
      withheld++;
      continue;
    }
    let workouts = null;
    if (activity.file_type) {
      try {
        const file = await readBytes(await get(session.http, credentials, `/api/v1/activity/${encodeURIComponent(id)}/file`));
        workouts = await session.parseActivityFile(file, { externalId: id, name: typeof activity.name === "string" ? activity.name : null });
      } catch (error) {
        // A missing or unreadable file falls back to the summary; anything else stops the sync.
        if (error instanceof ProviderError && (error.kind === "credentials" || error.kind === "rate_limited" || error.kind === "unavailable")) throw error;
      }
    }
    if (!workouts?.length) {
      const summary = mapActivitySummary(activity);
      workouts = summary ? [summary] : [];
    }
    if (workouts.length) await session.ingest({ workouts });
  }
  stats.withheld = (stats.withheld ?? 0) + withheld;

  // A wellness day mixes categories, so it is kept as received if any of them is allowed; the writer keeps only the allowed values.
  if (!WELLNESS_CATEGORIES.some((category) => session.allows(category))) return;
  const wellness = (await readJson<Json[]>(await get(session.http, credentials, `${athlete}/wellness?oldest=${window.from}&newest=${window.to}`))) ?? [];
  if (await session.storeRaw("wellness", wellness)) await session.ingest(mapWellness(wellness));
}

const WELLNESS_CATEGORIES = ["health_metrics", "sleep", "body"] as const;

export const intervalsAdapter: ProviderAdapter = {
  id: "intervals_icu",
  name: "Intervals.icu",
  description: "Activities and wellness data from Intervals.icu, including what it collects from Wahoo, Coros, Suunto, Polar and others.",

  methods(config) {
    return [
      ...(config.intervals ? [{ mode: "partner" as const, kind: "oauth" as const }] : []),
      {
        mode: "personal" as const,
        kind: "api_key" as const,
        fields: [{ name: "apiKey", label: "API key", help: "In Intervals.icu, open Settings and find \"Developer Settings\" near the bottom.", secret: true }],
        helpUrl: "https://intervals.icu/settings",
      },
    ];
  },

  async connectPersonal(fields, http): Promise<NewConnection> {
    const credentials: Credentials = { apiKey: fields.apiKey! };
    let athlete: Json | null;
    try {
      athlete = await readJson<Json>(await get(http, credentials, "/api/v1/athlete/0"));
    } catch (error) {
      // Intervals.icu answers 403 for a wrong key.
      if (error instanceof ProviderError && error.kind === "denied") throw new ProviderError("credentials", error.message);
      throw error;
    }
    if (!athlete?.id) throw new ProviderError("credentials", "Intervals.icu did not return an athlete for this key");
    return { credentials, externalUserId: String(athlete.id) };
  },

  oauth: {
    authorizeUrl(config, { state, redirectUri, codeChallenge }) {
      const query = new URLSearchParams({
        client_id: config.intervals!.clientId,
        redirect_uri: redirectUri,
        // CALENDAR:WRITE is for sending planned workouts; the user can untick it on the consent page.
        scope: "ACTIVITY:READ,WELLNESS:READ,CALENDAR:WRITE",
        state,
        code_challenge: codeChallenge,
        code_challenge_method: "S256",
      });
      return `${BASE}/oauth/authorize?${query}`;
    },
    async exchange(config, http, { code, codeVerifier }) {
      const response = await providerFetch(http, `${BASE}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
        body: new URLSearchParams({ client_id: config.intervals!.clientId, client_secret: config.intervals!.clientSecret, code, code_verifier: codeVerifier }),
      });
      const token = await readJson<Json>(response);
      if (!token?.access_token || !token.athlete?.id) throw new ProviderError("credentials", "Intervals.icu did not return a token");
      return { credentials: { accessToken: String(token.access_token) } satisfies Credentials, externalUserId: String(token.athlete.id), scopes: typeof token.scope === "string" ? token.scope : null };
    },
  },

  // Webhooks exist only for OAuth apps and only announce changes, so both modes pull; a webhook just triggers a pull sooner.
  polls: () => true,
  rawKinds: { activities: ["activity"], fit: ["activity"], gpx: ["activity"], tcx: ["activity"], wellness: [...WELLNESS_CATEGORIES] },

  async sync(session) {
    const { windows, more } = planWindows(session, { historyDays: 5 * 365, chunkDays: 28, recentDays: 7 });
    // Counted afresh on each pass: activities Intervals.icu listed but may not share.
    (session.state as { withheld?: number }).withheld = 0;
    try {
      for (const window of windows) await pull(session, window);
    } catch (error) {
      if (error instanceof ProviderError && error.kind === "denied") throw new ProviderError("credentials", error.message);
      throw error;
    }
    return { more };
  },

  pushWorkout: {
    support(mode, scopes) {
      // A personal key can do everything its owner can. An OAuth token needs the calendar permission.
      if (mode === "personal" || /CALENDAR:WRITE/i.test(scopes ?? "")) return { supported: true };
      return { supported: false, reason: "Intervals.icu is connected without permission to change the calendar. The user can disconnect and reconnect Intervals.icu in Supabody under Settings → Data sources and allow calendar access." };
    },
    async upsert(session, workout, externalId) {
      const credentials = session.credentials as Credentials;
      const athlete = `/api/v1/athlete/${encodeURIComponent(session.externalUserId ?? "0")}`;
      const { event, warnings } = toIntervalsEvent(workout);
      const send = (method: string, path: string, body: unknown) =>
        providerFetch(session.http, `${BASE}${path}`, { method, headers: { authorization: authHeader(credentials), "content-type": "application/json", accept: "*/*", "user-agent": USER_AGENT }, body: JSON.stringify(body) });
      if (externalId) {
        try {
          const updated = await readJson<Json>(await send("PUT", `${athlete}/events/${encodeURIComponent(externalId)}`, event));
          return { externalId: String(updated?.id ?? externalId), warnings };
        } catch (error) {
          // The user deleted the entry in Intervals.icu: put it back.
          if (!(error instanceof ProviderError && error.kind === "not_found")) throw error;
        }
      }
      // With upsert, an OAuth app that sends the same external_id twice gets one entry, not two.
      const created = await readJson<Json[]>(await send("POST", `${athlete}/events/bulk?upsert=true`, [event]));
      const id = Array.isArray(created) ? created[0]?.id : null;
      if (id === null || id === undefined) throw new ProviderError("unavailable", "Intervals.icu did not return the calendar entry it created");
      return { externalId: String(id), warnings };
    },
    async remove(session, externalId) {
      const credentials = session.credentials as Credentials;
      try {
        await providerFetch(session.http, `${BASE}/api/v1/athlete/${encodeURIComponent(session.externalUserId ?? "0")}/events/${encodeURIComponent(externalId)}`, {
          method: "DELETE",
          headers: { authorization: authHeader(credentials), "user-agent": USER_AGENT },
        });
      } catch (error) {
        if (!(error instanceof ProviderError && error.kind === "not_found")) throw error;
      }
    },
  },

  async disconnect(session) {
    const credentials = session.credentials as Credentials;
    if ("accessToken" in credentials) {
      await providerFetch(session.http, `${BASE}/api/v1/disconnect-app`, { method: "DELETE", headers: { authorization: authHeader(credentials), "user-agent": USER_AGENT } });
    }
  },
};
