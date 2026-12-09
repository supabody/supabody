# Examples

Worked example plans that follow the principles, for typical recreational runners. The weekly distances and long runs are what `generate_plan_targets` returns for each runner, so a real plan starts from the user's own numbers in the same way. Use the examples for the shape of a plan, not as a plan to copy: fit the days to the user's week (`set_availability`), the paces to their threshold (`get_running_base` gives them per kilometre), and the sessions to how they respond.

How to read the tables: "Weekly km" is all running in the week, "Long run" the longest run, in kilometres. Hard sessions are never on consecutive days, and strength goes on hard days (at least 3 hours apart) or on days before an easy day.

## Marathon: 16 weeks from 40 km a week

**Runner:** runs four times a week, about 40 km in all, longest run in the last 30 days 16 km, no injuries. Race on a Sunday 16 weeks away; goal from `estimatedRangeS`.

**Usual week (build):** Monday rest · Tuesday quality session, strength in the evening · Wednesday easy · Thursday easy with strides · Friday rest or strength · Saturday easy or rest · Sunday long run. Four or five runs.

| Week | Phase | Weekly km | Long run | Key sessions |
|---|---|---|---|---|
| 1 | build | 40 | 17.5 | Easy running, strides twice, strength twice |
| 2 | build | 43 | 19 | Hills 6 × 60 s |
| 3 | build | 46.5 | 20.5 | Hills 8 × 60 s |
| 4 | recovery | 30.5 | 15 | Easy only, strides |
| 5 | build | 50 | 22.5 | Threshold 3 × 8 min |
| 6 | build | 54.5 | 24.5 | Threshold 4 × 8 min |
| 7 | build | 59 | 26.5 | Threshold 3 × 10 min |
| 8 | recovery | 38 | 19.5 | Easy only, strides |
| 9 | build | 60.5 | 29 | Threshold 4 × 10 min; long run with 2 × 15 min at marathon pace |
| 10 | build | 60.5 | 31.5 | Threshold 2 × 15 min |
| 11 | build | 60.5 | 32 | Threshold 4 × 10 min; long run with 3 × 15 min at marathon pace |
| 12 | recovery | 38.5 | 24 | Easy only, strides |
| 13 | build | 60.5 | 32 | Threshold 3 × 10 min; long run with 2 × 25 min at marathon pace, race fuelling practised |
| 14 | taper | 45 | 24 | Threshold 3 × 8 min; long run with 20 min at marathon pace |
| 15 | taper | 36 | 17.5 | 3 × 10 min at marathon pace |
| 16 | race | 60.5 | race | Two short easy runs with strides, 4 × 3 min at marathon pace early in the week; carbohydrate loading for the last 36–48 hours |

Why it looks like this: the long run grows by at most 10 % on the 30 days before and reaches the 25–35 km range in week 10; weekly running stops growing at 1.5 times the start (60 km, inside the 40–65 km typical of recreational marathoners); a lighter week every fourth week; a three-week taper with volume down about 25 %, 40 % and 55 % from the peak, with some marathon pace kept; one quality session a week plus marathon-pace work inside long runs, so two hard sessions at most. Week 16's distance includes the race.

