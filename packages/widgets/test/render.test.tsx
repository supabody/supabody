import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { WIDGETS, WIDGET_KEYS, WIDGET_META_KEY } from "@supabody/shared";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { niceCeil } from "../src/lib/charts.js";
import { statusText, weight, withUnit } from "../src/lib/format.js";
import { type ViewProps, type WidgetPrefs, readPrefs } from "../src/lib/host.js";
import { common } from "../src/lib/strings.js";
import { widget as goalProgress } from "../src/widgets/goal-progress/View.js";
import { strings as goalStrings } from "../src/widgets/goal-progress/strings.js";
import { widget as mealLogged } from "../src/widgets/meal-logged/View.js";
import { strings as mealStrings } from "../src/widgets/meal-logged/strings.js";
import { widget as mealPlan } from "../src/widgets/meal-plan/View.js";
import { strings as planStrings } from "../src/widgets/meal-plan/strings.js";
import { widget as digest } from "../src/widgets/nutrition-digest/View.js";
import { strings as digestStrings } from "../src/widgets/nutrition-digest/strings.js";
import { widget as summary } from "../src/widgets/nutrition-summary/View.js";
import { strings as summaryStrings } from "../src/widgets/nutrition-summary/strings.js";
import { widget as trends } from "../src/widgets/nutrition-trends/View.js";
import { strings as trendStrings } from "../src/widgets/nutrition-trends/strings.js";
import { widget as weightTrend } from "../src/widgets/weight-trend/View.js";
import { strings as weightStrings } from "../src/widgets/weight-trend/strings.js";

/**
 * The widgets drawn from recorded tool results (fixtures/, written by the server's
 * widget test from real tool calls). Drawn to markup without a browser; the browser
 * test covers the host connection, themes and interaction.
 */

interface Recorded {
  structuredContent: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- fixtures are altered field by field
  _meta?: Record<string, unknown>;
}
const root = path.resolve(import.meta.dirname, "..");
const fixture = (name: string): Recorded => JSON.parse(readFileSync(path.join(root, "fixtures", `${name}.json`), "utf8")) as Recorded;

interface Definition<Data> {
  accepts: (value: unknown) => value is Data;
  View: (props: ViewProps<Data>) => ReactNode;
}
function draw<Data>(widget: Definition<Data>, recorded: Recorded, extra: Omit<Partial<ViewProps<Data>>, "prefs"> & { prefs?: Partial<WidgetPrefs> } = {}): string {
  expect(widget.accepts(recorded.structuredContent)).toBe(true);
  const prefs = { ...readPrefs(recorded._meta), ...extra.prefs };
  // Entities back to characters, so the checks read like the screen.
  return renderToStaticMarkup(<widget.View data={recorded.structuredContent as Data} {...extra} prefs={prefs} />)
    .replaceAll("&#x27;", "'")
    .replaceAll("&amp;", "&");
}
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

describe("the widget list", () => {
  it("has one source folder per key the server knows, and one text table per widget", () => {
    const folders = readdirSync(path.join(root, "src/widgets")).filter((name) => existsSync(path.join(root, "src/widgets", name, "main.tsx")));
    expect(folders.sort()).toEqual([...WIDGET_KEYS].sort());
    for (const key of WIDGET_KEYS) {
      expect(existsSync(path.join(root, "src/widgets", key, "strings.ts")), key).toBe(true);
      expect(WIDGETS[key].title.length).toBeGreaterThan(0);
    }
  });

  it("uses no wording that advises, scores or judges", () => {
    const tables = [common, goalStrings, mealStrings, digestStrings, summaryStrings, trendStrings, weightStrings];
    const values = (value: unknown): string[] => (typeof value === "string" ? [value] : typeof value === "object" && value !== null ? Object.values(value).flatMap(values) : []);
    const words = values(tables).join(" | ").toLowerCase();
    for (const banned of ["should", "good", "bad", "great", "well done", "healthy", "unhealthy", "too much", "too little", "score", "cheat", "failed", "warning", "recommend", "try to", "keep it up", "on track"]) {
      expect(new RegExp(`\\b${banned}\\b`).test(words), banned).toBe(false);
    }
  });
});

describe("display preferences sent beside a result", () => {
  it("are read when present and defaulted when a host drops or mangles them", () => {
    expect(readPrefs({ [WIDGET_META_KEY]: { v: 1, widget: "weight-trend", expanded: true, weightUnit: "lb", data: { a: 1 } } })).toEqual({ expanded: true, weightUnit: "lb", extra: { a: 1 } });
    for (const dropped of [undefined, null, "x", {}, { [WIDGET_META_KEY]: null }, { [WIDGET_META_KEY]: { v: 2, expanded: true } }, { [WIDGET_META_KEY]: { v: 1, expanded: "yes", weightUnit: "stone", data: [] } }]) {
      expect(readPrefs(dropped)).toEqual({ expanded: false, weightUnit: null, extra: {} });
    }
  });
});

