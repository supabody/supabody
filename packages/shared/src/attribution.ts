/**
 * How a record's source is named wherever its data is shown, exported or handed to an assistant.
 * Garmin's API brand guidelines ask for "Garmin [device model]" next to every view, export and API
 * response holding data from a Garmin device, or "Garmin" alone when the model is not known.
 */
const PROVIDER_NAMES: Record<string, string> = {
  garmin: "Garmin",
  intervals_icu: "Intervals.icu",
  apple_health: "Apple Health",
  file: "Uploaded file",
  manual: "Manual entry",
  assistant: "AI assistant",
};

export const providerName = (provider: string): string => PROVIDER_NAMES[provider] ?? provider;

export function sourceLabel(provider: string, deviceModel?: string | null): string {
  const model = deviceModel?.trim();
  if (provider === "garmin") return model ? (/^garmin\b/i.test(model) ? model : `Garmin ${model}`) : "Garmin";
  return model ? `${providerName(provider)} (${model})` : providerName(provider);
}

/** The wording for figures computed partly from Garmin device data (training load, readiness, trends). */
export const GARMIN_DERIVED_NOTE = "Insights derived in part from Garmin device-sourced data.";
