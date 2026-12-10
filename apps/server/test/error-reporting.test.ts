import { afterEach, describe, expect, it } from "vitest";
import { buildEvent, initErrorReporting, reportError, scrubMessage } from "../src/errors.js";

/** The privacy policy says error reports carry no personal or health data. */
describe("error reports", () => {
  afterEach(() => initErrorReporting(undefined));

  it("keep no email address, value, id, token or number from the message", () => {
    expect(scrubMessage('duplicate key value violates unique constraint "users_email_key": Key (email)=(ada@example.com) already exists')).toBe(
      'duplicate key value violates unique constraint "users_email_key": Key (email)=([value]) already exists',
    );
    expect(scrubMessage("No user ada.lovelace+fit@example.co.uk")).toBe("No user [email]");
    expect(scrubMessage("weight 71.2 kg for 0b1c4d2e-1f2a-4b3c-8d4e-5f6a7b8c9d0e on 2026-12-09")).toBe("weight [n] kg for [id] on [n]-[n]-[n]");
    expect(scrubMessage("Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9 rejected")).toBe("Bearer [token] rejected");
  });

  it("hold only the error, its stack and where it happened", () => {
    const error = new Error("Sleep for ada@example.com failed", { cause: new TypeError("bad value 42") });
    const event = buildEvent(error, { route: "POST /api/consents" }, { environment: "production", release: "abc1234" });
    expect(Object.keys(event).sort()).toEqual(["environment", "event_id", "exception", "level", "platform", "release", "tags", "timestamp"]);
    expect(event.tags).toEqual({ route: "POST /api/consents" });
    expect(event.exception.values.map((value) => [value.type, value.value])).toEqual([
      ["TypeError", "bad value [n]"],
      ["Error", "Sleep for [email] failed"],
    ]);
    const frame = event.exception.values[1]!.stacktrace.frames.at(-1)!;
    expect(frame.filename).toMatch(/^apps\/server\/test\/error-reporting\.test\.ts$/);
    expect(frame.in_app).toBe(true);
  });

  it("are sent to the project's envelope address only when a DSN is set", async () => {
    const sent: Array<{ url: string; init: RequestInit }> = [];
    const http: typeof fetch = async (url, init = {}) => {
      sent.push({ url: String(url), init });
      return new Response(null, { status: 200 });
    };
    reportError(new Error("before"));
    initErrorReporting({ dsn: "https://publickey@o123.ingest.de.sentry.io/456", environment: "test", http });
    reportError(new Error("Profile of ada@example.com"), { job: "provider-sync" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://o123.ingest.de.sentry.io/api/456/envelope/");
    expect((sent[0]!.init.headers as Record<string, string>)["x-sentry-auth"]).toContain("sentry_key=publickey");
    const [, item, event] = String(sent[0]!.init.body).split("\n");
    expect(JSON.parse(item!)).toEqual({ type: "event" });
    expect(String(sent[0]!.init.body)).not.toContain("ada@example.com");
    expect(JSON.parse(event!).tags).toEqual({ job: "provider-sync" });
  });

  it("refuse a DSN that is not one", () => {
    expect(() => initErrorReporting({ dsn: "https://sentry.io/" })).toThrow(/not a Sentry DSN/);
  });
});
