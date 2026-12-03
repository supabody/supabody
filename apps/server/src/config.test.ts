import { describe, expect, it } from "vitest";
import { loadConfig } from "./config.js";

const base = {
  DATABASE_URL: "postgres://u:p@localhost/db",
  PUBLIC_URL: "https://dynadash.example/",
  AUTH_SECRET: "x".repeat(32),
};

describe("loadConfig", () => {
  it("applies defaults and treats empty optional variables as unset", () => {
    const config = loadConfig({ ...base, SMTP_URL: "", GOOGLE_CLIENT_ID: "" });
    expect(config).toMatchObject({ port: 3000, role: "all", publicUrl: "https://dynadash.example" });
    expect(config.smtpUrl).toBeUndefined();
    expect(config.google).toBeUndefined();
  });

  it("enables a social provider only when both id and secret are set", () => {
    expect(loadConfig({ ...base, GOOGLE_CLIENT_ID: "id" }).google).toBeUndefined();
    expect(loadConfig({ ...base, GOOGLE_CLIENT_ID: "id", GOOGLE_CLIENT_SECRET: "s" }).google).toEqual({ clientId: "id", clientSecret: "s" });
  });

  it("keeps provider payloads for 90 days unless told otherwise, and 0 means for good", () => {
    expect(loadConfig(base).rawPayloadRetentionDays).toBe(90);
    expect(loadConfig({ ...base, RAW_PAYLOAD_RETENTION_DAYS: "" }).rawPayloadRetentionDays).toBe(90);
    expect(loadConfig({ ...base, RAW_PAYLOAD_RETENTION_DAYS: "30" }).rawPayloadRetentionDays).toBe(30);
    expect(loadConfig({ ...base, RAW_PAYLOAD_RETENTION_DAYS: "0" }).rawPayloadRetentionDays).toBeNull();
    expect(() => loadConfig({ ...base, RAW_PAYLOAD_RETENTION_DAYS: "-1" })).toThrowError(/RAW_PAYLOAD_RETENTION_DAYS/);
    expect(() => loadConfig({ ...base, RAW_PAYLOAD_RETENTION_DAYS: "soon" })).toThrowError(/RAW_PAYLOAD_RETENTION_DAYS/);
  });

  it("names every invalid variable", () => {
    expect(() => loadConfig({ PUBLIC_URL: "nope", AUTH_SECRET: "short" })).toThrowError(/DATABASE_URL[\s\S]*PUBLIC_URL[\s\S]*AUTH_SECRET/);
  });
});
