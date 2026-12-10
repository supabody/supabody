import { z } from "zod";

const emptyToUndefined = (value: unknown) => (value === "" ? undefined : value);
const optional = z.preprocess(emptyToUndefined, z.string().optional());

/** The public repository of Supabody. */
export const DEFAULT_SOURCE_URL = "https://github.com/supabody/supabody";

const envSchema = z.object({
  DATABASE_URL: z.string().min(1),
  PUBLIC_URL: z.url(),
  AUTH_SECRET: z.string().min(32, "AUTH_SECRET must be at least 32 characters"),
  PORT: z.coerce.number().int().positive().default(3000),
  SUPABODY_ROLE: z.enum(["all", "web", "worker"]).default("all"),
  SMTP_URL: optional,
  MAIL_FROM: z.preprocess(emptyToUndefined, z.string().default("Supabody <no-reply@localhost>")),
  GOOGLE_CLIENT_ID: optional,
  GOOGLE_CLIENT_SECRET: optional,
  APPLE_CLIENT_ID: optional,
  APPLE_CLIENT_SECRET: optional,
  /** Set to true when Supabody runs behind a reverse proxy that sets X-Forwarded-For. */
  TRUST_PROXY: z.preprocess(emptyToUndefined, z.enum(["true", "false"]).default("false")),
  /**
   * Header the trusted proxy names the client in, read before X-Forwarded-For when TRUST_PROXY is true:
   * cf-connecting-ip behind a Cloudflare Tunnel. Only set it when every request comes through that proxy.
   */
  CLIENT_IP_HEADER: z.preprocess(emptyToUndefined, z.string().regex(/^[A-Za-z0-9-]+$/, "CLIENT_IP_HEADER must be a header name").optional()),
  /** Garmin Connect Developer Program app (partner mode). The webhook secret is the last part of the push URL. */
  GARMIN_CLIENT_ID: optional,
  GARMIN_CLIENT_SECRET: optional,
  GARMIN_WEBHOOK_SECRET: optional,
  /** How many days of history to ask Garmin for when a user connects (partner mode). 0 switches history requests off. */
  GARMIN_BACKFILL_DAYS: z.preprocess(emptyToUndefined, z.coerce.number().int().min(0).max(730).default(90)),
  /**
   * Whether users may connect Garmin with their own Personal API key. Unset: only when the server has no
   * Garmin Developer Program app, so a hosted service with an app offers Garmin's sign-in alone.
   */
  GARMIN_PERSONAL_KEYS: z.preprocess(emptyToUndefined, z.enum(["true", "false"]).optional()),
  /** Upper limit on history requests sent to Garmin per minute, across all users. */
  GARMIN_BACKFILL_REQUESTS_PER_MINUTE: z.preprocess(emptyToUndefined, z.coerce.number().int().min(1).max(60_000).default(60)),
  /** Intervals.icu OAuth app (partner mode). */
  INTERVALS_CLIENT_ID: optional,
  INTERVALS_CLIENT_SECRET: optional,
  INTERVALS_WEBHOOK_SECRET: optional,
  /** Proof-of-ownership tokens the ChatGPT and Gemini directories ask a listed server to publish. */
  OPENAI_APPS_CHALLENGE: optional,
  GOOGLE_CONNECTED_APPS_VERIFICATION: optional,
  /**
   * Days to keep stored provider API responses and webhook bodies. 0 keeps them for good.
   * Files users upload are not affected.
   */
  RAW_PAYLOAD_RETENTION_DAYS: z.preprocess(emptyToUndefined, z.coerce.number().int("RAW_PAYLOAD_RETENTION_DAYS must be a whole number of days").min(0).max(36_500).default(90)),
  /** Optional USDA FoodData Central key (free, from api.data.gov) for generic foods in food search. */
  USDA_API_KEY: optional,
  /** Directory holding the built web app; unset in development, where Vite serves it. */
  WEB_DIST: optional,
  /** Directory holding the built in-chat widgets (packages/widgets/dist). Unset: looked for beside the source, for development. */
  WIDGETS_DIST: optional,
  /**
   * Where the source code of the running version is published (AGPL-3.0, section 13). Anyone
   * running a modified copy must point it at their own published source.
   */
  SOURCE_URL: z.preprocess(emptyToUndefined, z.url().default(DEFAULT_SOURCE_URL)),
  /**
   * The operator's privacy policy and terms of service. The sign-in page links to them and says
   * that signing in accepts the terms; without them it shows only the minimum age.
   */
  PRIVACY_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  TERMS_URL: z.preprocess(emptyToUndefined, z.url().optional()),
  /**
   * Optional Sentry project for server error reports. Reports are stripped of request data, user
   * identity, breadcrumbs and anything that looks like an email address before they are sent.
   */
  SENTRY_DSN: z.preprocess(emptyToUndefined, z.url().optional()),
  SENTRY_ENVIRONMENT: optional,
  /** The commit the image was built from; set by the image build. */
  GIT_COMMIT: z.preprocess(emptyToUndefined, z.string().regex(/^[0-9a-f]{7,40}$/, "GIT_COMMIT must be a git commit id").optional()),
});

