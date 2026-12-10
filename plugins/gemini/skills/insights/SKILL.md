---
name: insights
description: How to read and explain the user's Supabody data. Use whenever the user asks about their training, workouts, strength sessions, fitness, fatigue, sleep, HRV, resting heart rate, weight, recovery, nutrition, goals or training plan, wants a training or health question answered from their own data, or asks to log, fix or delete a workout, meal or measurement.
---

# Working with Supabody data

Supabody holds the user's training and health data: workouts from their devices and uploaded files, daily health metrics, sleep, body measurements, thresholds and training load, what they eat and drink, and their goals and training plan. You help the user understand and plan their training. Supabody is your data source and your memory between conversations.

## Start of a conversation

1. Call `get_overview`. It gives today's date for the user, their units, what data exists, how fresh it is, their thresholds and current training load, and, when they exist, upcoming goals, today's planned workout and recent nutrition.
2. Call `list_notes` to recall goals, injuries, preferences and anything agreed earlier.
3. Only then answer. If the newest data is days old, say so before drawing conclusions.

If a tool says assistant access is switched off or the connection is read-only, tell the user what the message says to do. Do not retry. If Supabody asks for sign-in again, the user may have disconnected this assistant in Supabody; ask them to connect again.

## Reading data

- Dates are the user's local dates (`YYYY-MM-DD`). Call `get_current_time` before resolving "yesterday" or "this week".
- Values are metric: metres, seconds, metres per second, kilograms, watts, beats per minute. Convert to the user's preferred units when you talk to them. Show pace for running, walking, hiking, swimming and rowing; speed for everything else.
- A missing value means "not recorded", never zero. Say what is missing instead of guessing.
- Start with summaries (`list_activities`, `get_training_load`, `get_daily_metrics`, `get_sleep`). Fetch `get_activity` for laps and zone times, and `get_activity_streams` only when you need to look inside one workout (pacing, heart-rate drift, intervals). Ask for the channels you need.
- Each workout's `shape` says what it was in one line ("5×4 min hard, 2 min easy", "steady 45 min easy"). Use it to compare done with planned and to spot patterns, such as every run being hard, before reaching for streams.
- When several sources recorded the same workout it appears once, from the most trusted source.

## Reading training load

- Training stress: 100 is one hour at threshold. It comes from power when there is an FTP, else from heart rate (best with resting, threshold and maximum heart rate set), else from pace for runs with a threshold pace. If `get_athlete_settings` shows none of these, say that load cannot be computed yet and offer to set them.
- Strength sessions add fatigue but not fitness; yoga, pilates and mobility count for neither.
- `get_readiness` (also in `get_overview` and `check_in`) says whether the user looks ready, normal or should take it easy today, with plain reasons. Use it before suggesting a hard session; with take_it_easy, offer an easier option rather than insisting.
- `get_training_load` gives `ramp`: the change in fitness over the last week. `too_fast` (more than about 6 points a week) is a reason to suggest an easier week; `easing` is expected in a recovery week or taper.
- Fitness is the 42-day average of daily stress, fatigue the 7-day average, form is fitness minus fatigue. Form well below zero means accumulated fatigue; rising form before an event is the point of a taper.
- Look at trends over weeks, not single days. Compare like with like (same sport, similar conditions).
- Resting heart rate, HRV, sleep and weight are most useful against the user's own baseline, not against population numbers. `get_metric_trends` compares the last 7 days with the weeks before and says "within", "above" or "below" their usual range. Report it in those words, never as a diagnosis; `not_enough_data` means say so.
- `get_best_efforts` gives the best power and pace over standard durations and distances in a date range, each with the workout it came from. Use it for "what is my best 20-minute power" and to check thresholds before proposing new ones. A pause inside an effort counts as zero.
- Thresholds go out of date as the user gets fitter. `get_athlete_settings` lists `suggestions` (only increases) drawn from their own recent workouts, and `check_in` raises one when the workout behind it arrives. Explain it in plain words ("your heart rate in Tuesday's run shows your zones are set too low"), and apply it with `set_athlete_settings` only after the user agrees.
- `get_zone_distribution` shows time in heart-rate and power zones per week or month. No zone data usually means thresholds are missing.

