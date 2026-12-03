import { randomBytes } from "node:crypto";
import { and, asc, desc, eq, gte, isNotNull, lt, lte } from "drizzle-orm";
import { sha256Hex } from "../../crypto.js";
import type { Db } from "../../db/client.js";
import { appleHealthLinks, appleHealthSentDays, connections, rawPayloads } from "../../db/schema/index.js";
import { addDays } from "../../ingest/time.js";
import { getNutritionDays } from "../../read/nutrition.js";
import {
  type AckBody, type DayValues, type Entry, LEASE_SECONDS, SENT_RETENTION_DAYS, type SentDay, ackRange, ackValues, applyAck, enabledFields, offerWindow, planOffers,
} from "./nutrition.js";

/**
 * Storage for the Apple Health Shortcut route: the sync token (as a hash), the user's
 * settings for it, and the record of nutrition totals written into Apple Health.
 */

export const PROVIDER = "apple_health";
/** Every sync token starts with this, so anything else is turned away without a database call. */
export const TOKEN_PREFIX = "ddah_";
const TOKEN_SHAPE = /^ddah_[A-Za-z0-9_-]{43}$/;
/** A token unused for this long stops working. */
export const TOKEN_IDLE_DAYS = 90;
/** A token stops working this long after it was created, however often it is used. */
export const TOKEN_MAX_DAYS = 365;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export type Link = typeof appleHealthLinks.$inferSelect;

export function tokenExpiry(createdAt: Date, lastUsedAt: Date): Date {
  return new Date(Math.min(lastUsedAt.getTime() + TOKEN_IDLE_DAYS * DAY_MS, createdAt.getTime() + TOKEN_MAX_DAYS * DAY_MS));
}

/**
 * Makes a new sync token for the connection and returns it. This is the only time it
 * exists in readable form: the database gets its hash. A token made earlier stops
 * working in the same statement; the settings stay.
 */
export async function issueToken(db: Db, connection: { id: string; userId: string }, now: Date = new Date()): Promise<string> {
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const fresh = { tokenHash: sha256Hex(token), tokenCreatedAt: now, lastUsedAt: null, expiresAt: tokenExpiry(now, now), leaseUntil: null };
  await db
    .insert(appleHealthLinks)
    .values({ connectionId: connection.id, userId: connection.userId, ...fresh })
    .onConflictDoUpdate({ target: appleHealthLinks.connectionId, set: fresh });
  return token;
}

/**
 * The link a presented token belongs to, or null. The token is compared by looking up
 * its hash, so the time taken says nothing about how close a guess was.
 */
export async function findLinkByToken(db: Db, token: string, now: Date = new Date()): Promise<Link | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const [link] = await db.select().from(appleHealthLinks).where(eq(appleHealthLinks.tokenHash, sha256Hex(token)));
  return link && link.expiresAt > now ? link : null;
}

/** Notes that the token was used and moves its expiry on. At most one write an hour. */
export async function touchLink(db: Db, link: Link, now: Date = new Date()): Promise<void> {
  if (link.lastUsedAt && now.getTime() - link.lastUsedAt.getTime() < HOUR_MS) return;
  await db.update(appleHealthLinks).set({ lastUsedAt: now, expiresAt: tokenExpiry(link.tokenCreatedAt, now) }).where(and(eq(appleHealthLinks.connectionId, link.connectionId), eq(appleHealthLinks.tokenHash, link.tokenHash)));
}

export async function findConnection(db: Db, userId: string) {
  const [connection] = await db.select({ id: connections.id, userId: connections.userId }).from(connections).where(and(eq(connections.userId, userId), eq(connections.provider, PROVIDER)));
  return connection ?? null;
}

export async function findLink(db: Db, userId: string): Promise<Link | null> {
  const [link] = await db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, userId));
  return link ?? null;
}

/** The latest date whose totals the Shortcut confirmed writing. */
export async function sentThrough(db: Db, userId: string): Promise<string | null> {
  const [row] = await db
    .select({ date: appleHealthSentDays.localDate })
    .from(appleHealthSentDays)
    .where(and(eq(appleHealthSentDays.userId, userId), isNotNull(appleHealthSentDays.sentValues)))
    .orderBy(desc(appleHealthSentDays.localDate))
    .limit(1);
  return row?.date ?? null;
}

