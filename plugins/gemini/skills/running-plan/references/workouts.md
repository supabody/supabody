# Writing workouts

How to put the sessions you design into Supabody, so they show up on the user's watch and in the numbers. It says nothing about which sessions to choose: that is yours.

## Targets

Steps can carry targets as:

- **Pace relative to threshold:** `{ "metric": "pace", "unit": "percent_threshold", "low": 97, "high": 102 }`. The percentage is of threshold *speed*, so 105 % is faster than threshold. The pace stays right when the user's threshold changes. `get_running_base` gives the threshold pace on record (`threshold.paceMps`) or a suggested one; without either, the step has no pace to follow.
- **Absolute pace:** `{ "metric": "pace", "unit": "absolute", "low": 3.2, "high": 3.4 }` (metres per second), for a fixed goal pace.
- **Heart rate or power** by zone (`"unit": "zone"`) or percent of threshold.
- **Effort:** `{ "metric": "rpe", "unit": "absolute", "low": 7, "high": 8 }` (1–10), the best choice for hills, heat, trails and runners without a threshold.

Add a short `notes` with the effort in words ("conversational", "comfortably hard"); people run by feel as much as by numbers.

## Distance and time

Give `distanceM` on every run when you know it, and end long runs by distance (`"endType": "distance"`). The longest-run check in `check_planned_workouts` uses distances; without one it estimates from time and the user's typical speed and says "about".

## How the check tells hard from easy

`check_planned_workouts` counts a session as hard when it has about 8 minutes or more at 95 % of threshold speed or above (or the matching heart rate, power, zone 4 and up, or RPE). Steps without targets count as steady. This only feeds the weekly `hardSessions` and `easyShare` numbers.

## Shapes

A workout is blocks of steps; a block can repeat.

```json
{ "date": "2027-03-16", "sport": "running", "name": "Threshold 4 × 10 min", "distanceM": 13000,
  "blocks": [
    { "name": "Warm-up", "steps": [{ "intensity": "warmup", "endType": "time", "endValue": 900, "notes": "Easy" }] },
    { "name": "Main set", "repeat": 4, "steps": [
      { "endType": "time", "endValue": 600, "targets": [{ "metric": "pace", "unit": "percent_threshold", "low": 97, "high": 102 }], "notes": "Comfortably hard" },
      { "intensity": "recovery", "endType": "time", "endValue": 120 } ] },
    { "name": "Cool-down", "steps": [{ "intensity": "cooldown", "endType": "time", "endValue": 600 }] } ] }
```

- **Strides:** a block with `"repeat": 6` of a 20-second step and a 75-second recovery step.
- **Run/walk:** a repeating block of a running step and a walking step (`"intensity": "rest"`).
- **Long run with faster parts:** an easy block by distance, a repeating block of the faster parts with easy recovery, and an open cool-down step (`"endType": "open"`).
- **Strength:** give `strength` (exercises and sets, as in `plan_workouts`) instead of blocks; sport and subSport then default to strength training.

Several workouts can share a day; `timeOfDay` orders them. Write a week or two at a time; `replaceDays: true` replaces what is already planned on those dates.
