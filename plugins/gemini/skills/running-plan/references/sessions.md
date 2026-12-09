# Sessions

The main running sessions, written as Supabody steps so they can go straight into `plan_workouts` or `save_workout_template`. Targets are a percentage of the user's threshold speed (`metric: "pace", unit: "percent_threshold"`), so the plan stays right when thresholds change; give an effort description with each. The percentages are coaching practice (D), not research findings: adjust them to how the runner feels, and prefer effort in heat and on hills.

Threshold speed is about the pace a runner can hold for an hour. `get_running_base` returns it (`paces`), or suggests one from recent 5 and 10 km bests, with each band below as minutes per kilometre for telling the user. If there is none, ask for a recent race time, or use heart-rate zones or RPE targets instead (`metric: "rpe"`, 1–10).

| Session | Pace, % of threshold speed | Effort | Counts as hard |
|---|---|---|---|
| Easy run | 72–82 % | Conversational, RPE 2–4 | No |
| Long run | 72–85 % | Conversational, RPE 3–4 | No, unless it has fast parts |
| Marathon pace | 86–92 % | Steady, comfortably hard, RPE 5–6 | No on its own; a long run with long marathon-pace parts counts as hard |
| Half-marathon pace | 95–97 % | Hard but controlled, RPE 6–7 | Yes |
| Threshold | 97–102 % | Comfortably hard, could say a few words, RPE 7 | Yes |
| 10 km pace | 103–105 % | Hard, RPE 8 | Yes |
| 5 km pace and VO2 intervals | 106–112 % | Very hard, RPE 8–9 | Yes |
| Strides | By feel | Fast and relaxed, not a sprint | No (short) |

`check_planned_workouts` counts a session as hard when it has about 8 minutes or more at 95 % of threshold speed or above (or the matching heart rate, power or RPE).

## Easy run

One step: `{ endType: "time", endValue: 2700, targets: [{ metric: "pace", unit: "percent_threshold", low: 72, high: 82 }], notes: "Conversational" }`. Give `distanceM` too when you know it, so the long-run check is exact.

## Easy run with strides

Easy running, then 4–6 × 20 seconds fast and relaxed with 60–90 seconds easy jogging: a block with `repeat: 6` and two steps (20 s at RPE 7–8, 75 s recovery). A light way to keep speed in base and taper weeks.

## Long run

One step at 72–85 %, by distance (`endType: "distance"`) so the 30-day rule can be checked. Grow it by about 10 % at most per increase (see `principles.md`). For marathon plans, practise race fuelling on several long runs (see `race-week.md`).

## Long run with marathon-pace parts

Easy warm-up block, then a block such as `repeat: 3` of 15–25 minutes at 86–92 % with 5 minutes easy, then easy to finish. Start with 2 × 15 minutes and build towards 30–60 minutes at marathon pace in total, in the last 4–8 weeks before the taper. Counts as one of the week's hard sessions.

## Threshold (tempo) intervals

Warm-up 10–15 minutes easy; main block `repeat: 3–4` of 8–10 minutes at 97–102 % with 2 minutes easy jog; cool-down 10 minutes. Or a continuous 20–30 minutes at 95–100 %. The core quality session of pyramidal plans and of half and full marathon builds.

## VO2 intervals

Warm-up 15 minutes with strides; main block `repeat: 5–6` of 3 minutes (or 800 m–1 km) at 106–112 % with 2–3 minutes easy; cool-down 10 minutes. Most useful for 5 km and 10 km goals and in polarised plans; once a week at most, and not for beginners in their first weeks.

## Hills

Warm-up; `repeat: 6–10` of 45–90 seconds uphill at RPE 8 with a jog back down; cool-down. Use effort targets (`metric: "rpe"`), not pace. A gentler entry to hard running.

## Race-pace session for 5 km and 10 km

Warm-up; `repeat: 4–5` of 1–2 km at goal race pace with 2–3 minutes easy; cool-down. Late in the build.

## Strength

Plan as `sport: "training"`, `subSport: "strength_training"`, twice a week, at least 3 hours from hard running or on a hard day, never the day before a hard session if it leaves the runner sore. A typical session: squats or split squats, deadlifts or hip hinges, calf raises, step-ups, and a few sets of low jumps (pogo hops, bounding), 2–4 sets each, building to heavy loads with few repetitions. Describe it in `description`; strength steps can use `endType: "reps"`. Lighter in the last 1–2 weeks before the race.

## Run/walk for beginners

Repeat blocks of running and walking, for example `repeat: 8` of 1 minute easy running and 2 minutes walking, progressing towards more running and less walking over the weeks. Increase time running before adding any speed.
