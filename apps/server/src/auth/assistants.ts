import { and, eq, inArray, like, max } from "drizzle-orm";
import type { Db } from "../db/client.js";
import { oauthAccessTokens, oauthClients, oauthConsents, oauthRefreshTokens, verifications } from "../db/schema/index.js";

/**
 * The assistants (OAuth clients) a user has let in, read from the tables better-auth's
 * OAuth provider keeps. A grant is the consent row for one user and one client;
 * disconnecting removes it together with that client's tokens for the user.
 */
export interface ConnectedAssistant {
  clientId: string;
  /** The name the assistant gave itself; null when it gave none. */
  name: string | null;
  /**
   * Where the assistant lives: the host of its identifier when that is a web address (the
   * server fetched its registration from there), else of the address it returns to after
   * sign-in. Never the home page it names for itself, which anyone can make up.
   */
  host: string | null;
  connectedAt: string | null;
  /** What the user allowed on the consent screen. */
  access: { read: boolean; write: boolean; clinical: boolean; staysConnected: boolean };
  /**
   * The last time the assistant renewed its access. Assistants renew about once
   * an hour while in use, so this is close to "last used". Null when unknown.
   */
  lastActiveAt: string | null;
}

function hostOf(...candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    try {
      const url = new URL(candidate ?? "");
      if (url.protocol === "https:" || url.protocol === "http:") return url.host;
    } catch {
      // Not a URL: try the next one.
    }
  }
  return null;
}

export async function listAssistants(db: Db, userId: string): Promise<ConnectedAssistant[]> {
  const grants = await db
    .select({
      clientId: oauthConsents.clientId,
      scopes: oauthConsents.scopes,
      createdAt: oauthConsents.createdAt,
      name: oauthClients.name,
      redirectUris: oauthClients.redirectUris,
    })
    .from(oauthConsents)
    .leftJoin(oauthClients, eq(oauthClients.clientId, oauthConsents.clientId))
    .where(eq(oauthConsents.userId, userId))
    .orderBy(oauthConsents.createdAt);
  const renewals = await db
    .select({ clientId: oauthRefreshTokens.clientId, at: max(oauthRefreshTokens.createdAt) })
    .from(oauthRefreshTokens)
    .where(eq(oauthRefreshTokens.userId, userId))
    .groupBy(oauthRefreshTokens.clientId);
  const lastRenewal = new Map(renewals.map((row) => [row.clientId, row.at]));

  return grants.map((grant) => {
    const scopes = new Set(grant.scopes);
    // An assistant that announces a local address to return to runs on the user's own computer.
    const host = hostOf(grant.clientId, ...(grant.redirectUris ?? []));
    return {
      clientId: grant.clientId,
      name: grant.name?.trim() || null,
      host,
      connectedAt: grant.createdAt?.toISOString() ?? null,
      access: { read: scopes.has("data:read"), write: scopes.has("data:write"), clinical: scopes.has("clinical:read"), staysConnected: scopes.has("offline_access") },
      lastActiveAt: (lastRenewal.get(grant.clientId) ?? grant.createdAt)?.toISOString() ?? null,
    };
  });
}

/**
 * Whether a stored one-time value is a sign-in code this assistant has been handed
 * for this user and not yet turned into tokens. better-auth keeps such codes as JSON.
 */
function isPendingCode(value: string, userId: string, clientId: string): boolean {
  try {
    const parsed = JSON.parse(value) as { type?: unknown; userId?: unknown; query?: { client_id?: unknown } };
    return parsed.type === "authorization_code" && parsed.userId === userId && parsed.query?.client_id === clientId;
  } catch {
    return false;
  }
}

/**
 * Withdraws one assistant's access for one user: its consent, every token it
 * holds for them, and any sign-in code it was handed but has not used yet (such
 * a code would otherwise still buy a refresh token, which would start working
 * the moment the user connected that assistant again). Returns false when the
 * user had not connected that assistant. The assistant itself stays registered,
 * so other users of it are not affected.
 */
export async function disconnectAssistant(db: Db, userId: string, clientId: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const codes = await tx.select({ id: verifications.id, value: verifications.value }).from(verifications).where(like(verifications.value, '%"authorization_code"%'));
    const pending = codes.filter((code) => isPendingCode(code.value, userId, clientId)).map((code) => code.id);
    if (pending.length) await tx.delete(verifications).where(inArray(verifications.id, pending));
    await tx.delete(oauthAccessTokens).where(and(eq(oauthAccessTokens.userId, userId), eq(oauthAccessTokens.clientId, clientId)));
    await tx.delete(oauthRefreshTokens).where(and(eq(oauthRefreshTokens.userId, userId), eq(oauthRefreshTokens.clientId, clientId)));
    const removed = await tx
      .delete(oauthConsents)
      .where(and(eq(oauthConsents.userId, userId), eq(oauthConsents.clientId, clientId)))
      .returning({ id: oauthConsents.id });
    return removed.length > 0;
  });
}

/**
 * Whether an access token still stands for a live grant. Access tokens are signed
 * and valid for an hour on their own, so this is what makes "Disconnect" take
 * effect at once: the consent must still exist, the token must not be older
 * than it (a token from before a disconnect stays dead after reconnecting), and
 * the token must not claim more than the consent allows.
 */
export async function isGrantActive(db: Db, grant: { userId: string; clientId: string; issuedAt: number | undefined; scopes?: ReadonlySet<string> }): Promise<boolean> {
  const [consent] = await db
    .select({ createdAt: oauthConsents.createdAt, scopes: oauthConsents.scopes })
    .from(oauthConsents)
    .where(and(eq(oauthConsents.userId, grant.userId), eq(oauthConsents.clientId, grant.clientId)))
    .orderBy(oauthConsents.createdAt)
    .limit(1);
  if (!consent) return false;
  if (grant.scopes && ![...grant.scopes].every((scope) => consent.scopes.includes(scope))) return false;
  if (!consent.createdAt || grant.issuedAt === undefined) return true;
  return grant.issuedAt >= Math.floor(consent.createdAt.getTime() / 1000);
}

/**
 * Withdraws every assistant's access for one user at once, as disconnecting each of them
 * would: used when the user switches off "AI assistant access", so that no token keeps
 * working and no assistant comes back without being approved again. Returns how many
 * assistants lost access.
 */
export async function disconnectAllAssistants(db: Db, userId: string): Promise<number> {
  const holders = await Promise.all([
    db.selectDistinct({ clientId: oauthConsents.clientId }).from(oauthConsents).where(eq(oauthConsents.userId, userId)),
    db.selectDistinct({ clientId: oauthAccessTokens.clientId }).from(oauthAccessTokens).where(eq(oauthAccessTokens.userId, userId)),
    db.selectDistinct({ clientId: oauthRefreshTokens.clientId }).from(oauthRefreshTokens).where(eq(oauthRefreshTokens.userId, userId)),
  ]);
  const clientIds = [...new Set(holders.flat().map((row) => row.clientId))];
  let removed = 0;
  for (const clientId of clientIds) if (await disconnectAssistant(db, userId, clientId)) removed++;
  return removed;
}
