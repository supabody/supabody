---
name: log
description: Records something the user tells you in Supabody, such as a body measurement (weight, blood pressure), a meal or drink, a workout or strength session no device recorded, a new threshold such as FTP, or a fact to remember such as an injury. Use when the user says "log", "record", "note", "I weighed", "I ate", "I drank", "I did", "my FTP is now" or similar, or sends a photo of food or a barcode to record.
---

# Logging to Supabody

Follow the insights skill. Pick the tool by what the user said:

| The user tells you | Tool |
|---|---|
| A reading: weight, body fat, a tape measurement, blood pressure, resting heart rate, temperature | `log_measurement` |
| A meal, snack or drink | `search_meals` or `search_foods`, then `log_meal` |
| A meal they had that is on their meal plan | `get_meal_plan`, then `confirm_planned_meal` (`update_meal` afterwards for what differed) |
| A food diary file from another app | `start_meal_import` (the user imports it in the chat); or `preview_meal_import` then `import_meals` when the text is in the conversation |
| Plain water | `log_water` |
| A workout that no device recorded | `log_activity` |
| A strength session with exercises and sets | `log_strength_workout`, or `set_strength_exercises` to add sets to a session a device recorded |
| A test result or new threshold: FTP, threshold or maximum heart rate | `set_athlete_settings` |
| A race or target to train for | `set_goal` |
| An injury, preference or other lasting fact | `save_note` |

Rules:

- Call `get_current_time` first when the user gives a relative time ("this morning", "yesterday"). Leave the time out for "just now".
- Weights in pounds and lengths in inches go in as said, with `unit` "lb" or "in". Convert anything else to the unit the tool lists first (Fahrenheit to Celsius, mmol/L to mg/dL) and tell the user the converted value.
- To correct an earlier reading use `update_measurement` (find it with `list_measurements`), not a second entry.
- Blood pressure is two calls with the same time: systolic and diastolic.
- Before `log_activity`, check `list_activities` for that day so a device recording is not duplicated.
- Log only what the user stated. Do not fill in distance, heart rate or calories burned from guesses.
- Food: look in `search_meals` and `get_food_library` for something the user eats often, else `search_foods` by name or barcode and pass the food's `source` and `id` with the quantity eaten (`get_food` lists portion sizes). If nothing matches, or from a photo, log your own estimate and tell the user it is an estimate: every item needs energy, protein, carbohydrate and fat, and fibre, sugar, added sugar, saturated fat and sodium go on every item or on none, each with its `source`. Record alcohol only when the user has alcohol tracking on.
- Before logging food, check `get_meal_plan` for today when the user keeps a meal plan: a planned meal they had is logged with `confirm_planned_meal`, not a second `log_meal`.
- If the tool refuses because a data category is switched off, pass on what it says. Do not try another tool.

Confirm in one sentence what was saved. If the user says it was wrong, call `undo_change` with the `changeId` the tool returned.
