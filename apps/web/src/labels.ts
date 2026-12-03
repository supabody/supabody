/**
 * Plain names for the training numbers, used on every screen so they cannot drift apart.
 * The numbers are the usual ones (CTL, ATL, TSB, TSS); only the words are friendlier.
 * Assistants keep the field names of the API.
 */
export const LABELS = {
  fitness: { label: "Fitness", hint: "Your training over the last 6 weeks" },
  fatigue: { label: "Tiredness", hint: "Your training over the last week" },
  form: { label: "Freshness", hint: "Fitness minus tiredness: below zero means you are carrying fatigue" },
  load: { label: "Training load", hint: "An hour at your threshold is 100" },
  bestPower: { label: "Best power" },
  bestTimes: { label: "Best times" },
  hrv: { label: "Heart-rate variability (HRV)" },
} as const;