/** Switches the nutrition totals for Apple Health on or off. Switching on sets the first day offered. */
export async function saveNutritionSettings(db: Db, link: Link, settings: { enabled: boolean; includeWater: boolean; backfillDays: number }, today: string): Promise<void> {
  const from = settings.enabled ? (link.sendNutrition && link.nutritionFrom ? link.nutritionFrom : addDays(today, -settings.backfillDays)) : link.nutritionFrom;
  await db.update(appleHealthLinks).set({ sendNutrition: settings.enabled, includeWater: settings.includeWater, nutritionFrom: from }).where(eq(appleHealthLinks.connectionId, link.connectionId));
}

/**
 * Keeps a payload as received and returns its id. The same content arriving again reuses
 * its row and is marked to be handled again: handling is safe to repeat, and a day's
 * value may have gone back to what an earlier delivery said.
 */
export async function keepPayload(db: Db, link: Pick<Link, "userId" | "connectionId">, kind: string, hashed: unknown, json: unknown[]): Promise<string> {
  const again = { json, connectionId: link.connectionId, status: "pending" as const, error: null, receivedAt: new Date(), processedAt: null };
  const [stored] = await db
    .insert(rawPayloads)
    .values({ userId: link.userId, provider: PROVIDER, kind, contentHash: sha256Hex(JSON.stringify(hashed)), ...again })
    .onConflictDoUpdate({ target: [rawPayloads.userId, rawPayloads.provider, rawPayloads.kind, rawPayloads.contentHash], set: again })
    .returning({ id: rawPayloads.id });
  return stored!.id;
}

const toSentDay = (row: typeof appleHealthSentDays.$inferSelect): SentDay => ({
  date: row.localDate, sent: row.sentValues as DayValues | null, topUps: row.topUps, offers: row.offers, notified: row.notified, firstSentAt: row.firstSentAt, lastSentAt: row.lastSentAt,
});

export type FetchOutcome =
  | { status: "busy" }
  | { status: "off" }
  | { status: "ok"; entries: Entry[]; notices: string[]; sentThrough: string | null; nextDayReadyAt: Date; leaseUntil: Date };

/**
 * One Shortcut run fetching the totals to write. Takes the lease, works out what to
 * offer and records the offers, all in one transaction with the link row locked: a
 * confirmation arriving at the same moment waits, and a failed read leaves nothing behind.
 */
export async function fetchNutritionOffers(db: Db, connectionId: string, context: { now: Date; timeZone: string; manual: boolean }): Promise<FetchOutcome> {
  return db.transaction(async (tx) => {
    const [link] = await tx.select().from(appleHealthLinks).where(eq(appleHealthLinks.connectionId, connectionId)).for("update");
    if (!link?.sendNutrition || !link.nutritionFrom) return { status: "off" };
    if (link.leaseUntil && link.leaseUntil > context.now) return { status: "busy" };
    const leaseUntil = new Date(context.now.getTime() + LEASE_SECONDS * 1000);
    await tx.update(appleHealthLinks).set({ leaseUntil }).where(eq(appleHealthLinks.connectionId, connectionId));

    const window = offerWindow(context.now, context.timeZone, link.nutritionFrom);
    // Older records are of no use any more: their days are never offered or confirmed again.
    await tx.delete(appleHealthSentDays).where(and(eq(appleHealthSentDays.userId, link.userId), lt(appleHealthSentDays.localDate, addDays(window.to, -SENT_RETENTION_DAYS))));
    if (window.dates.length === 0) return { status: "ok", entries: [], notices: [], sentThrough: null, nextDayReadyAt: window.nextDayReadyAt, leaseUntil };

    const from = window.dates[0]!;
    const days = await getNutritionDays(db, link.userId, from, window.to);
    const ledger = await tx.select().from(appleHealthSentDays).where(and(eq(appleHealthSentDays.userId, link.userId), gte(appleHealthSentDays.localDate, from), lte(appleHealthSentDays.localDate, window.to)));
    const plan = planOffers({ dates: window.dates, totals: new Map(days.map((day) => [day.date, day])), ledger: ledger.map(toSentDay), fields: enabledFields(link.includeWater), manual: context.manual });
    for (const row of plan.updates) {
      // Only the offer count and the notices shown: what was sent changes on confirmation alone.
      await tx
        .insert(appleHealthSentDays)
        .values({ userId: link.userId, connectionId, localDate: row.date, offers: row.offers, notified: row.notified })
        .onConflictDoUpdate({ target: [appleHealthSentDays.userId, appleHealthSentDays.localDate], set: { offers: row.offers, notified: row.notified } });
    }
    return { status: "ok", entries: plan.entries, notices: plan.notices, sentThrough: plan.sentThrough, nextDayReadyAt: window.nextDayReadyAt, leaseUntil };
  });
}

