import type { ConsentCategory } from "@supabody/shared";
import { appleHealthAdapter } from "./apple-health/index.js";
import { garminAdapter } from "./garmin/index.js";
import { intervalsAdapter } from "./intervals/index.js";
import type { ProviderAdapter, ProviderId } from "./types.js";

export const ADAPTERS: Record<ProviderId, ProviderAdapter> = { garmin: garminAdapter, intervals_icu: intervalsAdapter, apple_health: appleHealthAdapter };
export const isProviderId = (value: string): value is ProviderId => Object.hasOwn(ADAPTERS, value);

/** Uploaded activity files, stored as raw payloads of the pseudo-provider "file". */
const UPLOAD_KINDS: Readonly<Record<string, readonly ConsentCategory[]>> = { fit: ["activity"], gpx: ["activity"], tcx: ["activity"], zip: ["activity"], gz: ["activity"] };

/** The consent categories a stored raw payload of this provider and kind can hold; null when the kind is not known. */
export function rawKindCategories(provider: string, kind: string): readonly ConsentCategory[] | null {
  const kinds = provider === "file" ? UPLOAD_KINDS : isProviderId(provider) ? ADAPTERS[provider].rawKinds : null;
  return kinds && Object.hasOwn(kinds, kind) ? kinds[kind]! : null;
}