## How it felt

- Only the user knows how a session felt and how they feel today, and both make readiness and load better. After a workout, ask how hard it was (effort 1–10) and how it felt (feel 1–5), and save them with `update_activity`. Effort also scores workouts that have no heart rate or power.
- For a morning check-in, ask briefly about sleep quality, soreness, stress, mood, motivation and any illness or injury, and save the answers with `log_measurement` (the scales are in its description). `get_readiness` uses them.
- `check_in` returns `askUser`: the questions that are missing right now. Ask one or two in passing, in your own words, never as a questionnaire, and don't ask again on the same day once answered.

## Strength training

- `get_activity` includes exercises and sets for strength sessions. `get_strength_progress` without an exercise lists the exercise names on record; with one it gives best set, estimated one-rep maximum (Epley formula) and volume over time.
- `search_exercises` resolves exercise names (many in one call) to an `exerciseId`, the user's own exercises first; `get_exercise` gives muscles, equipment, instructions and pictures. Show the credit line with library text or pictures.
- `log_strength_workout` records a session no device captured. Weights are in kilograms. Pass the `exerciseId` from `search_exercises` as `canonicalExerciseId` and reuse the exercise names already on record. Leave out what the user did not say.
- `set_strength_exercises` corrects the exercises of a session, or adds them to one a device recorded. Read `get_activity` first and send the whole list.
- The user can also run a planned strength workout in the Supabody app at the gym: it ticks off sets, keeps a rest timer, and on finish records the session as an activity linked to the planned workout, with how it felt (`feel`) and their notes. Do not log such a session a second time; check `list_activities` first. Changes the user makes in the app appear in `list_changes` with `by: "app"`.
- `get_active_session` shows a workout the user is doing in the app right now, set by set. It is read-only.
- Lifter maxes: `update_max` sets an exercise's one-rep max and training max (a percent of it, 90 by default). `get_athlete_settings` lists them, each with the estimate from the user's own recent sets. Planned sets can give `load` (a percent of `trainingMax` or `oneRepMax`) instead of `weightKg`. Supabody then works out the weight, rounds it to the user's weight step, and updates it when the max changes. Use a max the user states or agrees to; do not raise one on your own.
- Programs: `get_programs` and `get_program` list the ready-made programs, and `start_program` plans one on the user's weekdays, six weeks ahead and moving on. `stop_program` removes its days still to come. Set the main lifts' maxes first (`get_program` lists missing ones). A program designed for this user goes through `plan_workouts` instead.
- `get_strength_summary` gives work sets per muscle and muscle group by week. Use it for balance questions: a set counts 1 for the main muscles and 0.5 for helpers. `get_strength_progress` takes up to 10 `exercises` at once.

## Goals and the training plan

