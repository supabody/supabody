import { createHash, randomBytes } from "node:crypto";
import type { ConsentCategory } from "@supabody/shared";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { readConsents } from "../api/consents.js";
import { readProfile } from "../api/profile.js";
import type { Config } from "../config.js";
import { type SecretBox, createSecretBox, sha256Hex } from "../crypto.js";
import type { Db } from "../db/client.js";
import { type SyncRunCounts, connections, dataSources, events, rawPayloads, syncRuns } from "../db/schema/index.js";
import { parseActivityFile } from "../ingest/files/index.js";
import { localDateInZone } from "../ingest/time.js";
import { createIngestContext, writeBatch } from "../ingest/writer.js";
import type { Jobs } from "../jobs/index.js";
import { type Http, ProviderError } from "./http.js";
import type { BackfillState, CredentialMode, ProviderAdapter, ProviderId, PushableWorkout, SyncSession } from "./types.js";
import { ADAPTERS, isProviderId, rawKindCategories } from "./registry.js";
import { unpackActivityFile } from "./unpack.js";

export { ADAPTERS, isProviderId, rawKindCategories } from "./registry.js";

type Connection = typeof connections.$inferSelect;
type Trigger = (typeof syncRuns.$inferInsert)["trigger"];

/** What one run stored, and what it left out because the user does not allow the category. */
interface Tally {
  counts: SyncRunCounts;
  skippedForConsent: number;
}

/** Runs kept per connection; older ones are removed when a new one is recorded. */
const KEEP_RUNS = 50;
const SHOWN_RUNS = 5;

/** Provider error texts hold a host and a status; this guards against anything else slipping into the history. */
const scrub = (text: string) => text.replace(/\?\S*/g, "").replace(/[A-Za-z0-9_+/=-]{24,}/g, "…").slice(0, 200);

/** Thrown for problems the user can fix; the message is shown to them. */
export class ConnectError extends Error {}

interface OAuthState {
  userId: string;
  provider: ProviderId;
  verifier: string;
  expiresAt: number;
}

const STATUS_TEXT: Record<string, string> = {
  credentials: "The connection was rejected. The key may have expired or access was withdrawn. Connect again to continue syncing.",
  rate_limited: "The service is limiting requests. Syncing will continue later.",
  denied: "The service refused the request.",
  not_found: "The service could not find the requested data.",
  unavailable: "The service could not be reached. Syncing will be retried.",
};

