---
name: running-plan
description: Builds evidence-based running plans in Supabody for races from 5 km to the marathon, for recreational runners, from the user's own data. Use when the user wants a plan for a running race or running goal, asks how to train for a 5 km, 10 km, half or full marathon, or wants a running plan checked or adjusted. Works with the plan skill.
---

# Running plans

Supabody holds the runner's data and the plan. You make the plan, with the user, using the guide in `references/` and the checks Supabody runs. Follow the coach and plan skills for how to read and write Supabody; this skill adds what goes into a good running plan.

## Workflow

1. **Where they stand.** Call `get_running_base`: weekly distance and runs for 12 weeks, the longest run in the last 30 days, best efforts, critical speed, a finishing-time range for each running goal, and paces per kilometre for each session type from the threshold pace (or a suggested one to confirm and save). Add `get_overview`, `list_notes` (injuries, preferences) and `get_readiness`. If this skill's references are not loaded, `get_planning_guide` with the race distance returns them in one call.
2. **The goal.** Race, date, distance and priority go in `set_goal`. Compare any target time with `estimatedRangeS` and say plainly if it looks out of reach; offer a range rather than a single time.
3. **Their week.** Ask which days they can run, for how long, which day suits the long run, and whether they can do strength work twice a week. Save it with `set_availability`. Ask about injuries in the last year and anything a doctor has said.
4. **Check it is safe to start.** See `references/special-cases.md`: new runners, people coming back, older runners, anyone with symptoms or a medical condition. Suggest seeing a doctor where it says so.
5. **Shape the plan.** `generate_plan_targets` gives each week's phase, running distance and long run (`longRunM`), with the long run grown in safe steps, lighter weeks and a taper of the right length; its notes say if the race is too soon. Fill the weeks with sessions following `references/distances.md`, `references/principles.md` and the worked plan for the distance in `references/examples.md`.
6. **Propose in plain words.** The phases, the weekly pattern, the key sessions and how the long run grows, and next week day by day. Say what is evidence and what is common practice where it matters (the principles file marks each).
7. **Check before writing.** Call `check_planned_workouts` with the first weeks as drafts. Fix strong flags; explain or fix the others.
8. **Write after the user agrees.** `save_plan` with the agreed `weeklyTargets` and a note on the plan's logic, then `plan_workouts` a week at a time with sessions from `references/sessions.md` as steps with targets relative to threshold. `plan_workouts` returns `guardrails` for the weeks written; act on them.
9. **Keep it going.** Each week compare done with planned (`get_plan`, `get_plan_compliance`), check readiness, and adjust the coming weeks with `check_planned_workouts` before rewriting them. Write the next weeks a week or two ahead rather than all at once.

## Rules that matter most

- Grow the long run in small steps: keep any single run within about 10 % of the longest run of the previous 30 days.
- Most running easy; one or two hard sessions a week, never on consecutive days.
- A lighter week every fourth week, and a taper (race week for 5 and 10 km, 2 weeks for the half, 3 for the marathon, counting race week) that cuts volume progressively to about 40–60 % below the peak and keeps some intensity.
- Strength training twice a week, kept away from the day before hard runs.
- Race times as ranges, and ask how sessions felt. A plan bends to illness, pain and life; missed sessions are not made up.

The guide is the same text as Supabody's `get_planning_guide` tool, for assistants without this skill. This is training guidance, not medical advice.