export type ConfirmOutcome =
  | { status: "off" }
  | { status: "invalid"; index: number }
  | { status: "ok"; applied: number; skipped: number; /** Set when this confirmation ended a run that wrote something. */ finished: { days: number; through: string } | null };

/** Records what the Shortcut says it wrote. Safe to repeat; `done` with the run's lease ends the run. */
export async function confirmNutrition(db: Db, connectionId: string, body: AckBody, context: { now: Date; timeZone: string }): Promise<ConfirmOutcome> {
  return db.transaction(async (tx) => {
    const [link] = await tx.select().from(appleHealthLinks).where(eq(appleHealthLinks.connectionId, connectionId)).for("update");
    if (!link?.sendNutrition || !link.nutritionFrom) return { status: "off" };
    const fields = enabledFields(link.includeWater);
    const parsed: Array<{ id: string; date: string; values: DayValues }> = [];
    for (const [index, entry] of body.entries.entries()) {
      const values = ackValues(entry, fields);
      if (!values) return { status: "invalid", index };
      parsed.push({ id: entry.entry_id, date: entry.date, values });
    }

    let applied = 0;
    const range = ackRange(context.now, context.timeZone, link.nutritionFrom);
    const eligible = range ? parsed.filter((entry) => entry.date >= range.from && entry.date <= range.to) : [];
    if (eligible.length) {
      const stored = await tx.select().from(appleHealthSentDays).where(and(eq(appleHealthSentDays.userId, link.userId), gte(appleHealthSentDays.localDate, range!.from), lte(appleHealthSentDays.localDate, range!.to)));
      const rows = new Map(stored.map((row) => [row.localDate, toSentDay(row)]));
      const changed = new Set<string>();
      // In the order sent, each against the record the one before left, so two top-ups of one day both count.
      for (const entry of eligible) {
        const next = applyAck(rows.get(entry.date), entry.id, entry.values, context.now);
        if (!next) continue;
        rows.set(entry.date, next);
        changed.add(entry.date);
        applied++;
      }
      for (const date of changed) {
        const row = rows.get(date)!;
        await tx
          .update(appleHealthSentDays)
          .set({ sentValues: row.sent, topUps: row.topUps, offers: row.offers, firstSentAt: row.firstSentAt, lastSentAt: row.lastSentAt })
          .where(and(eq(appleHealthSentDays.userId, link.userId), eq(appleHealthSentDays.localDate, date)));
      }
    }

    let finished: { days: number; through: string } | null = null;
    // Only the run that holds the lease may end it: a late confirmation from an earlier run must not free a newer run's.
    if (body.done && body.lease_until && link.leaseUntil && new Date(body.lease_until).getTime() === link.leaseUntil.getTime()) {
      await tx.update(appleHealthLinks).set({ leaseUntil: null }).where(eq(appleHealthLinks.connectionId, connectionId));
      const started = new Date(link.leaseUntil.getTime() - LEASE_SECONDS * 1000);
      const written = await tx
        .select({ date: appleHealthSentDays.localDate })
        .from(appleHealthSentDays)
        .where(and(eq(appleHealthSentDays.userId, link.userId), gte(appleHealthSentDays.lastSentAt, started)))
        .orderBy(asc(appleHealthSentDays.localDate));
      if (written.length) finished = { days: written.length, through: written.at(-1)!.date };
    }
    return { status: "ok", applied, skipped: body.entries.length - applied, finished };
  });
}

/** The connection's rows for the account export. The token hash is a credential and stays out. */
export async function appleHealthExport(db: Db, userId: string): Promise<Record<string, unknown>> {
  const links = await db.select().from(appleHealthLinks).where(eq(appleHealthLinks.userId, userId));
  const sent = await db.select().from(appleHealthSentDays).where(eq(appleHealthSentDays.userId, userId)).orderBy(asc(appleHealthSentDays.localDate));
  return {
    appleHealthSync: links.map(({ userId: _owner, tokenHash: _secret, ...link }) => link),
    appleHealthSentDays: sent.map(({ userId: _owner, ...row }) => row),
  };
}