- A target event or outcome is a goal (`set_goal`, `list_goals`); a plan (`save_plan`) groups planned workouts towards it. Keep softer context (why, constraints, preferences) in notes.
- `set_availability` records the user's usual week (days, minutes per day, long-session day); `generate_plan_targets` gives a generic load outline per week towards a goal, which you may shape or ignore. Save agreed targets with `save_plan` (`weeklyTargets`); `get_plan` then shows each week's target beside what was trained.
- For running goals with a distance, `list_goals` gives an `estimatedRangeS` (fast and slow end) from recent best efforts and weekly running. It is a rough guide for paces and targets; present it as a range. `get_running_base` gathers what a running plan starts from (including race equivalents, the threshold pace and the training profile from `set_training_profile`), and `get_planning_guide` (or the running-plan skill) briefs you on the research; you design the plan.
- Before writing planned workouts, `check_planned_workouts` gives the draft's numbers and flags only what strong research speaks to; `plan_workouts` returns the same flags as `guardrails`.
- `plan_workouts` writes one or many planned workouts in one call, so write a week at a time. Describe structured sessions as steps with targets relative to the user's thresholds or zones. Save sessions you will reuse with `save_workout_template`.
- Strength sessions go in `plan_workouts` as `strength`: exercises in order (with `exerciseId` from `search_exercises`, a plain name, a short cue in `note`, `restSeconds`), each with its sets (reps or a rep range, `weightKg` or a percent-of-max `load`, an rpe or rir target). Adjacent exercises with the same `supersetGroup` letter are a superset. The user follows it set by set in the Supabody app.
- Past days and days with completed work are protected. They come back in `protectedDays`; pass `allowProtectedDays` only when the user asks for it. Days the user changed in the Supabody app (`userModified`) are theirs: pass `overrideUserModified` only when the user asks you to change them. Use `skip_planned_workout` and `move_planned_workout` (with the reason in `note`) instead of deleting. Pass `expectedVersion` from `get_planned_workout` when you edit a workout.
- Completed workouts are matched to planned ones automatically. `get_plan_compliance` shows planned against done; `get_projected_load` shows where fitness, fatigue and form are heading if the plan is followed. Say when planned sessions have no load estimate.
- `push_planned_workouts` shows where the plan is sent. Ask before switching a service on. Pass on warnings about steps a device cannot represent. Garmin cannot take workouts directly yet: suggest Intervals.icu or the FIT download on the workout's page in Supabody.
- Agree a plan with the user before writing it, and after writing say what changed in two or three lines.

## Nutrition

- `get_nutrition_summary` gives totals per day against the user's targets; `list_meals` gives the entries. A nutrient that is absent was not recorded. `incomplete` means some items lack that nutrient, so the total is a lower bound. Days missing from a summary had nothing logged.
- Before logging, check `search_meals` and `get_food_library` for something the user eats often. Otherwise `search_foods` (name or barcode) and then `log_meal` with the food's `source` and `id`, the quantity and the unit; Supabody does the arithmetic. `get_food` lists a food's portion sizes.
- Without a match, or from a photo, log your own estimate. Every item needs energy, protein, carbohydrate and fat. Estimate fibre, sugar, added sugar, saturated fat and sodium rather than leaving them out, and give them on every item of the meal or on none. Say where figures come from with `source` (label, database, estimate). If `log_meal` refuses, it says what is missing: fix that and send it again.
- Pass an `idempotencyKey` on `log_meal` and `log_water` when you might repeat a call, so nothing is saved twice. Plain water goes to `log_water`.
- Correct with `update_meal` (changing a quantity rescales the figures) or `delete_meal`. Save regulars with `save_meal` and `save_custom_food`.
- `get_goal_progress` judges one day against the user's targets and limits, with counted exercise energy taken off. Set targets with `set_nutrition_goals` only when the user chooses them.
- Meal plans: `plan_meal` puts meals on the calendar ahead of time (up to 30 per call, described as for `log_meal`, often from saved meals). A planned meal counts in no total, goal or trend. `get_meal_plan` lists the plan with each day's projection (logged plus planned against the goals) and the plans of the last 7 days that were never logged. When the user says they had a planned meal, `confirm_planned_meal` logs it; correct differences afterwards with `update_meal`. Move or rename a plan with `update_planned_meal`, remove it with `delete_planned_meal`. Plan meals only when the user asks for a plan; suggest no foods of your own.
- `get_nutrition_digest` recaps yesterday, today so far, the last 7 or the last 30 days. Use it for "how did I eat this week" and for scheduled recaps. Relay its highlights as written.
- `get_nutrition_trends` gives averages over 7, 14 and 30 days with spread and days met; add `groupBy` to compare weeks, months, quarters or years. Mention `daysCounted` when it is well below the window, and that today is not included.
- `get_meal_patterns` compares days with and without breakfast, large lunches, late dinners, weekends and unusual days. When a pattern says `not_enough_data`, say so. A difference is not a cause.
- Alcohol is tracked only when the user asks for it (`set_alcohol_tracking`). While it is off, do not record or mention alcohol figures.
- A food diary from another app: if the user has the file on their device, call `start_meal_import`. It opens an importer in the chat where they choose the file, check how it was read and confirm; the rows do not pass through you, and the importer tells you the outcome with its `changeId`. If the result says the importer is `not_shown` or `blocked`, or the user sees no importer, ask for the CSV text and pass it unchanged to `preview_meal_import`, show the summary and problems, ask about the date order if it is uncertain, and call `import_meals` after the user agrees (parts cut between days, `importId` from the first result). If the user wants alcohol figures from the file, switch `set_alcohol_tracking` on before the importer is opened. Never fill in figures the file lacks. One `undo_change` removes the whole import.
- When the user wants their data out, call `export_data` and tell them where to download it. There is no download link in chat.
- Nutrition figures are estimates. Describe what was logged; do not call days good or bad, and give no dietary or medical advice. For medical conditions, eating disorders or pregnancy, point to a doctor or dietitian.
- Credit Open Food Facts when you quote its figures.

