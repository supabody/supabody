---
name: running-plan
description: Briefs you on current research for running plans from 5 km to the marathon and on the Supabody tools that give you the runner's data, the numbers of a draft and a place to write the plan. Use when the user wants a plan for a running race or goal, asks how to train for a 5 km, 10 km, half or full marathon, or wants a running plan reviewed or adjusted. Works with the plan skill.
---

# Running plans

You design the plan. Use everything you know about training runners; this skill adds two things you may not have: research newer than most coaching advice, with how strong each finding is, and the Supabody tools that hold the runner's data and the plan. Nothing here is a template, and nothing in Supabody decides for you.

## What the research adds

The details, graded, are in `references/evidence.md`. The points most often missing from general advice:

- **The single run is what matters for overuse injury, not the weekly total.** In 5,205 runners (Frandsen 2025), runs more than 10 % longer than the longest of the previous 30 days went with about 1.5 times the injury rate, and more than double the distance with 2.3 times; week-to-week changes in distance showed no link. The weekly "10 % rule" did not prevent injuries in a trial (Buist 2008).
- **More volume was not linked to more injury.** Higher weekly distance and longer long runs went with faster half and full marathons and no more injuries (Fokkema 2020). Do not hold back a healthy runner out of caution alone.
- **Polarised and pyramidal intensity work about equally** for recreational runners (Rosenblat 2025); recreational runners may do slightly better with pyramidal.
- **Do not use the acute:chronic workload ratio** as a safety measure (Impellizzeri 2020, 2021).
- **Riegel's formula is often 10 minutes or more too fast for the marathon** in recreational runners (Vickers 2016); `get_running_base` gives ranges that allow for it.
- **Never use 220 − age** for maximum heart rate; 208 − 0.7 × age (Tanaka 2001) is closer, and still ±10 bpm.
- **A taper of about two weeks** that cuts volume progressively by roughly 40–60 % while keeping intensity gave the largest gains (Bosquet 2007).
- **Heavy strength training** a couple of times a week improves running economy (Llanos-Lagos 2024) and does not slow runners down.
- **Do not plan by menstrual-cycle phase**; the evidence does not support it (McNulty 2020).

Where the research is weak (plan length, peak mileage, the rhythm of lighter weeks, session design), use your judgement and say that it is judgement.

## What Supabody gives you

- `get_running_base`: weekly running for 12 weeks, the longest runs of the last 30 and 90 days, best efforts, critical speed, race equivalents and finishing-time ranges for goals, the threshold pace (or a suggested one), and the training profile the user gave.
- `list_activities` and `get_activity` for individual runs; `get_training_load` and `get_readiness` for fitness, fatigue and recovery; `list_notes` for injuries and preferences.
- `set_training_profile` for what the user tells you about themselves (experience, injury history, a current race time they believe in, runs per week, how much volume and intensity they want, what else they want help with); `set_availability` for their days, time per day and long-run day; `set_goal` for the race and its course (surface, how hilly, total climb).
- `check_planned_workouts`: the numbers of a draft before you write it (distance, time, load, hard sessions, easy share, each week's longest run against the 30 days before, fitness), with flags only where strong research speaks.
- `save_plan` (weekly targets, with `distanceM` and `longRunM` if you set them), `plan_workouts` (workouts with structured steps; see `references/workouts.md`), and `get_plan` and `get_plan_compliance` to follow it.

## What to learn from the user

Before designing, know: the goal (race, date, distance, course, a target or "finish"); how they rate their running and how long they have run; their injury history; a race time that reflects their fitness now; how many days a week they want to run, which days, and which suits the long run; when they want to start; how much they want to build volume and how hard they want it; and what else they want help with (strength, mobility, nutrition, sleep). Much of it is in their data or their saved profile: ask only for what is missing, save the answers with `set_training_profile`, `set_availability` and `set_goal`, and summarise what you understood before you build.

Ask the screening questions in `references/special-cases.md` before a first plan, and refer to a doctor or physiotherapist where it says so. This is training guidance, not medical advice.

## Around the plan

Show the plan in plain words before writing it, write a week or two ahead rather than all at once, and adjust from how sessions went (`get_plan_compliance`, `get_readiness`, how the user says they feel). `references/race-week.md` covers pacing, fuelling and hydration; `references/sources.md` lists the studies.

The same text is available from Supabody's `get_planning_guide` tool for assistants without this skill.