**Week 11 as `plan_workouts` input** (dates for a race on 25 April 2027; targets as `percent_threshold` pace, so they follow the runner's threshold):

```json
{ "workouts": [
  { "date": "2027-03-16", "sport": "running", "name": "Threshold 4 × 10 min", "distanceM": 13000,
    "blocks": [
      { "name": "Warm-up", "steps": [{ "intensity": "warmup", "endType": "time", "endValue": 900, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 72, "high": 82 }] }] },
      { "name": "Main set", "repeat": 4, "steps": [
        { "endType": "time", "endValue": 600, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 97, "high": 102 }], "notes": "Comfortably hard, a few words at a time" },
        { "intensity": "recovery", "endType": "time", "endValue": 120 } ] },
      { "name": "Cool-down", "steps": [{ "intensity": "cooldown", "endType": "time", "endValue": 600 }] } ] },
  { "date": "2027-03-16", "timeOfDay": "18:00", "sport": "training", "subSport": "strength_training", "name": "Strength", "durationS": 2400,
    "description": "Split squats 3 × 6 heavy, Romanian deadlifts 3 × 6, calf raises 3 × 12, pogo hops 3 × 15." },
  { "date": "2027-03-17", "sport": "running", "name": "Easy", "distanceM": 7000,
    "blocks": [{ "steps": [{ "endType": "distance", "endValue": 7000, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 72, "high": 82 }], "notes": "Conversational" }] }] },
  { "date": "2027-03-18", "sport": "running", "name": "Easy with strides", "distanceM": 8500,
    "description": "8 km easy, then 6 × 20 s fast and relaxed with 75 s jog." },
  { "date": "2027-03-19", "sport": "training", "subSport": "strength_training", "name": "Strength", "durationS": 2400,
    "description": "As Tuesday, lighter." },
  { "date": "2027-03-21", "sport": "running", "name": "Long run with marathon pace", "distanceM": 32000,
    "blocks": [
      { "steps": [{ "endType": "distance", "endValue": 12000, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 72, "high": 85 }] }] },
      { "repeat": 3, "steps": [
        { "endType": "time", "endValue": 900, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 86, "high": 92 }], "notes": "Marathon pace: steady, take a gel" },
        { "intensity": "recovery", "endType": "time", "endValue": 300 } ] },
      { "steps": [{ "intensity": "cooldown", "endType": "open" }], "name": "Easy to finish" } ] }
] }
```

## Half marathon: 12 weeks from 30 km a week

**Runner:** runs three or four times a week, about 30 km, longest run in the last 30 days 12 km.

**Usual week:** Tuesday quality session · Thursday easy with strides · Saturday easy · Sunday long run; strength on Tuesday evening and Friday.

| Week | Phase | Weekly km | Long run | Key sessions |
|---|---|---|---|---|
| 1 | build | 30 | 13 | Easy running, strides, strength twice |
| 2 | build | 32.5 | 14 | Hills 6 × 60 s |
| 3 | build | 35 | 15 | Threshold 3 × 8 min |
| 4 | recovery | 22.5 | 11 | Easy only, strides |
| 5 | build | 38 | 16.5 | Threshold 4 × 8 min |
| 6 | build | 41 | 18 | Threshold 3 × 10 min |
| 7 | build | 44 | 19.5 | 3 × 2 km at half-marathon pace |
| 8 | recovery | 29 | 14.5 | Easy only, strides |
| 9 | build | 45.5 | 20 | Threshold 4 × 10 min; last 3 km of the long run at half-marathon pace |
| 10 | build | 45.5 | 20 | 3 × 3 km at half-marathon pace |
| 11 | taper | 27 | 11 | 2 × 2 km at half-marathon pace |
| 12 | race | 34.5 | race | Short easy runs, 3 × 1 km at race pace early in the week |

Why: long run into the 18–22 km range by week 6; threshold work as the core session; a two-week taper counting race week; week 12's distance includes the race.

## 10 km: 10 weeks from 25 km a week

**Runner:** runs three or four times a week, about 25 km, longest run in the last 30 days 8 km.

**Usual week:** Tuesday intervals · Thursday threshold or easy · Saturday easy · Sunday long run; strength on Tuesday evening and Friday. Newer runners keep Thursday easy.

| Week | Phase | Weekly km | Long run | Key sessions |
|---|---|---|---|---|
| 1 | build | 25 | 8.8 | Easy running, strides, strength twice |
| 2 | build | 27 | 9.6 | Hills 6 × 60 s |
| 3 | build | 29 | 10.5 | Hills 8 × 60 s; threshold 2 × 8 min |
| 4 | recovery | 19 | 7.8 | Easy only, strides |
| 5 | build | 31.5 | 11.5 | VO2 intervals 5 × 3 min; threshold 3 × 8 min |
| 6 | build | 34 | 12.5 | VO2 intervals 6 × 3 min; threshold 3 × 10 min |
| 7 | build | 37 | 13.5 | 5 × 1 km at 10 km pace; threshold 2 × 12 min |
| 8 | recovery | 24 | 10 | Easy, strides, 4 × 1 km at 10 km pace |
| 9 | build | 37.5 | 14.5 | 4 × 2 km at 10 km pace; threshold 3 × 8 min |
| 10 | race | 21.5 | race | 3 × 1 km at race pace on Tuesday, short easy runs after |

Why: the long run within the 12–18 km range by week 6; two quality sessions for runners who handle them, never on consecutive days; race week is the taper for a 10 km. Week 10's distance includes the race.

## 5 km: a first 5 km in 8 weeks

**Runner:** new to running or starting again after a long break; walks regularly; no symptoms from the screening questions. No run in the last 30 days, so `generate_plan_targets` gives no long runs: progress time running instead.

Three sessions a week on non-consecutive days, plus strength once or twice with body weight.

| Week | Each session |
|---|---|
| 1 | 8 × (1 min easy running, 2 min walking) |
| 2 | 8 × (1.5 min running, 1.5 min walking) |
| 3 | 7 × (2 min running, 1 min walking) |
| 4 | 5 × (3 min running, 1 min walking), a little shorter than week 3 in total time if the legs feel heavy |
| 5 | 4 × (5 min running, 1 min walking) |
| 6 | 3 × (8 min running, 1 min walking) |
| 7 | 2 × (12 min running, 1 min walking) |
| 8 | 20 minutes easy running early in the week; the 5 km on the weekend, run/walk allowed |

Why: novices are injured more often, so time running grows before any speed; no hard intervals; run/walk is a sound way to race the first 5 km. Repeat a week rather than move on if a session felt hard or something hurt.