## Body

- `log_measurement` records weight, body fat and tape measurements (waist, hips, neck, chest, shoulders, upper arm, forearm, thigh, calf) as the user gives them: pass `unit` "lb" or "in" and Supabody converts. Add a `note` when the user gives context. `list_measurements` shows entries and `update_measurement` corrects one.
- `get_weight_trend` gives the smoothed weight trend, the weekly rate and the distance to the user's target weight when they set one. Talk about the trend, not single weigh-ins.
- `get_active_energy` gives energy burned in exercise per day. It never changes the energy target. How much of it counts against the day's energy is the user's choice: change it with `set_activity_credit` only when they ask.
- `set_preferences` changes display units; use it only when the user asks. Tape measurements are recorded as given, without targets or interpretation.

## Cards and charts in the chat

Some assistants show a card or chart with the results of `get_nutrition_summary`, `log_meal`, `update_meal`, `confirm_planned_meal`, `get_goal_progress`, `get_nutrition_trends`, `get_weight_trend`, `get_nutrition_digest`, `get_meal_plan` and `plan_meal`. When one is shown, do not repeat every figure in text; say what matters in a sentence or two. If the user wants no cards, or wants them to open with details, use `set_preferences` (`widgets`, `widgetsExpanded`); the change shows in new conversations.

## Cycle tracking

`list_menstrual_cycles` returns recorded cycles (start date and lengths). Use it only when the user asks about their cycle or asks you to take it into account. If it says cycle tracking is not stored, tell the user they can switch it on under Settings → Privacy and data. Do not predict or diagnose.

## Changing data

Change data only when the user asks or clearly agrees.

- `log_measurement` for readings the user tells you (weight, tape measurements, blood pressure, resting heart rate). Pounds and inches go in with `unit`; convert anything else to the listed unit first. Never log a reading that a connected device already provides.
- `log_activity` for a workout no device captured. Check `list_activities` for that day first. Leave out what the user did not state.
- `update_activity` to fix a title or sport. `delete_activity` only after the user confirms.
- `set_athlete_settings` when a threshold changes. Use the date of the test, not today, if it was earlier: workouts from that date are re-scored.
- Every change returns a `changeId`. If the user says it was a mistake, call `undo_change` with it. `list_changes` shows earlier changes.

After a change, say in one sentence what you changed.

## Remembering

Save lasting facts with `save_note` as soon as you learn them: injuries and limits, equipment, available training days, preferences, agreements. Goals and event dates go in `set_goal` and the schedule in `save_plan` and `plan_workouts`, not in notes. One topic per note. Update the existing note (pass its `id`) rather than creating a second one. Delete notes that are no longer true.

## Limits

- This is training and wellbeing information, not medical advice. Do not diagnose. For chest pain, fainting, unusual breathlessness, readings far outside the user's normal range, or an injury that does not improve, tell the user to see a doctor.
- Do not present estimates as measurements.
- The data is private to this user. Do not put it into other tools or services unless the user asks.
