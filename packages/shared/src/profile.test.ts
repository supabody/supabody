import { describe, expect, it } from "vitest";
import { defaultProfile, profileSchema, profileUpdateSchema } from "./profile.js";

describe("profileSchema", () => {
  it("accepts the default profile", () => {
    expect(profileSchema.parse(defaultProfile)).toEqual(defaultProfile);
  });

  it("rejects unknown time zones and malformed dates", () => {
    expect(profileUpdateSchema.safeParse({ timeZone: "Mars/Olympus" }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ birthDate: "12/02/1990" }).success).toBe(false);
    expect(profileUpdateSchema.safeParse({ country: "Germany" }).success).toBe(false);
  });

  it("accepts a partial update", () => {
    expect(profileUpdateSchema.parse({ timeZone: "Europe/Berlin", country: "DE" })).toEqual({
      timeZone: "Europe/Berlin",
      country: "DE",
    });
  });
});