describe("figures", () => {
  it("show water in litres from a litre up, grams under ten with a decimal, and weight in the user's unit", () => {
    expect(withUnit(1500, "ml")).toBe("1.5 l");
    expect(withUnit(500, "ml")).toBe("500 ml");
    expect(withUnit(9.5, "g")).toBe("9.5 g");
    expect(withUnit(2140.4, "kcal")).toBe("2,140 kcal");
    expect(weight(78.3, "kg")).toBe("78.3 kg");
    expect(weight(78.3, "lb")).toBe("172.6 lb");
    expect(weight(-0.34, "kg", true)).toBe("−0.3 kg");
    expect(weight(0.02, "kg", true)).toBe("±0.0 kg");
  });

  it("describe where a figure stands in the tool's terms, and never give a limit an allowance", () => {
    expect(statusText({ kind: "target", status: "to_go", remaining: 94 }, "g")).toBe("94 g to go");
    expect(statusText({ kind: "target", status: "reached" }, "g")).toBe("Target reached");
    expect(statusText({ kind: "limit", status: "under" }, "g")).toBe("Under the limit");
    expect(statusText({ kind: "limit", status: "over", over: 12 }, "g")).toBe("12 g over the limit");
    expect(statusText({ kind: "budget", status: "under", remaining: 1740 }, "kcal")).toBe("1,740 kcal left");
    expect(statusText({ kind: "budget", status: "over", over: 150 }, "kcal")).toBe("150 kcal over the budget");
    expect(statusText({ kind: "limit", status: "not_recorded" }, "mg")).toBe("Not recorded");
    expect(statusText({ kind: "limit", status: "unknown" }, "mg")).toBe("Some items have no figure");
  });

  it("round a chart's top to a clean number", () => {
    expect(niceCeil(2214)).toBe(2500);
    expect(niceCeil(95)).toBe(100);
    expect(niceCeil(0)).toBe(1);
  });
});

describe("nutrition summary", () => {
  it("draws one day against the goals", () => {
    const out = text(draw(summary, fixture("nutrition-summary-day")));
    expect(out).toContain("460 kcal");
    expect(out).toContain("1,740 kcal left");
    expect(out).toContain("Protein 16 g · target 110 g");
    expect(out).toContain("Figures are estimates.");
  });

  it("names a missing figure as not recorded and never draws it as zero", () => {
    const recorded = fixture("nutrition-summary-day");
    delete recorded.structuredContent.days[0].totals.fibreG;
    recorded.structuredContent.goalProgress.fibreG = { kind: "target", goal: 30, status: "not_recorded" };
    recorded.structuredContent.days[0].incomplete = ["sodiumMg"];
    recorded.structuredContent.goalProgress.sodiumMg.actualIsIncomplete = true;
    const markup = draw(summary, recorded, { prefs: { expanded: true } });
    const out = text(markup);
    expect(out).toContain("Fibre not recorded · target 30 g");
    expect(out).toContain("Sodium at least 150 mg");
    expect(out).not.toMatch(/Fibre 0 g/);
    // No bar for a figure that is not there.
    expect(markup).not.toContain('aria-label="Fibre"');
    expect(markup).toContain('role="meter" aria-label="Protein"');
  });

  it("shows alcohol only when the result carries it", () => {
    const recorded = fixture("nutrition-summary-day");
    expect(draw(summary, recorded, { prefs: { expanded: true } })).not.toContain("Alcohol");
    recorded.structuredContent.days[0].totals.alcoholG = 14;
    expect(text(draw(summary, recorded, { prefs: { expanded: true } }))).toContain("Alcohol 14 g");
  });

  it("draws a range as averages with a chart that leaves days without meals empty", () => {
    const recorded = fixture("nutrition-summary-range");
    const markup = draw(summary, recorded);
    const out = text(markup);
    expect(out).toContain("of 14 days with meals");
    expect(out).toContain("Average energy per day");
    expect(markup).toContain('role="img"');
    const slots = markup.match(/class="slot"/g)!.length;
    const columns = markup.match(/class="column"/g)!.length;
    expect(slots).toBe(14);
    expect(columns).toBe(recorded.structuredContent.days.filter((day: { meals: number }) => day.meals > 0).length);
    expect(columns).toBeLessThan(slots);
  });

  it("says so when nothing is logged", () => {
    expect(text(draw(summary, fixture("empty-nutrition-summary")))).toContain("Nothing is logged for this day.");
  });
});

describe("meal saved", () => {
  it("shows the meal and the day against the goals sent beside the result", () => {
    const out = text(draw(mealLogged, fixture("meal-logged"), { prefs: { expanded: true } }));
    expect(out).toContain("Porridge with banana 460 kcal");
    expect(out).toContain("The day so far against your goals");
    expect(out).toContain("94 g to go");
    expect(out).toContain("Coffee with milk");
  });

  it("lists the day's figures plainly without goals or when the host drops the extra data", () => {
    expect(text(draw(mealLogged, fixture("meal-logged-no-goals")))).toContain("Fibre not recorded");
    const recorded = fixture("meal-logged");
    delete recorded._meta;
    const out = text(draw(mealLogged, recorded));
    expect(out).toContain("The day so far");
    expect(out).not.toContain("against your goals");
  });
});

