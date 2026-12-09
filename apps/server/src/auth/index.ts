import { cimd } from "@better-auth/cimd";
import { fetchClientMetadataResource } from "@better-auth/cimd/node";
import { mcp, requireMcpAuth } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt } from "better-auth/plugins/jwt";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { magicLink } from "better-auth/plugins/magic-link";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import * as schema from "../db/schema/index.js";
import type { Mailer } from "../mail.js";
import { isGrantActive } from "./assistants.js";
import { CLIENT_IP_HEADER } from "./client-ip.js";

/**
 * The only module that talks to better-auth. Everything else uses `Auth.handler`
 * and `getSessionUser`, so the library can be upgraded or replaced in one place.
 */
export function createAuth(deps: { db: Db; config: Config; mailer: Mailer; fetchClientMetadata?: ClientMetadataFetch }) {
  const { db, config, mailer } = deps;
  return betterAuth({
    baseURL: config.publicUrl,
    basePath: "/api/auth",
    secret: config.authSecret,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: {
        user: schema.users,
        session: schema.sessions,
        account: schema.accounts,
        verification: schema.verifications,
        jwks: schema.jwks,
        oauthClient: schema.oauthClients,
        oauthResource: schema.oauthResources,
        oauthClientResource: schema.oauthClientResources,
        oauthRefreshToken: schema.oauthRefreshTokens,
        oauthAccessToken: schema.oauthAccessTokens,
        oauthConsent: schema.oauthConsents,
        oauthClientAssertion: schema.oauthClientAssertions,
      },
    }),
    advanced: {
      database: { generateId: "uuid" },
      // Set by clientIpHeader() in src/auth/client-ip.ts, never taken from the client.
      ipAddress: { ipAddressHeaders: [CLIENT_IP_HEADER] },
    },
    telemetry: { enabled: false },
    // The JWT plugin signs assistant access tokens; a browser session must not mint them.
    disabledPaths: ["/token"],
    socialProviders: {
      ...(config.google ? { google: config.google } : {}),
      ...(config.apple ? { apple: config.apple } : {}),
    },
    plugins: [
      // The authorization server AI assistants connect through (OAuth 2.1 for MCP).
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: mcpResourceUrl(config),
        loginPage: "/login",
        consentPage: "/oauth/consent",
        scopes: [...MCP_SCOPES],
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",
        // A refresh replaces the refresh token. An assistant that repeats a refresh whose answer
        // got lost receives that same answer again within this many seconds, instead of being
        // treated as a thief and signed out.
        refreshTokenReuseInterval: REFRESH_RETRY_WINDOW_SECONDS,
      }),
      cimd({ fetchClientMetadataResource: deps.fetchClientMetadata ?? fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
      magicLink({
        expiresIn: 15 * 60,
        async sendMagicLink({ email, url }) {
          await mailer.send({
            to: email,
            subject: "Your Supabody sign-in link",
            text: `Open this link to sign in to Supabody. If you are new, it creates your free account. It is valid for 15 minutes.\n\n${url}\n\nIf you did not ask for it, you can ignore this email.`,
          });
        },
      }),
    ],
  });
}

export type Auth = ReturnType<typeof createAuth>;

/**
 * Fetches the document an assistant publishes at its https client_id. The default
 * resolves the host once, refuses private addresses and redirects; tests pass a stand-in.
 */
export type ClientMetadataFetch = (input: string | URL | Request, init?: RequestInit) => Response | Promise<Response>;

/** How long a repeated refresh request gets the answer the first one got. */
export const REFRESH_RETRY_WINDOW_SECONDS = 60;

/** What an assistant may be granted. Shown to the user on the consent screen. */
export const MCP_SCOPES = ["offline_access", "data:read", "data:write", "clinical:read"] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

/** The MCP endpoint's public address; access tokens are issued for exactly this URL. */
export function mcpResourceUrl(config: Pick<Config, "publicUrl">): string {
  return `${config.publicUrl}/mcp`;
}

export interface McpGrant {
  userId: string;
  /** The assistant application (OAuth client) acting for the user. */
  clientId: string;
  scopes: ReadonlySet<string>;
  token: string;
  expiresAt: number | undefined;
  /** When the token was issued (seconds since 1970). */
  issuedAt?: number | undefined;
}

/**
 * Wraps the MCP endpoint: verifies the bearer token (signature, issuer, audience,
 * expiry) and passes on who the assistant acts for. Without a valid token it
 * answers 401 with the discovery header assistants use to start sign-in.
 */
export function protectMcp(auth: Auth, config: Pick<Config, "publicUrl">, handler: (request: Request, grant: McpGrant) => Promise<Response>, db?: Db) {
  const guarded = guardMcp(auth, config, async (request, grant) => {
    // The signature says the token was valid when issued; the user may have disconnected the assistant since.
    if (db && !(await isGrantActive(db, { userId: grant.userId, clientId: grant.clientId, issuedAt: grant.issuedAt, scopes: grant.scopes }))) return disconnected(config);
    return handler(request, grant);
  });
  // Reading is all a token needs, but assistants ask for exactly the scopes named in
  // the sign-in challenge. Naming every scope there puts the optional ones on the
  // consent screen, where the user decides (changing data on, clinical readings off).
  const offered = MCP_SCOPES.filter((scope) => scope !== "offline_access").join(" ");
  return async (request: Request): Promise<Response> => {
    const response = await guarded(request);
    const challenge = response.status === 401 ? response.headers.get("www-authenticate") : null;
    if (!challenge) return response;
    const headers = new Headers(response.headers);
    headers.set("www-authenticate", /scope="[^"]*"/.test(challenge) ? challenge.replace(/scope="[^"]*"/, `scope="${offered}"`) : `${challenge}, scope="${offered}"`);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

/** The answer to a token whose grant is gone: a 401 like an expired token gets, so the assistant signs in again. */
function disconnected(config: Pick<Config, "publicUrl">): Response {
  const metadata = `${config.publicUrl}/.well-known/oauth-protected-resource/mcp`;
  return Response.json(
    { error: "invalid_token", error_description: "This assistant was disconnected from Supabody. Sign in again to reconnect." },
    {
      status: 401,
      headers: { "www-authenticate": `Bearer error="invalid_token", error_description="The assistant was disconnected", resource_metadata="${metadata}"`, "access-control-expose-headers": "WWW-Authenticate" },
    },
  );
}

function guardMcp(auth: Auth, config: Pick<Config, "publicUrl">, handler: (request: Request, grant: McpGrant) => Promise<Response>) {
  return requireMcpAuth(
    auth,
    (request, claims) =>
      handler(request, {
        userId: String(claims.sub),
        clientId: String(claims.azp ?? claims.client_id),
        scopes: new Set(typeof claims.scope === "string" ? claims.scope.split(" ") : []),
        token: (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, ""),
        expiresAt: claims.exp,
        issuedAt: claims.iat,
      }),
    { resource: mcpResourceUrl(config), requiredScopes: ["data:read"] },
  );
}

export interface SessionUser {
  id: string;
  email: string;
}

export async function getSessionUser(auth: Auth, headers: Headers): Promise<SessionUser | null> {
  const session = await auth.api.getSession({ headers });
  if (!session) return null;
  return { id: session.user.id, email: session.user.email };
}

/** Which sign-in methods the web and mobile apps should offer. */
export function signInMethods(config: Config) {
  return { magicLink: true, google: Boolean(config.google), apple: Boolean(config.apple) };
}