/** Everything that involves a provider connection: connecting, syncing, pushes and disconnecting. */
export function createProviders(deps: { db: Db; config: Config; jobs: () => Jobs; http?: Http }) {
  const { db, config } = deps;
  const http: Http = deps.http ?? fetch;
  const secrets: SecretBox = createSecretBox(config.authSecret);
  const redirectUri = (provider: ProviderId) => `${config.publicUrl}/api/connections/${provider}/callback`;

  async function saveConnection(userId: string, provider: ProviderId, mode: CredentialMode, created: { credentials: unknown; externalUserId: string | null; scopes?: string | null }) {
    const values = {
      credentialMode: mode,
      status: "active" as const,
      statusDetail: null,
      externalUserId: created.externalUserId,
      credentials: secrets.encryptJson(created.credentials),
      scopes: created.scopes ?? null,
      updatedAt: new Date(),
    };
    const [previous] = await db.select({ lastSyncedAt: connections.lastSyncedAt }).from(connections).where(and(eq(connections.userId, userId), eq(connections.provider, provider)));
    const [row] = await db
      .insert(connections)
      .values({ userId, provider, ...values })
      // Reconnecting keeps the sync position, so only the gap is fetched.
      .onConflictDoUpdate({ target: [connections.userId, connections.provider], set: values })
      .returning({ id: connections.id });
    const adapter = ADAPTERS[provider];
    if (adapter.polls(mode)) await deps.jobs().enqueue("provider-sync", { connectionId: row!.id, trigger: "manual" });
    // History that the provider only sends when asked is requested in the background, never while the user waits.
    if (adapter.backfill && mode === "partner") await deps.jobs().enqueue("provider-backfill", { connectionId: row!.id, start: { lastDataAt: previous?.lastSyncedAt?.toISOString() ?? null } });
    return row!.id;
  }

  async function openSession(connection: Connection): Promise<{ session: SyncSession; adapter: ProviderAdapter; tally: Tally }> {
    const tally: Tally = { counts: { workouts: 0, sleeps: 0, samples: 0, dailyValues: 0, scores: 0, cycles: 0 }, skippedForConsent: 0 };
    const adapter = ADAPTERS[connection.provider as ProviderId];
    const profile = await readProfile(db, connection.userId);
    const ingestContext = await createIngestContext(db, connection.userId, { provider: connection.provider, connectionId: connection.id });
    const session: SyncSession = {
      mode: connection.credentialMode,
      http,
      credentials: secrets.decryptJson(connection.credentials),
      externalUserId: connection.externalUserId,
      scopes: connection.scopes,
      async saveScopes(scopes) {
        session.scopes = scopes;
        await db.update(connections).set({ scopes, updatedAt: new Date() }).where(eq(connections.id, connection.id));
      },
      allows: (category) => ingestContext.consents.has(category),
      requestBackfill: () => deps.jobs().enqueue("provider-backfill", { connectionId: connection.id, start: { lastDataAt: connection.lastSyncedAt?.toISOString() ?? null } }),
      state: { ...connection.syncState },
      today: localDateInZone(new Date(), profile.timeZone),
      timeZone: profile.timeZone,
      connectedOn: localDateInZone(connection.createdAt, profile.timeZone),
      async saveCredentials(credentials) {
        session.credentials = credentials;
        await db.update(connections).set({ credentials: secrets.encryptJson(credentials), updatedAt: new Date() }).where(eq(connections.id, connection.id));
      },
      async refreshCredentials<T>(isFresh: (credentials: T) => boolean, refresh: (credentials: T) => Promise<T>) {
        return db.transaction(async (tx) => {
          // Held until the transaction ends, so two workers never refresh the same token at once.
          await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${connection.id}))`);
          const [row] = await tx.select({ credentials: connections.credentials }).from(connections).where(eq(connections.id, connection.id));
          const stored = secrets.decryptJson<T>(row!.credentials);
          const fresh = isFresh(stored) ? stored : await refresh(stored);
          if (fresh !== stored) await tx.update(connections).set({ credentials: secrets.encryptJson(fresh), updatedAt: new Date() }).where(eq(connections.id, connection.id));
          session.credentials = fresh;
          return fresh;
        });
      },
      async storeRaw(kind, payload) {
        const [inserted] = await db
          .insert(rawPayloads)
          .values({ userId: connection.userId, provider: connection.provider, kind, connectionId: connection.id, contentHash: sha256Hex(JSON.stringify(payload)), json: payload, status: "processed", processedAt: new Date() })
          .onConflictDoNothing()
          .returning({ id: rawPayloads.id });
        return Boolean(inserted);
      },
      async parseActivityFile(file, origin) {
        const unpacked = await unpackActivityFile(file);
        if (!unpacked) return [];
        await db
          .insert(rawPayloads)
          .values({
            userId: connection.userId, provider: connection.provider, kind: unpacked.kind, connectionId: connection.id,
            filename: `${origin.externalId}.${unpacked.kind}`, contentHash: sha256Hex(unpacked.content), file: unpacked.content, status: "processed", processedAt: new Date(),
          })
          .onConflictDoNothing();
        // A multisport file holds several sessions; each gets its own id under the provider's.
        return parseActivityFile(unpacked.kind, unpacked.content).map((workout, index) => ({
          ...workout,
          externalId: index === 0 ? origin.externalId : `${origin.externalId}:${index + 1}`,
          name: workout.name ?? origin.name ?? null,
          entryMethod: "device" as const,
        }));
      },
      async knownWorkouts(externalIds) {
        if (externalIds.length === 0) return new Set();
        const rows = await db
          .select({ externalId: events.externalId })
          .from(events)
          .innerJoin(dataSources, eq(dataSources.id, events.dataSourceId))
          .where(and(eq(events.userId, connection.userId), eq(dataSources.provider, connection.provider), eq(events.category, "workout"), inArray(events.externalId, externalIds)));
        return new Set(rows.map((row) => row.externalId!));
      },
      async ingest(batch) {
        const result = await writeBatch(ingestContext, batch);
        tally.counts.workouts += result.workouts.created + result.workouts.updated;
        tally.counts.sleeps += result.sleeps.created + result.sleeps.updated;
        tally.counts.cycles += result.cycles.created + result.cycles.updated;
        tally.counts.samples += result.samples;
        tally.counts.dailyValues += result.dailyValues;
        tally.counts.scores += result.scores;
        for (const count of Object.values(result.skippedForConsent)) tally.skippedForConsent += count ?? 0;
        return result;
      },
    };
    return { session, adapter, tally };
  }

  /** Adds one line to the connection's history and drops the oldest lines beyond the limit. */
  async function recordRun(
    connection: Connection,
    run: { trigger: Trigger; startedAt: Date; tally: Tally; outcome?: "success" | "skipped" | "failed"; error?: unknown; message?: string | null },
  ): Promise<void> {
    const failure = run.outcome === "failed" ? { errorKind: "unavailable", message: run.message ?? "" } : run.error === undefined ? null : run.error instanceof ProviderError
      ? { errorKind: run.error.kind as string, message: `${STATUS_TEXT[run.error.kind]} (${scrub(run.error.message)})` }
      : { errorKind: "unexpected", message: "Syncing failed unexpectedly. It will be retried." };
    const left = run.tally.skippedForConsent;
    const note = left ? `${left} ${left === 1 ? "record was" : "records were"} not stored because that kind of data is switched off in Settings → Privacy and data.` : null;
    await db.insert(syncRuns).values({
      userId: connection.userId,
      connectionId: connection.id,
      provider: connection.provider,
      trigger: run.trigger,
      startedAt: run.startedAt,
      finishedAt: new Date(),
      outcome: failure ? "failed" : run.outcome === "skipped" ? "skipped" : "success",
      records: run.tally.counts,
      errorKind: failure?.errorKind ?? null,
      message: failure?.message ?? ([run.message, note].filter(Boolean).join(" ") || null),
    });
    await db.execute(sql`
      delete from sync_runs where connection_id = ${connection.id}::uuid
        and id not in (select id from sync_runs where connection_id = ${connection.id}::uuid order by started_at desc, id limit ${KEEP_RUNS})`);
  }

  async function recordFailure(connection: Connection, error: unknown): Promise<void> {
    const kind = error instanceof ProviderError ? error.kind : null;
    if (!kind) console.error(`[providers] ${connection.provider} sync failed`, error);
    await db
      .update(connections)
      .set({
        status: kind === "credentials" ? "revoked" : "error",
        statusDetail: kind ? STATUS_TEXT[kind]! : "Syncing failed unexpectedly. It will be retried.",
        updatedAt: new Date(),
      })
      .where(eq(connections.id, connection.id));
  }

  /** Tells the provider to end Supabody's access (best effort: a provider that does not answer cannot keep the connection alive), then removes it with its tokens. */
  async function endConnection(connection: Connection): Promise<void> {
    if (isProviderId(connection.provider)) {
      try {
        await ADAPTERS[connection.provider].disconnect?.({ credentials: secrets.decryptJson(connection.credentials), http, mode: connection.credentialMode }, config);
      } catch (error) {
        console.warn(`[providers] ${connection.provider} did not confirm the disconnect`, error instanceof Error ? error.message : error);
      }
    }
    await db.delete(connections).where(eq(connections.id, connection.id));
  }

  return {
    /** Every provider with how it can be connected here and the user's connection, if any. */
    async list(userId: string) {
      const rows = await db.select().from(connections).where(eq(connections.userId, userId));
      const runs = await db.select().from(syncRuns).where(eq(syncRuns.userId, userId)).orderBy(desc(syncRuns.startedAt));
      return Object.values(ADAPTERS).map((adapter) => {
        const connection = rows.find((row) => row.provider === adapter.id);
        return {
          id: adapter.id,
          name: adapter.name,
          description: adapter.description,
          methods: adapter.methods(config),
          connection: connection
            ? {
                mode: connection.credentialMode,
                status: connection.status,
                statusDetail: connection.statusDetail,
                lastSyncedAt: connection.lastSyncedAt?.toISOString() ?? null,
                connectedAt: connection.createdAt.toISOString(),
                /** The latest runs, newest first, so the user can see what happened and why one failed. */
                recentRuns: runs.filter((run) => run.connectionId === connection.id).slice(0, SHOWN_RUNS).map((run) => ({
                  trigger: run.trigger,
                  startedAt: run.startedAt.toISOString(),
                  finishedAt: run.finishedAt.toISOString(),
                  outcome: run.outcome,
                  records: Object.values(run.records).reduce((sum, count) => sum + count, 0),
                  errorKind: run.errorKind,
                  message: run.message,
                })),
              }
            : null,
        };
      });
    },

    async connectPersonal(userId: string, provider: ProviderId, fields: Record<string, string>): Promise<void> {
      const adapter = ADAPTERS[provider];
      const method = adapter.methods(config).find((candidate) => candidate.mode === "personal");
      if (!method || !adapter.connectPersonal) throw new ConnectError(`${adapter.name} cannot be connected with a personal key on this server.`);
      const cleaned: Record<string, string> = {};
      for (const field of method.fields ?? []) {
        const value = (fields[field.name] ?? "").trim();
        if (!value) throw new ConnectError(`${field.label} is required.`);
        cleaned[field.name] = value;
      }
      try {
        await saveConnection(userId, provider, "personal", await adapter.connectPersonal(cleaned, http, config));
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        throw new ConnectError(
          error.kind === "credentials" || error.kind === "denied" || error.kind === "not_found"
            ? `${adapter.name} did not accept these details. Check them and try again.`
            : `${adapter.name} could not be reached right now. Try again in a few minutes.`,
        );
      }
    },

    /** Where to send the user to approve access. The state is encrypted and carries the PKCE verifier, so nothing is stored server-side. */
    authorizeUrl(userId: string, provider: ProviderId): string {
      const adapter = ADAPTERS[provider];
      if (!adapter.oauth || !adapter.methods(config).some((method) => method.kind === "oauth")) throw new ConnectError(`${adapter.name} sign-in is not set up on this server.`);
      const verifier = randomBytes(32).toString("base64url");
      const state: OAuthState = { userId, provider, verifier, expiresAt: Date.now() + 15 * 60_000 };
      return adapter.oauth.authorizeUrl(config, {
        state: secrets.encryptJson(state),
        redirectUri: redirectUri(provider),
        codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
      });
    },

    async completeOAuth(userId: string, provider: ProviderId, query: { code?: string | undefined; state?: string | undefined; error?: string | undefined }): Promise<void> {
      const adapter = ADAPTERS[provider];
      if (query.error) throw new ConnectError(query.error === "access_denied" ? `You declined access to ${adapter.name}.` : `${adapter.name} reported a problem. Try again.`);
      let state: OAuthState;
      try {
        state = secrets.decryptJson<OAuthState>(query.state ?? "");
      } catch {
        throw new ConnectError("This link is not valid. Start connecting again.");
      }
      if (state.userId !== userId || state.provider !== provider || state.expiresAt < Date.now() || !query.code || !adapter.oauth) {
        throw new ConnectError("This link has expired. Start connecting again.");
      }
      try {
        const created = await adapter.oauth.exchange(config, http, { code: query.code, redirectUri: redirectUri(provider), codeVerifier: state.verifier });
        await saveConnection(userId, provider, "partner", created);
      } catch (error) {
        if (!(error instanceof ProviderError)) throw error;
        throw new ConnectError(`${adapter.name} did not complete the connection. Try again.`);
      }
    },

    /** Removes the connection and tells the provider. Data already synced stays; the user deletes it through their assistant, by withdrawing its consent or by deleting the account. */
    async disconnect(userId: string, provider: ProviderId): Promise<boolean> {
      const [connection] = await db.select().from(connections).where(and(eq(connections.userId, userId), eq(connections.provider, provider)));
      if (!connection || !isProviderId(connection.provider)) return false;
      await endConnection(connection);
      return true;
    },

    /** Disconnects every provider of a user, telling each to end Supabody's access: the first step of deleting an account. */
    async disconnectAll(userId: string): Promise<void> {
      for (const connection of await db.select().from(connections).where(eq(connections.userId, userId))) await endConnection(connection);
    },

    async requestSync(userId: string, provider: ProviderId): Promise<boolean> {
      const [connection] = await db.select({ id: connections.id }).from(connections).where(and(eq(connections.userId, userId), eq(connections.provider, provider)));
      if (!connection) return false;
      await deps.jobs().enqueue("provider-sync", { connectionId: connection.id, trigger: "manual" });
      return true;
    },

    /** Job: pull new data for one connection. */
    async runSync(connectionId: string, trigger: "schedule" | "manual" | "push" = "schedule"): Promise<void> {
      const [connection] = await db.select().from(connections).where(eq(connections.id, connectionId));
      if (!connection || connection.status === "revoked" || !isProviderId(connection.provider)) return;
      const startedAt = new Date();
      const { session, adapter, tally } = await openSession(connection).catch(async (error: unknown) => {
        // E.g. stored credentials that can no longer be read. The user should see that in the history too.
        await recordFailure(connection, error);
        await recordRun(connection, { trigger, startedAt, tally: { counts: { workouts: 0, sleeps: 0, samples: 0, dailyValues: 0, scores: 0, cycles: 0 }, skippedForConsent: 0 }, error });
        throw error;
      });
      if (!adapter.polls(connection.credentialMode)) {
        // Nothing to pull, and the time data last arrived must not move: a reconnect measures its gap from it.
        return recordRun(connection, { trigger, startedAt, tally, outcome: "skipped", message: `${adapter.name} sends new data by itself as soon as a device syncs. Nothing was fetched.` });
      }
      try {
        const outcome = await adapter.sync(session, config);
        await db.update(connections).set({ status: "active", statusDetail: null, syncState: session.state, lastSyncedAt: new Date(), updatedAt: new Date() }).where(eq(connections.id, connectionId));
        await recordRun(connection, { trigger, startedAt, tally });
        if (outcome.more) await deps.jobs().enqueue("provider-sync", { connectionId, trigger });
      } catch (error) {
        // The sync position is saved only after a clean pass, so a failed range is fetched again.
        await recordFailure(connection, error);
        await recordRun(connection, { trigger, startedAt, tally, error });
        // Only unexpected failures go back to the job queue for a retry; the others wait for the next scheduled run.
        if (!(error instanceof ProviderError)) throw error;
      }
    },

    /** Schedules a sync for every connection that has to be polled. Runs every 15 minutes. */
    async enqueueDueSyncs(): Promise<number> {
      const rows = await db.select({ id: connections.id, provider: connections.provider, mode: connections.credentialMode }).from(connections).where(inArray(connections.status, ["active", "error"]));
      const due = rows.filter((row) => isProviderId(row.provider) && ADAPTERS[row.provider].polls(row.mode));
      for (const row of due) await deps.jobs().enqueue("provider-sync", { connectionId: row.id, trigger: "schedule" });
      return due.length;
    },

    /**
     * Accepts a push from a provider: splits it per user, stores each part and queues it.
     * Returns at once, because providers time out quickly. Items for unknown users are dropped,
     * and so is health data the user does not allow, of a kind the adapter does not list, or for
     * a connection whose access was withdrawn: none of it is stored, not even as received.
     */
    async receivePush(provider: ProviderId, parts: Array<{ externalUserId: string; kind: string; items: unknown[] }>): Promise<number> {
      const ids = [...new Set(parts.map((part) => part.externalUserId))];
      if (ids.length === 0) return 0;
      const known = await db.select({ id: connections.id, userId: connections.userId, externalUserId: connections.externalUserId, status: connections.status }).from(connections).where(and(eq(connections.provider, provider), inArray(connections.externalUserId, ids)));
      let queued = 0;
      const allowed = new Map<string, ReadonlySet<ConsentCategory>>();
      for (const part of parts) {
        const categories = rawKindCategories(provider, part.kind);
        if (!categories) continue;
        for (const connection of known.filter((row) => row.externalUserId === part.externalUserId)) {
          if (categories.length) {
            if (connection.status === "revoked") continue;
            if (!allowed.has(connection.userId)) allowed.set(connection.userId, new Set((await readConsents(db, connection.userId)).filter((consent) => consent.granted).map((consent) => consent.category)));
            if (!categories.some((category) => allowed.get(connection.userId)!.has(category))) continue;
          }
          const [stored] = await db
            .insert(rawPayloads)
            .values({ userId: connection.userId, provider, kind: part.kind, connectionId: connection.id, contentHash: sha256Hex(JSON.stringify(part.items)), json: part.items })
            .onConflictDoNothing()
            .returning({ id: rawPayloads.id });
          // An identical payload was already handled: providers resend on timeouts.
          if (!stored) continue;
          await deps.jobs().enqueue("provider-webhook", { rawPayloadId: stored.id });
          queued++;
        }
      }
      return queued;
    },

    /** Job: map one stored push payload into canonical records. */
    async runPush(rawPayloadId: string): Promise<void> {
      const [payload] = await db.select().from(rawPayloads).where(eq(rawPayloads.id, rawPayloadId));
      if (!payload || payload.status === "processed" || !payload.connectionId) return;
      const [connection] = await db.select().from(connections).where(eq(connections.id, payload.connectionId));
      const finish = (status: "processed" | "skipped" | "failed", error: string | null = null) =>
        db.update(rawPayloads).set({ status, error, processedAt: new Date() }).where(eq(rawPayloads.id, rawPayloadId));
      if (!connection || !isProviderId(connection.provider)) return void (await finish("skipped", "The connection no longer exists"));
      const startedAt = new Date();
      const { session, adapter, tally } = await openSession(connection);
      if (!adapter.handlePush) return void (await finish("skipped"));
      try {
        const message = await adapter.handlePush(session, config, { kind: payload.kind, items: Array.isArray(payload.json) ? payload.json : [] });
        await finish("processed");
        await db.update(connections).set({ syncState: session.state, lastSyncedAt: new Date(), ...(connection.status === "error" ? { status: "active" as const, statusDetail: null } : {}) }).where(eq(connections.id, connection.id));
        // Pushes that stored nothing and have nothing to say (kinds Supabody does not map) stay out of the history.
        if (message || tally.skippedForConsent || Object.values(tally.counts).some((count) => count > 0)) await recordRun(connection, { trigger: "push", startedAt, tally, message: message ?? null });
      } catch (error) {
        await finish("failed", error instanceof Error ? error.message : String(error));
        await recordRun(connection, { trigger: "push", startedAt, tally, error });
        if (error instanceof ProviderError && error.kind === "credentials") return recordFailure(connection, error);
        throw error;
      }
    },

    /** The user's connections and whether planned workouts can be sent to each; when not, why and what to do instead. */
    async pushTargets(userId: string) {
      const rows = await db.select().from(connections).where(eq(connections.userId, userId));
      return rows.flatMap((row) => {
        if (!isProviderId(row.provider)) return [];
        const adapter = ADAPTERS[row.provider];
        const support = adapter.pushWorkout?.support(row.credentialMode, row.scopes) ?? { supported: false as const, reason: `${adapter.name} has no calendar that Supabody can send workouts to.` };
        const usable = row.status !== "revoked";
        return [{ provider: row.provider, name: adapter.name, ...(usable ? support : { supported: false as const, reason: `The ${adapter.name} connection no longer works. The user needs to connect it again under Settings → Data sources.` }) }];
      });
    },

    /** Creates, updates or removes one planned workout on a provider's calendar. Throws ProviderError when the provider refuses. */
    async pushWorkout(userId: string, provider: ProviderId, action: { workout: PushableWorkout; externalId: string | null } | { remove: string }): Promise<{ externalId: string; warnings: string[] } | null> {
      const [connection] = await db.select().from(connections).where(and(eq(connections.userId, userId), eq(connections.provider, provider)));
      const push = ADAPTERS[provider].pushWorkout;
      if (!connection || !push) throw new ProviderError("denied", `No ${provider} connection that takes workouts`);
      const session = { mode: connection.credentialMode, http, credentials: secrets.decryptJson(connection.credentials), externalUserId: connection.externalUserId };
      try {
        if ("remove" in action) {
          await push.remove(session, action.remove);
          return null;
        }
        return await push.upsert(session, action.workout, action.externalId);
      } catch (error) {
        if (error instanceof ProviderError && error.kind === "credentials") await recordFailure(connection, error);
        throw error;
      }
    },

    /** Queues a pull for whoever has this provider account connected (used when a provider announces a change). */
    async syncExternalUsers(provider: ProviderId, externalUserIds: string[]): Promise<number> {
      const ids = [...new Set(externalUserIds)];
      if (ids.length === 0) return 0;
      const rows = await db.select({ id: connections.id }).from(connections).where(and(eq(connections.provider, provider), inArray(connections.externalUserId, ids), inArray(connections.status, ["active", "error"])));
      for (const row of rows) await deps.jobs().enqueue("provider-sync", { connectionId: row.id, trigger: "push" });
      return rows.length;
    },

    /**
     * Job: ask a provider for history it only sends on request. With `start` the ranges are
     * planned (after a connect: the configured depth; after a reconnect: the gap since data
     * last arrived). Each run then sends the requests for one range and schedules the next
     * run after a pause, so a new connection never floods the provider.
     */
    async runBackfill(connectionId: string, start?: { lastDataAt: string | null }): Promise<void> {
      const [connection] = await db.select().from(connections).where(eq(connections.id, connectionId));
      if (!connection || connection.status === "revoked" || !isProviderId(connection.provider)) return;
      const startedAt = new Date();
      const { session, adapter, tally } = await openSession(connection);
      if (!adapter.backfill || connection.credentialMode !== "partner") return;
      let state = connection.backfillState as BackfillState | null;
      const save = () => db.update(connections).set({ backfillState: state as Record<string, unknown> | null }).where(eq(connections.id, connectionId));
      try {
        if (start) {
          const planned = await adapter.backfill.plan(session, config, state, start.lastDataAt ? new Date(start.lastDataAt) : null);
          if (!planned) return;
          state = planned.state;
          await save();
          if (planned.skipped) return await recordRun(connection, { trigger: "backfill", startedAt, tally, outcome: "skipped", message: planned.skipped });
        }
        if (!state?.pending.length) return;
        let step;
        try {
          step = await adapter.backfill.step(session, config, state);
        } finally {
          // Also after a failure: what was already asked for is not asked again.
          await save();
        }
        await recordRun(connection, { trigger: "backfill", startedAt, tally, message: step.message, outcome: step.outcome });
        if (step.nextInSeconds !== undefined) await deps.jobs().enqueue("provider-backfill", { connectionId }, { delaySeconds: step.nextInSeconds });
      } catch (error) {
        await recordRun(connection, { trigger: "backfill", startedAt, tally, error });
        if (error instanceof ProviderError && error.kind === "credentials") return recordFailure(connection, error);
        if (!(error instanceof ProviderError)) throw error;
      }
    },
  };
}

export type Providers = ReturnType<typeof createProviders>;
