import { describe, expect, it } from "vitest";
import { sourceLabel } from "./attribution.js";

describe("source labels", () => {
  it("name a Garmin device the way Garmin's brand guidelines ask", () => {
    expect(sourceLabel("garmin", "Forerunner 965")).toBe("Garmin Forerunner 965");
    expect(sourceLabel("garmin", "Garmin Index S2")).toBe("Garmin Index S2");
    expect(sourceLabel("garmin", null)).toBe("Garmin");
    expect(sourceLabel("garmin", "  ")).toBe("Garmin");
  });
  it("name other sources plainly", () => {
    expect(sourceLabel("intervals_icu")).toBe("Intervals.icu");
    expect(sourceLabel("file", "Edge 540")).toBe("Uploaded file (Edge 540)");
    expect(sourceLabel("something_new")).toBe("something_new");
  });
});
