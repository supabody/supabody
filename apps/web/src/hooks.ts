import { useQuery } from "@tanstack/react-query";
import { api } from "./api.js";
import type { Units } from "./format.js";

/** The unit system from the user's profile; metric until it has loaded. */
export function useUnits(): Units {
  return useQuery({ queryKey: ["profile"], queryFn: api.profile }).data?.unitSystem ?? "metric";
}

export function addDays(localDate: string, days: number): string {
  const date = new Date(`${localDate}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}
