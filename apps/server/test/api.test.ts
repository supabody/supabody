/* eslint-disable @typescript-eslint/no-explicit-any -- response bodies are asserted on, not trusted */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestApp } from "./harness.js";
import { loadConfig } from "../src/config.js";

let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

describe("public endpoints", () => {
  it("reports health and available sign-in methods", async () => {
    expect(await (await t.app.request("/healthz")).json() as any).toEqual({ status: "ok" });
    expect(await (await t.app.request("/api/config")).json() as any).toEqual({
      signInMethods: { magicLink: true, google: false, apple: false },
      source: { url: "https://github.com/supabody/supabody" },
      legal: {},
    });
  });

  it("names the operator's legal pages and switches error reports on only with a DSN", () => {
    const base = { DATABASE_URL: "postgres://x", PUBLIC_URL: "https://health.example.org", AUTH_SECRET: "x".repeat(32) };
    expect(loadConfig(base).legal).toEqual({ privacyUrl: undefined, termsUrl: undefined });
    expect(loadConfig(base).sentry).toBeUndefined();
    const set = loadConfig({ ...base, PRIVACY_URL: "https://example.org/privacy", TERMS_URL: "https://example.org/terms", SENTRY_DSN: "https://key@o1.ingest.sentry.io/2", SENTRY_ENVIRONMENT: "production" });
    expect(set.legal).toEqual({ privacyUrl: "https://example.org/privacy", termsUrl: "https://example.org/terms" });
    expect(set.sentry).toEqual({ dsn: "https://key@o1.ingest.sentry.io/2", environment: "production" });
    expect(() => loadConfig({ ...base, TERMS_URL: "not a url" })).toThrow(/TERMS_URL/);
  });

  it("names the source of the running version, as the AGPL asks", () => {
    const base = { DATABASE_URL: "postgres://x", PUBLIC_URL: "https://health.example.org", AUTH_SECRET: "x".repeat(32) };
    expect(loadConfig(base).source).toEqual({ url: "https://github.com/supabody/supabody", commit: undefined });
    expect(loadConfig({ ...base, SOURCE_URL: "https://git.example.org/me/supabody", GIT_COMMIT: "0123abcd" }).source).toEqual({ url: "https://git.example.org/me/supabody", commit: "0123abcd" });
    expect(() => loadConfig({ ...base, GIT_COMMIT: "not a commit" })).toThrow(/GIT_COMMIT/);
  });

  it("rejects unauthenticated access to user data", async () => {
    for (const path of ["/api/account", "/api/profile", "/api/consents", "/api/account/export"]) {
      expect((await t.app.request(path)).status, path).toBe(401);
    }
  });

  it("returns JSON 404 for unknown API paths", async () => {
    expect((await t.app.request("/api/nope")).status).toBe(404);
  });
});

describe("signed-in user", () => {
  it("signs in by magic link and reads the account", async () => {
    const api = await t.signIn("ada@example.com");
    const account = await (await api("/api/account")).json() as any;
    expect(account).toMatchObject({ email: "ada@example.com" });
    expect(account.id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("starts with the default profile and applies partial updates", async () => {
    const api = await t.signIn("ada@example.com");
    expect(await (await api("/api/profile")).json() as any).toMatchObject({ timeZone: "UTC", unitSystem: "metric", birthDate: null });

    const first = await api("/api/profile", {
      method: "PATCH",
      body: JSON.stringify({ displayName: "Ada", birthDate: "1990-12-10", timeZone: "Europe/Berlin", country: "DE" }),
    });
    expect(first.status).toBe(200);

    const second = await api("/api/profile", { method: "PATCH", body: JSON.stringify({ unitSystem: "imperial", city: null }) });
    expect(await second.json() as any).toEqual({
      displayName: "Ada",
      birthDate: "1990-12-10",
      sex: null,
      gender: null,
      city: null,
      country: "DE",
      timeZone: "Europe/Berlin",
      unitSystem: "imperial",
      weightUnit: null,
      lengthUnit: null,
      weightStepKg: null,
      alcoholTracking: false,
      alcoholUnit: "us",
      widgetsEnabled: true,
      widgetsExpanded: false,
    });
  });

  it("rejects invalid profile data", async () => {
    const api = await t.signIn("ada@example.com");
    const response = await api("/api/profile", { method: "PATCH", body: JSON.stringify({ timeZone: "Nowhere/Land" }) });
    expect(response.status).toBe(400);
    expect((await response.json() as any).error).toBe("invalid_body");
  });

  it("keeps a consent history and reports the latest decision per category", async () => {
    const api = await t.signIn("ada@example.com");
    await api("/api/consents", { method: "POST", body: JSON.stringify({ category: "activity", granted: true }) });
    await api("/api/consents", { method: "POST", body: JSON.stringify({ category: "sleep", granted: true }) });
    const latest = await (
      await api("/api/consents", { method: "POST", body: JSON.stringify({ category: "activity", granted: false }) })
    ).json() as any;
    const byCategory = Object.fromEntries(latest.consents.map((c: { category: string; granted: boolean }) => [c.category, c.granted]));
    expect(byCategory).toEqual({ activity: false, sleep: true });

    const exported = await (await api("/api/account/export")).json() as any;
    expect(exported.consentHistory).toHaveLength(3);
    expect(exported.profile.displayName).toBe("Ada");
    expect(exported.account.email).toBe("ada@example.com");
  });

  it("keeps users' data separate", async () => {
    const other = await t.signIn("grace@example.com");
    expect((await (await other("/api/profile")).json() as any).displayName).toBeNull();
    expect((await (await other("/api/consents")).json() as any).consents).toEqual([]);
  });

  it("deletes the account only with the matching email, and removes all data", async () => {
    const api = await t.signIn("ada@example.com");
    const wrong = await api("/api/account", { method: "DELETE", body: JSON.stringify({ confirmEmail: "someone@else.com" }) });
    expect(wrong.status).toBe(400);

    const right = await api("/api/account", { method: "DELETE", body: JSON.stringify({ confirmEmail: "Ada@Example.com" }) });
    expect(await right.json() as any).toEqual({ deleted: true });
    expect((await api("/api/account")).status).toBe(401);

    const counts = await t.db.execute(
      "select (select count(*) from profiles)::int as profiles, (select count(*) from consent_events)::int as consents, (select count(*) from users)::int as users",
    );
    expect(counts.rows[0]).toEqual({ profiles: 0, consents: 0, users: 1 });
  });
});
