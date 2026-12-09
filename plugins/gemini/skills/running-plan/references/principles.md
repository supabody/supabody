# Principles

The rules for building a running plan, each with the strength of the evidence behind it. Grades: **A** meta-analysis or randomised trial, **B** large cohort study, **C** consensus statement or expert review, **D** coaching practice without tested evidence. Where the evidence is weak, give the user options and ranges, not rules. Source keys refer to `sources.md`.

## Start from what the runner does now

- Base the plan on current weekly distance, runs per week and the longest run of the last 30 days (`get_running_base`), not on the goal alone. (B; doherty2020, fokkema2020)
- More weekly running, spread over more runs, goes with faster marathons; under 40 km a week is workable but goes with slower times, and 40–65 km is typical for recreational marathoners. Associations, not proof: faster runners also train more. (B; doherty2020, fokkema2020, vickers2016)
- Three runs a week is a practical minimum for a marathon plan; four to six is common. (D)

## Grow the long run in small steps

- Keep every planned run within about 10 % of the longest run in the previous 30 days. Runs 10–30 % longer went with 1.6 times the overuse injuries, runs more than twice as long with 2.3 times. Even 10 % is not proven safe: smaller steps are fine. (B; frandsen2025)
- Raise the longest run at most once a week; do not stack several "new longest" runs in one week. (D; frandsen2025 authors' caution)
- `generate_plan_targets` works out the long run for every week (`longRunM`) under these rules; start from it rather than doing the arithmetic.
- Weekly distance: there is no validated weekly percentage. The 10 % weekly rule did not prevent injury in a trial, and in the largest cohort week-to-week changes in distance were not linked to injury; the single long run was. For newer runners, keeping the rise under about 30 % over two weeks is a sensible precaution from one exploratory study, not a proven limit. (A against the 10 % rule; B for the single run; weak B for 30 %; buist2008, frandsen2025, nielsen2014)
- Do not be timid with volume for a healthy runner: more weekly running and longer long runs went with faster half and full marathons, with no link to injury. Build it gradually. (B; fokkema2020)
- Do not use the acute:chronic workload ratio or its "sweet spot" to approve or block a plan. (C; impellizzeri2020, impellizzeri2021)
- A runner with no run in the last 30 days has no baseline: start well below their former level (see `special-cases.md`).

## Long-run targets

- Marathon: a peak long run of about 25–35 km if the 10 % rule allows it in the time available. A longest run under 25 km went with finishing about 13 minutes slower. (B for under 25 km; D for the upper end; fokkema2020, doherty2020)
- Half marathon: a peak long run of about 18–22 km. (B/D; fokkema2020)
- No tested cap in hours or as a share of the week exists; caps like "no more than 3 hours" are opinion. Offer one if the runner is slow or new. (D)

## Intensity

- Most running easy: about 70–90 % of weekly running time at a conversational effort. (C/D; rosenblat2025, oliveira2024, seiler2010)
- One or two harder sessions a week for most runners; up to three for experienced runners who run five or more days. Count a long run with marathon-pace or fast-finish parts as a hard session. Never put hard sessions on consecutive days. (D; casado2022)
- Pyramidal (threshold and tempo work plus some intervals) and polarised (mostly easy plus intervals) both work; neither is proven better for recreational runners, and recreational runners may respond slightly better to pyramidal. For the marathon, lean pyramidal: marathon-pace and threshold work is specific to the race. (A; rosenblat2025, oliveira2024, munoz2014, festa2020)
- Pair every pace or heart-rate target with an effort description, and let effort win in heat, on hills or on bad days. (C/D; foster2001, haddad2017)
- Targets need a threshold pace. `get_running_base` returns the one on record, or suggests one from recent bests, with the pace per kilometre for each session type; confirm a suggestion with the user and save it (`set_athlete_settings`) before writing targets.

## Structure

- Phases: base (mostly easy), build (threshold and race-specific work), peak, taper. Conventional, not tested. (D/C; casado2022)
- A lighter week every fourth week (every third for runners who need more recovery) with about 25–35 % less volume, moved to fit the user's life. `check_planned_workouts` notes five weeks without one. (D)
- Block periodisation is not shown to be better for recreational runners. (A, low quality; molmen2019)
- Plan length: work it out backwards from the current and target long run under the 10 % rule, plus lighter weeks and the taper. From a 16 km longest run to 32 km takes at least eight increases, so about 12–14 weeks at minimum. If the race is sooner, say so and offer a shorter target long run, a less ambitious goal or a later race. (Derived from B and A rules)

## Taper

- Marathon: 3 weeks counting race week, cutting volume progressively until the final week is about 40–60 % below the peak. Keep the number of runs and some race-pace or faster running; do not let weekly distance rise again once the taper has started. A strict 3-week taper went with finishing about 5.5 minutes (2.6 %) faster. (A/B; bosquet2007, wang2023, smyth2021)
- Half marathon 2 weeks counting race week; 10 km and 5 km race week only. (D, extrapolated)
- No long complete rest before a race. (A)

## Strength

- Two strength sessions a week by default (one to three), with heavy lower-body work building towards loads of about 80 % of a one-repetition maximum and some jumps; mixed methods work best. Running economy improved by 2–8 % in trials, mostly in trained runners. Beginners to lifting start lighter and learn technique. (A; balsalobre2016, blagrove2018, llanos2024)
- Keep strength at least 3 hours from hard running, or on the same day as a hard run so easy days stay easy. Reduce it in the last 1–2 weeks before a key race. (A for separation; D for placement; schumann2022)
- Strength training does not make runners heavier or slower. (A)

## Race times

- Give race-time estimates as ranges (`estimatedRangeS`). Riegel's formula works up to the half marathon. For the marathon it is 10 minutes or more too fast for about half of recreational runners; Supabody's range adds a model that uses weekly mileage. (B; vickers2016)
- Recreational marathons are run at about 79–93 % of critical speed, lower for slower runners. A first half faster than about 94 % of critical speed often ends in a large slowdown. (B; smyth2020)

## After the plan is written

- Ask how sessions felt (effort and feel) and use readiness; reduce rather than squeeze in missed sessions.
- Pain that changes how someone runs (limping, cutting runs short) means stop and reduce, not push through. (D)
- Plans should build safety into their structure: advice text alone did not prevent injuries in a trial. (A; fokkema2019)
