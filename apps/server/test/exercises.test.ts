/* eslint-disable @typescript-eslint/no-explicit-any -- tool results are checked field by field */
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exerciseLibrary, nameScore, searchLibrary } from "../src/exercises/library.js";
import { type Overrides, type WgerExercise, htmlToSteps, nameKey, normaliseCore, normaliseWger, trackingTypeFor } from "../src/exercises/normalise.js";
import { startTestApp } from "./harness.js";

const NO_OVERRIDES: Overrides = { trackingType: {}, wgerMatches: {}, wgerSkip: [] };

describe("exercise import", () => {
  it("derives how sets are logged", () => {
    const entry = (name: string, category: any, equipment: any, force: string | null = null) => trackingTypeFor({ id: name, name, category, equipment, force }, NO_OVERRIDES);
    expect(entry("Barbell Squat", "strength", "barbell", "push")).toBe("weight_reps");
    expect(entry("Pullups", "strength", "bodyweight", "pull")).toBe("bodyweight_reps");
    expect(entry("Plank", "strength", "bodyweight", "static")).toBe("duration");
    expect(entry("Side Plank", "strength", "bodyweight")).toBe("duration");
    expect(entry("Weighted Wall Sit", "strength", "dumbbell")).toBe("weight_duration");
    expect(entry("Sled Push", "strongman", "other", "push")).toBe("weight_distance");
    expect(entry("Rowing, Stationary", "cardio", "machine")).toBe("distance_duration");
    expect(trackingTypeFor({ id: "X", name: "X", category: "strength", equipment: "barbell", force: null }, { ...NO_OVERRIDES, trackingType: { X: "duration" } })).toBe("duration");
  });

  it("compares names regardless of order, plurals and punctuation", () => {
    expect(nameKey("Bench Press - Medium Grip")).toBe(nameKey("medium grip bench press"));
    expect(nameKey("Dumbbell Lunges")).toBe(nameKey("Dumbbell lunge"));
    expect(nameKey("Barbell Curl")).not.toBe(nameKey("Barbell Wrist Curl"));
  });

  it("turns wger's HTML into plain steps", () => {
    expect(htmlToSteps("<ol>\n<li>Stand &amp; brace.</li>\n<li><b>Lift</b> the bar.</li></ol>")).toEqual(["Stand & brace.", "Lift the bar."]);
    expect(htmlToSteps("<p>One.</p><p>Two&nbsp;more.</p>")).toEqual(["One.", "Two more."]);
  });

  it("keeps wger material apart from the core library, credited per item", () => {
    const core = normaliseCore(
      [{ id: "Barbell_Hip_Thrust", name: "Barbell Hip Thrust", force: "push", level: "beginner", mechanic: "compound", equipment: "barbell", primaryMuscles: ["glutes"], secondaryMuscles: ["hamstrings"], instructions: ["Drive."], category: "strength" }],
      NO_OVERRIDES,
    );
    expect(core[0]).toMatchObject({ source: "core", equipment: "barbell", muscleGroup: "legs", trackingType: "weight_reps", credit: { licence: "Unlicense" }, media: [] });

    const authored = { license: 2, license_author: "lifter", author_history: ["lifter", "editor"] };
    const record = (id: number, name: string, extra: Partial<WgerExercise> = {}): WgerExercise => ({
      id, uuid: `u${id}`, license: { id: 2 }, license_author: "owner", category: { id: 9, name: "Legs" }, muscles: [{ id: 8 }], muscles_secondary: [], equipment: [{ id: 1, name: "Barbell" }],
      images: [], videos: [], translations: [{ name, description: "<p>Text.</p>", language: 2, aliases: [], ...authored }], ...extra,
    });
    const wger = normaliseWger(
      [
        // "Hip Thrust" with a barbell is the core exercise: only its picture is used, with its own credit.
        record(1, "Hip Thrust", { images: [{ uuid: "img1", image: "https://wger.de/media/a.jpg", thumbnails: { medium: "https://wger.de/media/a.jpg.400x400_q85.png" }, is_main: true, ...authored }] }),
        record(2, "Cossack Squat", { videos: [{ uuid: "v1", video: "https://wger.de/media/v.mp4", is_main: true, ...authored, license: 3 }] }),
        record(3, "Generated", { images: [{ uuid: "img3", image: "https://wger.de/media/c.jpg", is_main: true, is_ai_generated: true, ...authored }] }),
        { ...record(4, "Only German"), translations: [{ name: "Kniebeuge", description: "", language: 1, aliases: [], ...authored }] },
      ],
      [{ id: 2, short_name: "CC-BY-SA 4", url: "https://creativecommons.org/licenses/by-sa/4.0/" }, { id: 3, short_name: "CC0", url: "https://creativecommons.org/publicdomain/zero/1.0/" }],
      core,
      NO_OVERRIDES,
    );
    expect(wger.stats).toMatchObject({ matched: 1, ownEntries: 2, skipped: 1, images: 1, aiImagesLeftOut: 1 });
    expect(wger.coreMedia.Barbell_Hip_Thrust).toEqual([
      { kind: "image", url: "/exercise-media/wger/img1.png", credit: { licence: "CC-BY-SA 4", licenceUrl: "https://creativecommons.org/licenses/by-sa/4.0/", authors: ["lifter", "editor"], sourceUrl: "https://wger.de/exercise/1/view-base", basedOn: null, changes: "resized to 400 px" } },
    ]);
    expect(wger.downloads).toEqual([{ url: "https://wger.de/media/a.jpg.400x400_q85.png", path: "wger/img1.png" }]);
    const cossack = wger.exercises.find((e) => e.name === "Cossack Squat")!;
    expect(cossack).toMatchObject({ id: "wger_2", source: "wger", instructions: ["Text."], credit: { licence: "CC-BY-SA 4", authors: ["lifter", "editor", "owner"], changes: "HTML formatting removed" } });
    // Videos stay on wger.de and are linked, with their own licence.
    expect(cossack.media).toEqual([{ kind: "video", url: "https://wger.de/media/v.mp4", credit: expect.objectContaining({ licence: "CC0" }) }]);
  });
});

