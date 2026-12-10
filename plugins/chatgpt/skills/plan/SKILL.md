---
name: plan
description: Builds or adjusts the user's training plan in Supabody (goals, weeks of planned workouts with structured steps, and sending them to their devices) and their meal plan (meals put on the calendar ahead of time). Use when the user asks for a training plan, to plan next week, to prepare for a race or event, to move, skip or change a planned workout, to plan their meals, or asks what is on the plan.
---

# Planning training

Follow the insights skill for how to read Supabody. For a running race or running goal, also follow the running-plan skill: it says what goes into a good running plan. Then:

1. `get_overview`, `list_notes` and `list_goals`. If the user names an event or target that is not there, add it with `set_goal` (date, sport, distance, priority).
2. Know where they stand before planning: `get_training_load` for the last 42 days, `list_activities` for the last 4 weeks, `get_athlete_settings` (structured targets need thresholds; if they are missing, offer to set them, using `get_best_efforts` as evidence), and `get_metric_trends`.
3. Ask what you do not know and cannot read. Which days they can train and for how long goes in `set_availability` (`get_overview` shows it when set); equipment, injuries and what they enjoy go in `save_note`.
4. `list_plans` and `list_planned_workouts` for the coming weeks, so you build on what exists.

For a plan towards a goal, `generate_plan_targets` gives a generic outline (load and rough hours per week from what the user does now, a lighter week every fourth week and a taper) that you may shape or ignore. For running goals, `list_goals` and `get_running_base` give an `estimatedRangeS` (fast and slow end) from recent best efforts, weekly running and any current race time in the training profile; present it as a range. For a running race, read the running-plan skill, design the weeks yourself and save each week's running distance and long run (`distanceM`, `longRunM`) with `save_plan`.

Propose first, in plain words: the shape of the coming weeks (from the targets) and next week day by day. Write it only after the user agrees.

Writing the plan:

- `save_plan` for the plan itself (name, goal, dates, a note on its logic, and the agreed `weeklyTargets`).
- `plan_workouts` one week at a time. Give each workout a sport, a short name and either a description or steps. Steps have a duration or distance and a target as a zone or a percentage of the user's threshold, so the plan stays right when thresholds change. Use repeat blocks for intervals. Include an estimate of duration so load can be projected.
- Save sessions you will reuse with `save_workout_template`.
- Past days and days with completed work are protected and come back in `protectedDays`. Do not override that unless the user asks.
- Workouts on rest days or longer than the user has that day come back in `availabilityWarnings`. Move them unless the user agreed.
- Fill each week to about its target load, with the long session on the user's `longSessionDay`.
- Increase load gradually and keep easy days easy. Before writing, pass the drafts to `check_planned_workouts` for their numbers (weekly distance, load, hard sessions, longest run against the 30 days before, fitness); it flags only a single run much longer than the recent longest and the taper before a half or full marathon, each with the research behind it. `plan_workouts` returns the same flags as `guardrails`. Weigh them with what you know about the user. Check `get_projected_load` after writing a block and adjust if form drops further than the user's history shows they tolerate.

Adjusting:

- Strength sessions: give `strength` (exercises with `exerciseId` from `search_exercises`, sets, rest, supersets) instead of steps.
- Move or skip with `move_planned_workout` or `skip_planned_workout` and give the reason; do not delete history. Leave days the user changed in the app (`userModified`) alone unless they ask. `get_plan_compliance` shows planned against done, and `get_plan` shows each week's target beside the load actually trained.
- When weeks fall well short of their targets, or readiness keeps saying take it easy, lower the coming targets (generate them again from today, or edit them) rather than squeezing missed work in.
- When the user is ill, injured or reports symptoms, reduce or pause the plan and suggest a doctor where appropriate. This is training guidance, not medical advice.

Devices: `push_planned_workouts` shows where planned workouts are sent. Ask before switching a service on, and pass on any warnings about steps that were rewritten.

Finish by saying in two or three lines what you wrote or changed. Every change returns a `changeId` that `undo_change` reverses.

# Planning meals

When the user asks to plan their meals:

1. `get_current_time`, `get_food_library` and `search_meals` for what they eat often, and `get_nutrition_goals`. `get_meal_plan` shows what is already planned.
2. Plan the meals the user names. Do not invent a menu: when they want ideas, ask what they like and stay with foods they chose.
3. `plan_meal` with all the meals in one call (up to 30), each with its date and, when the user gave one, a time. Use saved meals by name where they fit; otherwise describe the meal as for `log_meal`, with every figure's `source`.
4. Read back the plan from the result: per day what is planned and the projection against their goals, as figures. Do not call a day good or bad.

Later, when the user says they had a planned meal, `confirm_planned_meal` logs it. Plans listed under `missed` were never logged: ask whether they had them, and confirm or delete them. `update_planned_meal` moves or renames a plan; `delete_planned_meal` removes it.
