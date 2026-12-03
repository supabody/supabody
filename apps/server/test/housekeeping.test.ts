import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { events, rawPayloads, verifications } from "../src/db/schema/index.js";
import { purgeRawPayloads, runHousekeeping } from "../src/jobs/housekeeping.js";
import { buildFit } from "./fixtures.js";
import { startTestApp } from "./harness.js";

/* eslint-disable @typescript-eslint/no-explicit-any -- API results are checked field by field */
let t: Awaited<ReturnType<typeof startTestApp>>;
beforeAll(async () => {
  t = await startTestApp();
});
afterAll(() => t.stop());

const DAY = 86_400_000;
const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

async function uploadRide(api: Awaited<ReturnType<typeof t.signIn>>, start: Date) {
  const fit = buildFit({ start, seconds: 1800, power: () => 180, heartRate: () => 140 });
  const response = await api("/api/imports?filename=ride.fit", { method: "PUT", body: fit as never, headers: { "content-type": "application/octet-stream" } });
  expect(response.status).toBe(200);
  return (await response.json()) as { accepted: number; alreadyImported: number };
}

describe("raw payload retention", () => {
  it("deletes old provider payloads, keeps recent ones and never deletes uploaded files", async () => {
    const { api, userId } = await t.createUser("retention@example.com", ["activity"]);
    expect((await uploadRide(api, new Date("2026-03-01T07:00:00Z"))).accepted).toBe(1);
    const [upload] = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId));
    // The upload is far older than the retention period.
    await t.db.update(rawPayloads).set({ receivedAt: daysAgo(400) }).where(eq(rawPayloads.id, upload!.id));

    const payload = (hash: string, receivedAt: Date, extra: Partial<typeof rawPayloads.$inferInsert> = {}) => ({ userId, provider: "garmin", kind: "activities", contentHash: hash, json: [{ summaryId: hash }], status: "processed" as const, receivedAt, ...extra });
    const stored = await t.db
      .insert(rawPayloads)
      .values([
        payload("old-response", daysAgo(91)),
        payload("old-webhook-never-processed", daysAgo(200), { status: "pending" }),
        payload("old-provider-file", daysAgo(120), { provider: "intervals", kind: "fit", json: null, file: Buffer.from("fit bytes"), filename: "i1.fit" }),
        payload("recent-response", daysAgo(89)),
      ])
      .returning({ id: rawPayloads.id, contentHash: rawPayloads.contentHash });
    const idOf = (hash: string) => stored.find((row) => row.contentHash === hash)!.id;

    // A workout made from a payload keeps a pointer to it.
    const [workout] = await t.db.select().from(events).where(eq(events.userId, userId));
    expect(workout!.rawPayloadId).toBe(upload!.id);
    await t.db.update(events).set({ rawPayloadId: idOf("old-response") }).where(eq(events.id, workout!.id));

    // Switched off: nothing goes.
    expect(await purgeRawPayloads(t.db, null)).toBe(0);
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId))).toHaveLength(5);

    expect(await purgeRawPayloads(t.db, 90)).toBe(3);
    const left = await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId));
    expect(left.map((row) => row.contentHash).sort()).toEqual([upload!.contentHash, "recent-response"].sort());
    expect(await purgeRawPayloads(t.db, 90)).toBe(0);

    // The workout is still there and readable; only its pointer to the payload is cleared.
    const [after] = await t.db.select().from(events).where(eq(events.id, workout!.id));
    expect(after!.rawPayloadId).toBeNull();
    const activities = ((await (await api("/api/data/activities?limit=5&offset=0")).json()) as any).activities;
    expect(activities).toHaveLength(1);
    expect((await api(`/api/data/activities/${activities[0].id}`)).status).toBe(200);

    // The import list and the duplicate check still know the uploaded file.
    const imports = ((await (await api("/api/imports")).json()) as any).imports;
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({ filename: "ride.fit", status: "processed" });
    expect(await uploadRide(api, new Date("2026-03-01T07:00:00Z"))).toMatchObject({ accepted: 0, alreadyImported: 1 });

    // The export lists what is left and still builds.
    const exported = (await (await api("/api/account/export")).json()) as any;
    expect(exported.receivedPayloads.map((row: any) => row.contentHash).sort()).toEqual([upload!.contentHash, "recent-response"].sort());
    expect(exported.workouts).toHaveLength(1);
  });

  it("takes a provider payload again after its stored copy was deleted", async () => {
    const { userId } = await t.createUser("retention-again@example.com", ["activity"]);
    const row = { userId, provider: "garmin", kind: "dailies", contentHash: "same-content", json: [{ steps: 1 }], status: "processed" as const };
    await t.db.insert(rawPayloads).values({ ...row, receivedAt: daysAgo(100) });
    expect(await t.db.insert(rawPayloads).values(row).onConflictDoNothing().returning({ id: rawPayloads.id })).toHaveLength(0);
    await purgeRawPayloads(t.db, 90);
    expect(await t.db.insert(rawPayloads).values(row).onConflictDoNothing().returning({ id: rawPayloads.id })).toHaveLength(1);
  });

  it("runs with the hourly clean-up, which also removes expired one-time tokens", async () => {
    const { userId } = await t.createUser("housekeeping@example.com", []);
    await t.db.insert(rawPayloads).values({ userId, provider: "intervals", kind: "wellness", contentHash: "stale", json: [], status: "processed", receivedAt: daysAgo(31) });
    await t.db.insert(verifications).values([
      { identifier: "expired-link", value: "x", expiresAt: daysAgo(1), createdAt: daysAgo(2), updatedAt: daysAgo(2) },
      { identifier: "valid-link", value: "y", expiresAt: new Date(Date.now() + DAY), createdAt: new Date(), updatedAt: new Date() },
    ] as never);

    await runHousekeeping(t.db, { rawPayloadRetentionDays: null });
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId))).toHaveLength(1);
    const identifiers = (await t.db.select().from(verifications)).map((row) => row.identifier);
    expect(identifiers).toContain("valid-link");
    expect(identifiers).not.toContain("expired-link");

    await runHousekeeping(t.db, { rawPayloadRetentionDays: 30 });
    expect(await t.db.select().from(rawPayloads).where(eq(rawPayloads.userId, userId))).toHaveLength(0);
  });
});