describe("the shipped library", () => {
  it("has both bundles, each entry credited", () => {
    const { all } = exerciseLibrary();
    expect(all.filter((e) => e.source === "core").length).toBeGreaterThan(800);
    expect(all.filter((e) => e.source === "wger").length).toBeGreaterThan(500);
    expect(new Set(all.map((e) => e.id.toLowerCase())).size).toBe(all.length);
    for (const entry of all) {
      expect(entry.credit.licence, entry.id).toMatch(/^(Unlicense|CC-BY-SA [34]|CC-BY 4|CC0)$/);
      // Core text never carries wger material other than credited pictures.
      if (entry.source === "core") expect(entry.media.every((m) => m.credit.sourceUrl?.includes("wger.de")), entry.id).toBe(true);
    }
  });

  it("finds common lifts by everyday names", () => {
    const top = (query: string) => searchLibrary(query, 5).map((hit) => hit.exercise.id);
    expect(top("barbell bench press medium grip")[0]).toBe("Barbell_Bench_Press_-_Medium_Grip");
    expect(top("goblet squat")).toContain("Goblet_Squat");
    expect(top("plank")[0]).toBe("Plank");
    expect(top("xyzzy")).toEqual([]);
    expect(nameScore("db row", "One-Arm Dumbbell Row")).toBe(0);
    expect(nameScore("dumbbell row", "One-Arm Dumbbell Row")).toBeGreaterThan(0.5);
  });
});

describe("exercise tools and pictures", () => {
  let t: Awaited<ReturnType<typeof startTestApp>>;
  beforeAll(async () => {
    t = await startTestApp();
  });
  afterAll(() => t.stop());

  it("mirrors the library into the database at startup", async () => {
    const { rows } = await t.db.execute<{ n: number }>(sql`select count(*)::int as n from exercises`);
    expect(rows[0]!.n).toBe(exerciseLibrary().all.length);
  });

  it("resolves names against the user's own exercises first, then the library", async () => {
    const { api } = await t.createUser("exercises@example.com", ["activity", "assistant_access"]);
    const { call, client } = await t.connectAssistant(api);
    await call("log_strength_workout", { startAt: "2026-11-10T18:00", durationS: 1800, exercises: [{ name: "Goblet Squat", sets: [{ reps: 10, weightKg: 16 }] }, { name: "Banded hip walk", sets: [{ reps: 12 }] }] });

    const result = await call<any>("search_exercises", { queries: ["goblet squat", "hip walk", "nothing like this"] });
    const [squat, walk, none] = result.queries;
    expect(squat.results[0]).toMatchObject({ exerciseId: "Goblet_Squat", source: "recent", lastDate: "2026-11-10", trackingType: "weight_reps" });
    expect(squat.results.filter((r: any) => r.exerciseId === "Goblet_Squat")).toHaveLength(1);
    expect(walk.results[0]).toMatchObject({ exerciseId: "banded_hip_walk", name: "Banded hip walk", source: "recent" });
    expect(none).toMatchObject({ results: [], hint: expect.stringContaining("plain name") });
    await expect(call("search_exercises", {})).rejects.toThrow(/query/);

    const library = await call<any>("get_exercise", { exerciseId: "goblet_squat" });
    expect(library).toMatchObject({ found: true, exerciseId: "Goblet_Squat", source: "core", credit: { licence: "Unlicense" }, yourHistory: { sessions: 1, lastDate: "2026-11-10" } });
    expect(library.instructions.length).toBeGreaterThan(0);
    expect(await call("get_exercise", { exerciseId: "banded_hip_walk" })).toMatchObject({ found: true, source: "custom", name: "Banded hip walk" });
    expect(await call("get_exercise", { exerciseId: "no_such_thing" })).toEqual({ found: false });

    // Pictures are linked absolutely and served with their licence kept in the library.
    const pictured = exerciseLibrary().all.find((e) => e.media.some((m) => m.kind === "image"))!;
    const detail = await call<any>("get_exercise", { exerciseId: pictured.id });
    const image = detail.media.find((m: any) => m.kind === "image");
    expect(image.url).toMatch(/^http:\/\/localhost:3000\/exercise-media\/wger\//);
    expect(image.credit.licence).toMatch(/^CC/);
    const served = await t.app.request(new URL(image.url).pathname);
    expect(served.status).toBe(200);
    expect(served.headers.get("cache-control")).toContain("max-age");
    expect((await t.app.request("/exercise-media/wger/missing.png")).status).toBe(404);
    expect((await t.app.request("/exercise-media/../overrides.json")).status).toBe(404);
    await client.close();
  });
});
