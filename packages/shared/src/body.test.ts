import { describe, expect, it } from "vitest";
import { TAPE_SITES, cmFrom, cmTo, kgFrom, kgTo, preferredLengthUnit, preferredWeightUnit } from "./body.js";
import { METRIC_TYPES, metricByCode } from "./metrics.js";
import { defaultProfile, profileUpdateSchema } from "./profile.js";

describe("body units", () => {
  it("converts pounds and inches exactly", () => {
    expect(kgFrom(100, "lb")).toBeCloseTo(45.359237, 9);
    expect(kgTo(45.359237, "lb")).toBeCloseTo(100, 9);
    expect(kgFrom(72.4, "kg")).toBe(72.4);
    expect(cmFrom(10, "in")).toBeCloseTo(25.4, 9);
    expect(cmTo(25.4, "in")).toBeCloseTo(10, 9);
  });

  it("follows the unit system until the user chooses a unit of their own", () => {
    expect(preferredWeightUnit(defaultProfile)).toBe("kg");
    expect(preferredLengthUnit(defaultProfile)).toBe("cm");
    const imperial = { ...defaultProfile, unitSystem: "imperial" as const };
    expect(preferredWeightUnit(imperial)).toBe("lb");
    expect(preferredLengthUnit(imperial)).toBe("in");
    // Someone who runs in miles but weighs in kilograms.
    expect(preferredWeightUnit({ ...imperial, weightUnit: "kg" })).toBe("kg");
    expect(preferredLengthUnit({ ...defaultProfile, lengthUnit: "in" })).toBe("in");
  });

  it("accepts the two unit choices in a profile update and refuses others", () => {
    expect(profileUpdateSchema.parse({ weightUnit: "lb", lengthUnit: null })).toEqual({ weightUnit: "lb", lengthUnit: null });
    expect(profileUpdateSchema.safeParse({ weightUnit: "stone" }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ lengthUnit: "mm" }).success).toBe(false);
  });
});

describe("tape measurement metrics", () => {
  it("are nine body metrics in centimetres with ids 51 to 59", () => {
    expect(TAPE_SITES).toHaveLength(9);
    const types = TAPE_SITES.map((code) => metricByCode(code)!);
    expect(types.map((type) => type.id)).toEqual([51, 52, 53, 54, 55, 56, 57, 58, 59]);
    for (const type of types) expect(type).toMatchObject({ unit: "cm", kind: "instant", category: "body" });
  });

  it("leave every metric id and code unique", () => {
    expect(new Set(METRIC_TYPES.map((type) => type.id)).size).toBe(METRIC_TYPES.length);
    expect(new Set(METRIC_TYPES.map((type) => type.code)).size).toBe(METRIC_TYPES.length);
  });
});
