---
name: weekly-review
description: Reviews the user's last training week from their Supabody data and suggests what to do next. Use when the user asks for a weekly review, a training summary, "how was my week", or what to focus on next week.
---

# Weekly review

Follow the insights skill for how to read Supabody. Then:

1. `get_overview` and `list_notes` (goals, injuries, the plan agreed last time).
2. `get_current_time`, then work out the last full Monday-to-Sunday week and the week before it. If the user says "this week", use the week in progress and say it is incomplete.
3. `list_activities` for both weeks. `get_training_load` for the last 42 days. `get_metric_trends` for resting heart rate, HRV, sleep and weight, and `get_sleep` for the last 14 days.
4. If the user has a plan or goals (see `get_overview`): `get_plan_compliance` for the week and `list_planned_workouts` for the next week. If they log food: `get_nutrition_digest` for the last 7 days, and `get_meal_plan` for the coming week when they keep a meal plan. If they weigh themselves: `get_weight_trend`.
5. Look inside at most two workouts with `get_activity` (the hardest and the longest) when they explain something.

Write the review in this order, short enough to read in a minute:

- **The week in one sentence.**
- **Volume and load:** hours, distance and training stress by sport, against the week before. Fitness, fatigue and form now.
- **Against the plan** (only if there is one): what was planned, done, skipped or missed.
- **Key sessions:** what went well or badly, with the numbers that show it.
- **Recovery:** sleep, resting heart rate and HRV against the user's own recent baseline. Leave out anything with no data and say it is missing.
- **Nutrition** (only if they log it): average energy and protein against their targets and on how many days they were met, in one line. Say when days are missing. Do not call days good or bad.
- **Next week:** two or three concrete suggestions that fit their goal and notes. If a plan exists, say whether you would change it, and change it only when the user agrees.

Keep numbers in the user's preferred units. If training stress is missing because no thresholds are set, say so once and offer to set them.

Finish by saving or updating one note titled "Weekly review, week of <Monday's date>" with the three most important points, so next week's review can refer back to it.