describe("goal progress", () => {
  it("groups the budget, targets and limits and shows weight in the user's unit", () => {
    const recorded = fixture("goal-progress");
    const out = text(draw(goalProgress, recorded));
    expect(out).toContain("Energy budget");
    expect(out).toContain("Targets to reach");
    expect(out).toContain("Limits");
    expect(out).toContain("78.3 kg");
    expect(text(draw(goalProgress, recorded, { prefs: { weightUnit: "lb" } }))).toContain("172.6 lb");
  });

  it("opens the table of every goal when the user prefers details shown", () => {
    const recorded = fixture("goal-progress");
    expect(draw(goalProgress, recorded)).not.toContain("<table");
    expect(draw(goalProgress, recorded, { prefs: { expanded: true } })).toContain("<table");
  });

  it("says when no goals applied", () => {
    expect(text(draw(goalProgress, fixture("empty-goal-progress")))).toContain("No nutrition goals applied on this day.");
  });
});

describe("nutrition trends", () => {
  it("starts on energy over 7 days and lists the periods that came with the result", () => {
    const recorded = fixture("nutrition-trends");
    const markup = draw(trends, recorded);
    const out = text(markup);
    expect(out).toContain("Average per day");
    expect(markup.match(/class="slot"/g)!.length).toBe(7);
    expect(out).toContain("Averages by period: Energy");
    expect(out).toContain("Week of");
    // No way to ask for another grouping unless the host relays tool calls.
    expect(markup).not.toContain('aria-label="Group by"');
    expect(draw(trends, recorded, { reload: () => undefined })).toContain('aria-label="Group by"');
  });

  it("says so when nothing is logged", () => {
    expect(text(draw(trends, fixture("empty-nutrition-trends")))).toContain("Nothing is logged in the 30 days up to this date.");
  });
});

describe("weight trend", () => {
  it("draws readings and trend from the series sent beside the result", () => {
    const recorded = fixture("weight-trend");
    const markup = draw(weightTrend, recorded);
    expect(text(markup)).toContain("78.3 kg");
    expect(markup.match(/class="dot"/g)!.length).toBe(recorded.structuredContent.daysWithReadings);
    expect(markup).toContain("<path");
  });

  it("draws no chart and says why when the host dropped the series, and offers ranges only through a host that relays calls", () => {
    const recorded = fixture("weight-trend");
    delete recorded._meta;
    const markup = draw(weightTrend, recorded);
    expect(text(markup)).toContain("The single readings were not sent with this result");
    expect(markup).not.toContain('aria-label="Window"');
    expect(draw(weightTrend, recorded, { reload: () => undefined })).toContain('aria-label="Window"');
  });

  it("says when there are no readings", () => {
    expect(text(draw(weightTrend, fixture("empty-weight-trend")))).toContain("No weight readings in this window.");
  });
});

describe("nutrition digest", () => {
  it("draws a day with the tool's status per goal, and a range with the days met", () => {
    expect(text(draw(digest, fixture("nutrition-digest-day")))).toContain("130 kcal left");
    const out = text(draw(digest, fixture("nutrition-digest-range"), { prefs: { expanded: true } }));
    expect(out).toContain("met on 1 of 6 days, over on 2");
    expect(out).toContain("Logging habits");
    expect(out).toContain("Compared with");
  });

  it("relays highlights in the tool's own words and adds none", () => {
    const recorded = fixture("nutrition-digest-range");
    const out = text(draw(digest, recorded));
    for (const highlight of recorded.structuredContent.highlights) expect(out).toContain(highlight.text);
  });

  it("says when no meal is logged", () => {
    expect(text(draw(digest, fixture("empty-nutrition-digest")))).toContain("No meal is logged for this day.");
  });
});

describe("meal plan", () => {
  it("lists the planned meals by day with each day's projection, and the plans that were never logged", () => {
    const out = text(draw(mealPlan, fixture("meal-plan")));
    expect(out).toContain("Salmon with potatoes");
    expect(out).toContain("19:00 · Dinner");
    expect(out).toContain(planStrings.sometime);
    expect(out).toContain(planStrings.projection);
    expect(out).toContain("1,140 kcal from 2 meals");
    expect(out).toContain(planStrings.missedTitle);
    expect(out).toContain("Pasta");
    expect(out).toContain(planStrings.missed);
  });

  it("says when meals were just planned, and opens the table when the user prefers details shown", () => {
    const recorded = fixture("meal-plan-planned");
    expect(text(draw(mealPlan, recorded))).toContain(planStrings.planned);
    expect(draw(mealPlan, recorded)).not.toContain("<table");
    expect(draw(mealPlan, recorded, { prefs: { expanded: true } })).toContain("<table");
  });

  it("says when nothing is planned", () => {
    expect(text(draw(mealPlan, fixture("empty-meal-plan")))).toContain(planStrings.nothingPlanned);
  });
});
