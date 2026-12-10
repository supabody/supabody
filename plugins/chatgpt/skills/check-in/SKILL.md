---
name: check-in
description: A short daily readiness check from the user's Supabody data, comparing last night's sleep, resting heart rate, HRV and current training load with their recent baseline. Use when the user asks "how am I doing today", "should I train today", for a morning check-in, or when run as a scheduled daily task.
---

# Daily check-in

Follow the insights skill for how to read Supabody. Then:

1. `check_in`. It returns today's `readiness` (ready, normal, take_it_easy or not_enough_data, with reasons), what is new since this assistant last checked in (workouts, sleep and recovery values, planned against done), today's and tomorrow's planned workouts, and how fresh each data source is. When the user only wants a look without marking it as seen, pass `peek: true`.
2. `list_notes`, and `get_metric_trends` for resting heart rate, HRV and sleep only if you need more than the readiness reasons give.
3. `get_overview` only if you need the training load or thresholds and `check_in` did not give them.
4. `check_in` says nothing about food. If the user tracks nutrition and wants it in the check-in, add `get_nutrition_digest` for yesterday and give it one line.

Answer in five lines or fewer:

- **Today:** follow `readiness`: ready = "good to go", normal = "train as planned, listen to your body", take_it_easy = "keep it easy or rest", with its first reason. With not_enough_data, say what is missing.
- **Last night:** time asleep and how that compares with their 14-day average.
- **Body:** resting heart rate and HRV against their 28-day baseline. Call out a change only when it is clearly outside their usual range.
- **Load:** form (fitness minus fatigue) and what the last few days added.
- **Suggestion:** today's planned workout if there is one, and whether to do it as planned, easier, or swap it; otherwise what kind of session fits, in line with their goal and notes.

If last night's data has not arrived yet, say so and base the answer on what is there. Do not invent a score of your own on top of `readiness`. This is not a medical assessment: if the numbers come with symptoms the user mentions (illness, pain, dizziness), advise rest and a doctor where appropriate.

If `askUser` lists a question, end with one of them in a single short sentence. The user's answer goes in with `update_activity` (effort and feel) or `log_measurement` (how they feel today); saving their answer is the one change a check-in may make.

When this runs as a scheduled task and nothing is new, say so in one line.

Change nothing in Supabody during a check-in unless the user asks.