export interface Config {
  databaseUrl: string;
  publicUrl: string;
  authSecret: string;
  port: number;
  role: "all" | "web" | "worker";
  smtpUrl: string | undefined;
  mailFrom: string;
  google: { clientId: string; clientSecret: string } | undefined;
  apple: { clientId: string; clientSecret: string } | undefined;
  webDist: string | undefined;
  /** Where the built in-chat widgets are; tools carry a widget only when its bundle is there. */
  widgetsDist: string | undefined;
  trustProxy: boolean;
  /** Lower-case header name holding the client address behind the trusted proxy, if any. */
  clientIpHeader: string | undefined;
  /** Partner-mode credentials; undefined means only personal keys can be used for that provider. */
  garmin: { clientId: string; clientSecret: string; webhookSecret: string | undefined; backfillDays: number; backfillRequestsPerMinute: number } | undefined;
  /** Whether new Garmin connections may use a Personal API key (GARMIN_PERSONAL_KEYS, else only without a partner app). */
  garminPersonalKeys: boolean;
  intervals: { clientId: string; clientSecret: string; webhookSecret: string | undefined } | undefined;
  /** Served under /.well-known for assistant directory listings; only the hosted service needs them. */
  domainProofs: { openai: string | undefined; google: string | undefined };
  /** Days provider responses and webhook bodies are kept before housekeeping deletes them; null keeps them for good. */
  rawPayloadRetentionDays: number | null;
  /** Without it, food search uses Open Food Facts only. */
  usdaApiKey: string | undefined;
  /** Where users find the source of this server, and the commit it runs. */
  source: { url: string; commit: string | undefined };
  /** The operator's legal pages, shown at sign-in. */
  legal: { privacyUrl: string | undefined; termsUrl: string | undefined };
  /** Error reporting; undefined sends nothing anywhere. */
  sentry: { dsn: string; environment: string | undefined } | undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => `  ${issue.path.join(".")}: ${issue.message}`);
    throw new Error(`Invalid configuration:\n${problems.join("\n")}`);
  }
  const e = parsed.data;
  return {
    databaseUrl: e.DATABASE_URL,
    publicUrl: e.PUBLIC_URL.replace(/\/$/, ""),
    authSecret: e.AUTH_SECRET,
    port: e.PORT,
    role: e.SUPABODY_ROLE,
    smtpUrl: e.SMTP_URL,
    mailFrom: e.MAIL_FROM,
    google:
      e.GOOGLE_CLIENT_ID && e.GOOGLE_CLIENT_SECRET
        ? { clientId: e.GOOGLE_CLIENT_ID, clientSecret: e.GOOGLE_CLIENT_SECRET }
        : undefined,
    apple:
      e.APPLE_CLIENT_ID && e.APPLE_CLIENT_SECRET
        ? { clientId: e.APPLE_CLIENT_ID, clientSecret: e.APPLE_CLIENT_SECRET }
        : undefined,
    webDist: e.WEB_DIST,
    widgetsDist: e.WIDGETS_DIST,
    trustProxy: e.TRUST_PROXY === "true",
    clientIpHeader: e.CLIENT_IP_HEADER?.toLowerCase(),
    garmin:
      e.GARMIN_CLIENT_ID && e.GARMIN_CLIENT_SECRET
        ? { clientId: e.GARMIN_CLIENT_ID, clientSecret: e.GARMIN_CLIENT_SECRET, webhookSecret: e.GARMIN_WEBHOOK_SECRET, backfillDays: e.GARMIN_BACKFILL_DAYS, backfillRequestsPerMinute: e.GARMIN_BACKFILL_REQUESTS_PER_MINUTE }
        : undefined,
    garminPersonalKeys: e.GARMIN_PERSONAL_KEYS ? e.GARMIN_PERSONAL_KEYS === "true" : !(e.GARMIN_CLIENT_ID && e.GARMIN_CLIENT_SECRET),
    intervals:
      e.INTERVALS_CLIENT_ID && e.INTERVALS_CLIENT_SECRET
        ? { clientId: e.INTERVALS_CLIENT_ID, clientSecret: e.INTERVALS_CLIENT_SECRET, webhookSecret: e.INTERVALS_WEBHOOK_SECRET }
        : undefined,
    domainProofs: { openai: e.OPENAI_APPS_CHALLENGE, google: e.GOOGLE_CONNECTED_APPS_VERIFICATION },
    rawPayloadRetentionDays: e.RAW_PAYLOAD_RETENTION_DAYS === 0 ? null : e.RAW_PAYLOAD_RETENTION_DAYS,
    usdaApiKey: e.USDA_API_KEY,
    source: { url: e.SOURCE_URL, commit: e.GIT_COMMIT },
    legal: { privacyUrl: e.PRIVACY_URL, termsUrl: e.TERMS_URL },
    sentry: e.SENTRY_DSN ? { dsn: e.SENTRY_DSN, environment: e.SENTRY_ENVIRONMENT } : undefined,
  };
}
