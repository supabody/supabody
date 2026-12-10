import { GARMIN_DERIVED_NOTE } from "@supabody/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api.js";

/**
 * The attribution Garmin's API brand guidelines ask for, placed directly under the heading of a
 * view: "Garmin [device model]" where the view shows Garmin data (`shows`: any shown item's source
 * is garmin), or a note that figures are derived in part from Garmin data (`derived`: the user has
 * Garmin data and the view computes from all their data). Nothing when no Garmin data is involved.
 */
export function GarminAttribution({ sources, derived = false }: { sources?: ReadonlyArray<string | null | undefined>; derived?: boolean }) {
  const attribution = useQuery({ queryKey: ["attribution"], queryFn: api.attribution, staleTime: 5 * 60_000 });
  const devices = attribution.data?.garmin;
  if (!devices) return null;
  const shows = sources?.includes("garmin") ?? false;
  if (!shows && !derived) return null;
  return (
    <p className="hint" data-testid="garmin-attribution">
      {shows ? devices.join(", ") : GARMIN_DERIVED_NOTE}
    </p>
  );
}
