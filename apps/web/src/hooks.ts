import { preferredWeightUnit } from "@supabody/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";
import type { Units } from "./format.js";

/** The unit system from the user's profile; metric until it has loaded. */
export function useUnits(): Units {
  return useQuery({ queryKey: ["profile"], queryFn: api.profile }).data?.unitSystem ?? "metric";
}

/** The unit system to show weights in (body weight, lifted weight): the profile's own weight unit when set, else its unit system. */
export function useWeightUnits(): Units {
  const profile = useQuery({ queryKey: ["profile"], queryFn: api.profile }).data;
  return profile && preferredWeightUnit(profile) === "lb" ? "imperial" : "metric";
}

export function addDays(localDate: string, days: number): string {
  const date = new Date(`${localDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
