import { z } from "zod";

/**
 * Sport taxonomy: sport + sub-sport, following the FIT profile's `sport` and
 * `sub_sport` enums (names in snake_case). Provider adapters map into this.
 */
export const SPORTS = [
  "generic", "running", "cycling", "transition", "fitness_equipment", "swimming", "basketball", "soccer",
  "tennis", "american_football", "training", "walking", "cross_country_skiing", "alpine_skiing",
  "snowboarding", "rowing", "mountaineering", "hiking", "multisport", "paddling", "flying", "e_biking",
  "motorcycling", "boating", "driving", "golf", "hang_gliding", "horseback_riding", "hunting", "fishing",
  "inline_skating", "rock_climbing", "sailing", "ice_skating", "sky_diving", "snowshoeing", "snowmobiling",
  "stand_up_paddleboarding", "surfing", "wakeboarding", "water_skiing", "kayaking", "rafting", "windsurfing",
  "kitesurfing", "tactical", "jumpmaster", "boxing", "floor_climbing", "baseball", "diving", "hiit", "racket",
  "wheelchair_push_walk", "wheelchair_push_run", "meditation", "disc_golf", "cricket", "rugby", "hockey",
  "lacrosse", "volleyball", "water_tubing", "wakesurfing", "mixed_martial_arts", "snorkeling", "dance",
  "jump_rope",
] as const;
export const sportSchema = z.enum(SPORTS);
export type Sport = z.infer<typeof sportSchema>;

export const SUB_SPORTS = [
  "generic", "treadmill", "street", "trail", "track", "spin", "indoor_cycling", "road", "mountain", "downhill",
  "recumbent", "cyclocross", "hand_cycling", "track_cycling", "indoor_rowing", "elliptical", "stair_climbing",
  "lap_swimming", "open_water", "flexibility_training", "strength_training", "warm_up", "match", "exercise",
  "challenge", "indoor_skiing", "cardio_training", "indoor_walking", "e_bike_fitness", "bmx", "casual_walking",
  "speed_walking", "bike_to_run_transition", "run_to_bike_transition", "swim_to_bike_transition", "atv",
  "motocross", "backcountry", "resort", "rc_drone", "wingsuit", "whitewater", "skate_skiing", "yoga", "pilates",
  "indoor_running", "gravel_cycling", "e_bike_mountain", "commuting", "mixed_surface", "navigate", "track_me",
  "map", "single_gas_diving", "multi_gas_diving", "gauge_diving", "apnea_diving", "apnea_hunting",
  "virtual_activity", "obstacle", "breathing", "sail_race", "ultra", "indoor_climbing", "bouldering", "hiit",
  "amrap", "emom", "tabata", "pickleball", "padel", "indoor_wheelchair_walk", "indoor_wheelchair_run",
  "indoor_hand_cycling", "squash", "badminton", "racquetball", "table_tennis", "fly_canopy", "fly_paraglide",
  "fly_paramotor", "fly_pressurized", "fly_navigate", "fly_timer", "fly_altimeter", "fly_wx", "fly_vfr",
  "fly_ifr",
] as const;
export const subSportSchema = z.enum(SUB_SPORTS);
export type SubSport = z.infer<typeof subSportSchema>;

const sportSet: ReadonlySet<string> = new Set(SPORTS);
const subSportSet: ReadonlySet<string> = new Set(SUB_SPORTS);

/** Normalises a FIT-style name ("E_Biking", "eBiking", "trail") to our taxonomy, or null. */
function normalise(name: unknown): string | null {
  if (typeof name !== "string" || name === "") return null;
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[\s-]+/g, "_")
    .toLowerCase();
}
export function toSport(name: unknown): Sport {
  const n = normalise(name);
  return n && sportSet.has(n) ? (n as Sport) : "generic";
}
export function toSubSport(name: unknown): SubSport {
  const n = normalise(name);
  return n && subSportSet.has(n) ? (n as SubSport) : "generic";
}

/** Sports whose speed is usually shown as pace (min/km) rather than km/h. */
export const PACE_SPORTS: ReadonlySet<Sport> = new Set(["running", "walking", "hiking", "swimming", "rowing"]);
