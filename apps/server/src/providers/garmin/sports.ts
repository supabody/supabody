import { type Sport, type SubSport, toSport, toSubSport } from "@supabody/shared";

/**
 * Garmin activity types → sport and sub-sport. The partner API sends the keys in
 * upper case (RUNNING), the Personal API in lower case (running); both use the
 * same words. Each entry is "sport: KEY=sub_sport, …" with "=sub_sport" left out
 * for generic.
 */
const TABLE = `
running: RUNNING, INDOOR_RUNNING=indoor_running, TREADMILL_RUNNING=treadmill, STREET_RUNNING=street, TRACK_RUNNING=track, TRAIL_RUNNING=trail, ULTRA_RUN=ultra, VIRTUAL_RUN=virtual_activity, OBSTACLE_RUN=obstacle
cycling: CYCLING, ROAD_BIKING=road, MOUNTAIN_BIKING=mountain, DOWNHILL_BIKING=downhill, ENDURO_MTB=mountain, GRAVEL_CYCLING=gravel_cycling, CYCLOCROSS=cyclocross, BMX=bmx, TRACK_CYCLING=track_cycling, RECUMBENT_CYCLING=recumbent, INDOOR_CYCLING=indoor_cycling, VIRTUAL_RIDE=virtual_activity, HANDCYCLING=hand_cycling, INDOOR_HANDCYCLING=indoor_hand_cycling
e_biking: E_BIKE_FITNESS=e_bike_fitness, E_BIKE_MOUNTAIN=e_bike_mountain, E_ENDURO_MTB=e_bike_mountain
swimming: SWIMMING, LAP_SWIMMING=lap_swimming, OPEN_WATER_SWIMMING=open_water
walking: WALKING, CASUAL_WALKING=casual_walking, SPEED_WALKING=speed_walking
hiking: HIKING, RUCKING
fitness_equipment: FITNESS_EQUIPMENT, ELLIPTICAL=elliptical, STAIR_CLIMBING=stair_climbing, INDOOR_ROWING=indoor_rowing
training: STRENGTH_TRAINING=strength_training, INDOOR_CARDIO=cardio_training, YOGA=yoga, PILATES=pilates, MOBILITY=flexibility_training, BREATHWORK=breathing
hiit: HIIT=hiit
jump_rope: JUMP_ROPE
meditation: MEDITATION
floor_climbing: FLOOR_CLIMBING
boxing: BOXING
mixed_martial_arts: MIXED_MARTIAL_ARTS
dance: DANCE
golf: GOLF
disc_golf: DISC_GOLF
inline_skating: INLINE_SKATING
mountaineering: MOUNTAINEERING
rock_climbing: ROCK_CLIMBING, INDOOR_CLIMBING=indoor_climbing, BOULDERING=bouldering
alpine_skiing: RESORT_SKIING=resort, RESORT_SKIING_SNOWBOARDING_WS=resort, BACKCOUNTRY_SKIING=backcountry
snowboarding: SNOWBOARDING_WS=resort, BACKCOUNTRY_SNOWBOARDING=backcountry
cross_country_skiing: CROSS_COUNTRY_SKIING_WS, SKATE_SKIING_WS=skate_skiing
ice_skating: SKATING_WS
snowshoeing: SNOW_SHOE_WS
snowmobiling: SNOWMOBILING_WS
rowing: ROWING, ROWING_V2
paddling: PADDLING, PADDLING_V2
kayaking: KAYAKING, KAYAKING_V2
rafting: WHITEWATER_RAFTING=whitewater, WHITEWATER_RAFTING_V2=whitewater
stand_up_paddleboarding: STAND_UP_PADDLEBOARDING, STAND_UP_PADDLEBOARDING_V2
surfing: SURFING, SURFING_V2
windsurfing: WINDSURFING, WINDSURFING_V2
kitesurfing: KITEBOARDING, KITEBOARDING_V2
wakeboarding: WAKEBOARDING, WAKEBOARDING_V2
water_skiing: WATERSKIING, WATERSKIING_V2
sailing: SAILING, SAILING_V2, OFFSHORE_GRINDING, OFFSHORE_GRINDING_V2, ONSHORE_GRINDING, ONSHORE_GRINDING_V2
boating: BOATING, BOATING_V2
fishing: FISHING, FISHING_V2
snorkeling: SNORKELING
transition: TRANSITION_V2, BIKE_TO_RUN_TRANSITION=bike_to_run_transition, BIKE_TO_RUN_TRANSITION_V2=bike_to_run_transition, RUN_TO_BIKE_TRANSITION=run_to_bike_transition, RUN_TO_BIKE_TRANSITION_V2=run_to_bike_transition, SWIM_TO_BIKE_TRANSITION=swim_to_bike_transition, SWIM_TO_BIKE_TRANSITION_V2=swim_to_bike_transition
american_football: AMERICAN_FOOTBALL
baseball: BASEBALL, SOFTBALL
basketball: BASKETBALL
cricket: CRICKET
hockey: FIELD_HOCKEY, ICE_HOCKEY
lacrosse: LACROSSE
rugby: RUGBY
soccer: SOCCER
volleyball: VOLLEYBALL
racket: RACKET_SPORTS, BADMINTON=badminton, PADDELBALL=padel, PICKLEBALL=pickleball, RACQUETBALL=racquetball, SQUASH=squash, TABLE_TENNIS=table_tennis, PLATFORM_TENNIS
tennis: TENNIS, TENNIS_V2
wheelchair_push_run: WHEELCHAIR_PUSH_RUN
wheelchair_push_walk: WHEELCHAIR_PUSH_WALK
multisport: MULTI_SPORT
`;

const MAP = new Map<string, [Sport, SubSport]>();
for (const line of TABLE.trim().split("\n")) {
  const [sport, keys] = line.split(": ") as [string, string];
  for (const entry of keys.split(", ")) {
    const [key, sub] = entry.split("=") as [string, string | undefined];
    MAP.set(key, [toSport(sport), toSubSport(sub ?? "generic")]);
  }
}

/** Unknown types become generic; the caller keeps the provider's name in the raw payload. */
export function garminSport(activityType: unknown): { sport: Sport; subSport: SubSport } {
  const [sport, subSport] = MAP.get(String(activityType ?? "").toUpperCase()) ?? ["generic", "generic"];
  return { sport, subSport };
}
