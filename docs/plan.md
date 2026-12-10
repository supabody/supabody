# Supabody — project plan

## Context

Supabody (supabody.app) is an AI-native health data foundation: it collects a user's activity, health, nutrition and training-plan data in one place and exposes it to the user's own AI assistant (Claude, ChatGPT, Gemini, others) through an MCP server, in-chat widgets, a read-only web dashboard and mobile apps. The assistant reads and explains the data, suggests training and nutrition options based on it, and is the only editor of health data. Supabody is fully automated software that provides training and wellness information: no human coaching, no professional services, no medical advice. The closest model is athletedata.health; ideas are also taken from Tredict, Intervals.icu, Runna, OpenAthlete and the Nutrition MCP.


## Decisions made

| Topic | Decision |
|---|---|
| License | AGPL-3.0. Note: it does **not** block commercial hosting by others; it only forces them to publish changes. |
| Hosted and self-hosted | The same code runs supabody.app and every self-hosted server; hosted-only features are switched on by configuration. |
| Surfaces, in order | 1) MCP server + web app, 2) in-chat widgets, 3) iOS/Android apps (React Native + Expo). |
| Editing in the web app (2026-12-09) | Read-only, with one exception: strength training. The web app runs strength workouts (log sets, finish with a rating) and lets the user edit, add, skip and move planned strength days and save workouts, like the Tally app. Same functions and change log as the MCP tools (actor `web`, undoable); days the user changed are protected from the assistant. |
| Editing rule | Web and mobile apps can edit only profile data (name, location, gender, birth date, units, timezone) and manage connections. All health, activity, nutrition and plan data is changed only through MCP tools. |
| First release focus | Data foundation: unified model, Garmin, FIT/GPX/TCX file import, Intervals.icu. |
| Device data | Official APIs + file import. No aggregator, no unofficial connectors. |
| Oura, Strava, Whoop | Build them in a later phase, each behind its own switch, after checking each provider's terms for use with AI assistants. |
| Bring your own assistant | The user's own assistant (Claude, ChatGPT, Gemini, others) does the thinking: it builds training plans from the user's data, explains trends and makes changes through MCP tools. Supabody provides the data, the calculations, the checks and the know-how (skills, a guide tool, prompts). Using Supabody with your own assistant is free. |
| Paid plans (2026-12-10) | Users without their own AI subscription can pay for an AI assistant included in the hosted service, with a monthly allowance of assistant credits. The paid product is the hosted service and its included assistant; the AGPL source stays free to self-host. Self-hosted servers run without it. |
| Proactive check-ins | Assistant-side only: a check-in tool plus docs for scheduled tasks in Claude/ChatGPT. |
| Compliance | EU hosting, GDPR first. |
| Sign-in | Email magic link + Google + Apple. |
| Stack | TypeScript monolith + Postgres. |

## Architecture

One Docker image, one Postgres. `docker compose up` is the whole self-host story.

- **Runtime:** Node 24, Hono, strict TypeScript. One process serves the JSON API, the MCP endpoint (`/mcp`, Streamable HTTP), the built SPA and the widget bundles. Background jobs run in the same image (`SUPABODY_ROLE=all|web|worker`, default `all`).
- **Database:** Postgres 17+, Drizzle ORM and migrations. No TimescaleDB, no Redis.
- **Jobs:** pg-boss (webhook processing, sync, file parsing, metric recomputation).
- **Auth:** better-auth for user sign-in and as the OAuth 2.1 authorization server for MCP clients (protected-resource metadata, PKCE, CIMD, DCR). Kept behind our own thin `auth` module and version-pinned, because the CIMD plugin is beta.
- **MCP:** `@modelcontextprotocol/sdk` + `@modelcontextprotocol/ext-apps`.
- **Web:** React + Vite SPA, TanStack Query/Router, a chart library chosen in phase 1.
- **Mobile (phase 4):** Expo app in the same monorepo.
- **Validation and types:** Zod schemas in a shared package, used by server, SPA, widgets and mobile. No codegen.
- **Hosted deployment:** single EU VM (or two: app + Postgres) with nightly encrypted off-site backups. Hosted-only features (billing, assistant credits) are config flags in the same AGPL codebase.

### Repository layout (pnpm workspaces)

```
supabody/
  apps/server/        Hono app: api/, mcp/, auth/, jobs/, providers/, ingest/, metrics/, db/
  apps/web/           React/Vite SPA (built into the server image)
  apps/mobile/        Expo app (phase 4)
  packages/shared/    Zod schemas, types, units, sport taxonomy
  packages/widgets/   MCP Apps UI bundles (phase 3)
  docker/             Dockerfile, compose files, setup.sh (self-hosting), backup and restore
  docs/               self-hosting, provider setup, assistant setup
  AGENTS.md, CLAUDE.md, LICENSE, README.md
```

`AGENTS.md` fixes the conventions for coding agents: the stack above (no framework swaps), Zod at every boundary, a test for every provider mapper and MCP tool, no health-data writes outside `mcp/`.

### Provider adapter pattern

Each provider is one folder under `apps/server/src/providers/<name>/` implementing a common interface: `oauth` (connect/refresh/revoke), `webhook` (verify + enqueue), `sync` (pull/backfill), `map` (provider payload → canonical records), optional `pushWorkout`. Raw payloads are stored before mapping so data can be re-mapped.

### Credential modes: hosted vs self-hosted

Every adapter supports two credential modes behind the same interface, selected by configuration. Mapping, storage and MCP tools are identical in both.

- **Partner mode (hosted supabody.app):** Supabody's own approved partner/business app per provider, webhooks/push where offered.
- **Personal mode (self-hosted, the default for self-hosters):** the self-hoster's own personal or self-registered credentials, entered in an admin settings page (or env vars), with polling where the personal tier has no webhooks. No Supabody credentials ever ship in the repo.

| Provider | Hosted (partner mode) | Self-hosted (personal mode) |
|---|---|---|
| Garmin | Starter/Enterprise app: push webhooks, Training API workout push | Garmin Personal API key: pull-only activities (FIT), health, women's health; no workout push |
| Intervals.icu | OAuth app | Personal API key; also the self-hoster's workout-push route to Garmin, Wahoo and others |
| Polar, Withings, Wahoo | Approved app | Own self-registered developer app (free, self-serve) |
| Oura, Whoop, Strava | Approved app (subject to each provider's terms) | Own developer app (each allows a small number of users without review) |
| Coros, Suunto | Partner app (application needed) | No personal tier: file import, or via Intervals.icu / Apple Health / Health Connect |
| Apple Health, Health Connect | Supabody mobile app | Same app pointed at the self-hosted server URL |

`docs/providers/<name>.md` gives self-hosters step-by-step instructions for obtaining each personal credential. Features a personal tier lacks (e.g. Garmin workout push) are reported by the adapter as capabilities, so the MCP tools and UI explain the alternative instead of failing.

### Data model (canonical, provider-independent)

Based on a study of Terra's OpenAPI spec (`tryterra/openapi`, Apache-2.0) and the Open Wearables schema (`the-momentum/open-wearables`, MIT). Shape follows Open Wearables (few generic tables, a metric catalogue, priority applied at read time); field vocabulary, the strength model and the planned-workout model follow Terra. Where both have known weaknesses, Supabody deviates (listed below).

**Identity and provenance**
- `users`, `profiles`, `consents` (per data category and provider), better-auth tables for sessions and OAuth clients/grants.
- `connections`: one per user and provider; credential mode, tokens encrypted at application level, scopes/permissions, status, last sync.
- `data_sources`: the device or app a record came from, under a connection (or a file import). Tiered identity as in Open Wearables: device id, else app id + model, else model + source name.
- `raw_payloads`: append-only store of every webhook body, API response and uploaded file (JSONB or file reference), with content hash and received time. Canonical tables are rebuildable from it. (Open Wearables keeps these outside Postgres; Terra customers are told to keep them. We keep them in Postgres with a retention setting.)
- `sync_runs` and per-provider `capabilities`/`coverage` declarations (what each provider can deliver, in each credential mode).

**Sessions** (things with a start and an end)
- `events`: user, data source, `external_id`, category (`workout`, `sleep`, `meal`, `menstrual_cycle`), type, start/end as UTC instants, **UTC offset and IANA zone as separate columns**, entry method (device, manual, assistant, file), `provider_state` (for records a provider may still revise), revision, `deleted_at`, `duplicate_of`.
- `workout_details`: Terra's activity vocabulary as typed columns with units in the names (distance, elevation gain/loss, avg/max HR, power, speed, cadence, calories, moving vs elapsed time, normalized power, intensity factor, training stress), plus HR and power zone durations.
- `workout_laps` (with Terra's `trigger_method`, so auto-splits and manual laps can be told apart) and `strength_sets` (Terra's exercise → set model: load type, set type, reps, weight, RIR/RPE, superset group).
- `workout_streams`: second-by-second data as one compressed columnar record per workout and channel (HR, power, speed, cadence, altitude, position, temperature), with elapsed-timer time alongside wall-clock time and a recorded sample interval. Not one row per second.
- `sleep_details`: stage durations, efficiency, latency, nap flag; the hypnogram stored as stage-change events (Terra's approach).
- **Upsert rule:** match on (connection, `external_id`) first and overwrite with the newer payload; fall back to (data source, start, end). Open Wearables shipped timestamp-only matching first and got duplicate rows.

**Time series and day values**
- `metric_types`: the catalogue. Stable integer ids in ranges per category, a code, one canonical unit (UCUM), value kind (instant, mean, cumulative). Seeded from Open Wearables' 143 series types, named in IEEE 1752 / Open mHealth style, with mapping tables to HealthKit identifiers, Health Connect record types, Garmin fields and Terra field names. Provider-specific metrics (e.g. Garmin body battery) get their own range.
- `samples`: (data source, metric type, recorded time, offset, window seconds, value); unique on (data source, metric type, recorded time); monthly partitions. All non-workout series live here: heart rate, HRV, SpO2, respiration, stress, weight and body composition, blood pressure, glucose, temperature, steps.
- `aggregates`: per data source, metric and period (day/week/month) with sum/avg/min/max/last/count and `computed_by` (`provider` or `supabody`), so a provider's own daily totals are never mixed with samples. Day values are keyed by local date, not by a UTC instant.
- `scores`: provider-computed readiness, recovery, sleep, strain, stress, body battery in one generic table (kind, value, scale, provider, components), not vendor-specific columns.
- Each metric has exactly one home. "Daily", "body" and "sleep" summaries are computed views over `samples`, `aggregates`, `scores` and `events`, which removes Terra's overlap between its Daily, Body and Sleep objects.
- **Missing vs zero:** null means not reported; the provider coverage table says whether a provider can report it at all; zero means zero.

**Source priority and duplicates**
- `source_priorities` per user (provider and device-type ranking, sensible defaults). Applied when reading, never by discarding data at ingest.
- Read modes from Open Wearables: all sources; best source per day; for sessions, drop a session covered by a better-ranked source; for movement totals (steps, energy), merge across sources counting each moment once.
- Cross-provider duplicate workouts (same workout from Garmin, a FIT upload and Apple Health) are linked by time overlap through `duplicate_of`, not deleted.

**Taxonomy**
- Sport + sub-sport + environment, from the FIT profile enums. A mapping table per provider (Open Wearables' tables are the starting point); unknown types map to `other` and are logged.

**Athlete settings and computed training metrics**
- `athlete_settings` with history: FTP, threshold pace and HR, max HR, zones. History is required so training stress for past workouts stays correct.
- Daily load, CTL/ATL/TSB, zone distribution, power and pace curves, HRV baselines and Terra-style metric trends (baseline, average, delta), recomputed by jobs.

**Nutrition (phase 2)**
- `meals` are events; `meal_items` are separate rows with stable ids, quantity and unit, optional barcode or food-database id.
- Nutrients as typed columns for the headline set (energy, protein, carbs, fat, fibre, sugar, added sugar, saturated and trans fat, sodium, caffeine, alcohol) plus a nutrient table for the long tail in correct units (µg where appropriate; Terra stores those in mg). Null means not measured.
- `user_foods`, `saved_meals`, `hydration` events, goals. Open Food Facts data in a separate cache table (ODbL share-alike).

**Planning (phase 2)**
- Terra's current design: `workout_templates` (sport, environment, estimates) → step blocks with repeat counts → steps (completion condition, intensity type, targets with low/high, notes, strength and swim details); `planned_workouts` schedule a template on a date and track push status per target (Garmin, Intervals.icu) and the completed event.
- Each push returns **coercion warnings** when a device cannot represent a step, surfaced to the assistant.
- `goals` (events such as a marathon date), `training_plans` grouping planned workouts.

**Assistant memory and audit**
- `notes` the assistant can write and read across chats.
- Every MCP write is versioned and logged (tool, OAuth client, time) so changes can be listed and undone.

### Ingestion lessons to build in (from Open Wearables' code and issues)

- Webhook endpoints store the raw payload, enqueue a job and return at once (Garmin times out at 30 s). Heavy providers get their own job queue.
- Garmin does not sign webhooks: the callback URL carries a secret token. Configure push delivery only.
- Garmin `activities`, `activityDetails` and the FIT file describe the same workout: dedup on activity id. Only send the bearer token to `*.garmin.com` when downloading FIT callbacks.
- Garmin epochs arrive one per activity type per 15-minute slot and large pushes arrive split: sum within the slot, serialise per slot.
- Garmin backfill is one request per user, range and type (repeat returns 409), 30 days at most, and needs the user's historical-data permission; on reconnect request only the gap. Deregistration pings can be stale: verify the grant before disconnecting.
- Token refresh under a per-connection lock (Postgres advisory lock, since there is no Redis); on 401 re-read the stored token before failing.
- Always carry an explicit offset; never bucket days at UTC midnight. Day-valued provider data is keyed by the provider's calendar date.
- Strava-style "ping then fetch" webhooks need delayed retries because streams are often not ready.
- Mobile sync payloads follow Open Wearables' SDK record shape (type, start, end, offset, value, unit, source app/device); handle HealthKit condensed series to avoid double counting.

### Reference repositories

| Repo | License | Use |
|---|---|---|
| `openathleteorg/openathlete` | AGPL-3.0, TypeScript | Port directly: provider adapter interfaces, Garmin Personal API client (`garmin-personal/`), Polar/Suunto/Coros/Strava adapters, MCP tool layout and response presenters |
| `the-momentum/open-wearables` | MIT, Python | Schema design, metric catalogue, provider mapping tables, Garmin partner webhook and backfill handling, mobile sync payload |
| `tryterra/openapi` | Apache-2.0 | Field vocabulary, strength and planned-workout models, mapping reference |
| `sports-alliance/sports-lib` | AGPL-3.0, TypeScript | Port: normalized power, training stress, power curves, RR/HRV analysis, grade-adjusted pace; FIT/GPX/TCX importers; fixture files |
| `GoldenCheetah/GoldenCheetah` | GPL-3.0, C++ | Reference algorithms for CTL/ATL/TSB, critical power, W′, TRIMP |
| `pablo-albaladejo/kaiord` | MIT, TypeScript | Structured-workout conversion (FIT, TCX, ZWO) |
| `endurain-project/endurain`, `dreeveapp/dreeve`, `wger-project/wger` | AGPL-3.0 | Sync-state and rate-limit design; FTP history and dashboards; nutrition and exercise models |
| `yuhonas/free-exercise-db` | Unlicense (data only; its images are not used) | Core exercise library, shipped in `apps/server/data/exercises/core` |
| wger.de exercise data | CC-BY-SA 3.0/4.0, CC-BY 4.0, CC0, per record and per image | Extra exercises and pictures, shipped apart in `apps/server/data/exercises/wger` and credited per item; see `THIRD_PARTY_NOTICES.md` |
| `garmin/fit-javascript-sdk`, `openfoodfacts/openfoodfacts-js`, `kingstinct/react-native-healthkit`, `matinzd/react-native-health-connect` | various | Used as dependencies (confirm the FIT SDK license terms suit AGPL distribution) |

Not covered by any of these and built from scratch: Intervals.icu adapter, Garmin Training API workout push, the partner/personal credential-mode switch.

### MCP design

- Scopes per domain and direction (`activities:read`, `nutrition:write`, …), shown on the consent screen.
- Read and write tools kept separate; every tool has `title`, `readOnlyHint`/`destructiveHint`/`openWorldHint`; names ≤ 64 characters. These are Claude and ChatGPT directory requirements.
- Compact, token-conscious responses: summaries by default, streams only on request and downsampled.
- `get_current_time` (user timezone) and `get_overview` (profile, connections, recent load, data freshness) as entry points.
- `check_in` tool for scheduled assistant tasks: returns what changed since the last check-in.
- Clinical readings (blood pressure, glucose, SpO2, ECG) sit behind their own scope and can be withheld per client, as athletedata.health does for ChatGPT.
- "Training information, not medical advice" stated in server instructions and docs; no medical claims anywhere (keeps Supabody outside EU medical-device rules).
- Know-how reaches every assistant: as skills in the plugins (Agent Skills format, the same files for Claude, ChatGPT/Codex and Gemini CLI), over the MCP Skills extension for hosts that load skills from a server, through a read-only `get_planning_guide` tool for hosts that only call tools, and as prompts (`plan_race`, `adjust_plan`) where hosts show them. Only tools are reliably used by every host, so nothing depends on the other channels.
- Workflow tools over thin wrappers: `get_running_base` gathers what a running plan starts from in one call; `check_planned_workouts` checks a draft against research-based guardrails before anything is written, and `plan_workouts` returns the same flags. New tools publish an `outputSchema`.

## Phases

Each phase ends in something usable.

**Phase 0 — Foundations**
- Monorepo, AGPL license, AGENTS.md, CI (typecheck, lint, Vitest, Playwright, image build), Docker image and compose files.
- Auth (magic link, Google, Apple), profile editing, consent records, full data export and account deletion.
- Non-code, start immediately: apply for Garmin Connect Developer Program (Starter tier), draft privacy policy, terms and a data protection impact assessment, pick the EU host.

**Phase 1 — Data foundation, MCP, web**
- Canonical schema, raw payload store, dedup, metrics jobs.
- File import: FIT (official Garmin JS SDK), GPX, TCX, Garmin bulk export archive. This is also the answer to Garmin Starter having no history backfill.
- Credential-mode framework (partner vs personal) and the admin settings page for self-hosters' personal credentials.
- Garmin: partner mode on Starter (push webhooks: activities, health, women's health); personal mode on the Garmin Personal API (scheduled pull, read-only).
- Intervals.icu: OAuth (partner mode) and personal API key (personal mode), activities + wellness in, webhooks.
- MCP server with OAuth; read tools for activities, streams, health, sleep, body, metrics; write tools for manual entries, athlete settings, notes, source priority.
- Web app: onboarding, connections, file upload, read-only dashboard (activity list and detail, load chart, sleep/HRV/body trends), "connect your assistant" guides for Claude, ChatGPT, Gemini, Le Chat.
- Launch hosted beta; submit to the Claude connector directory.

**Phase 2 — Nutrition tracking and training plans**
- Meal, water, weight and goal tools; food search and barcode lookup via Open Food Facts and USDA FoodData Central.
- Goals/events, plans, structured workouts; rolling two-week push to Garmin (Training API) and Intervals.icu (which forwards to Wahoo and others); completed-vs-planned matching.
- `check_in` tool and scheduled-task guides.
- Dashboard: calendar, plan view, nutrition view (all read-only).

**Phase 2.5 — Planning data (inspired by Intervals.icu)**

A study of Intervals.icu (2026-12-02) showed far more analysis than an ordinary person can use. Supabody takes only
what helps the user's assistant plan training well, and interprets it on the server (a status plus short reasons), so
any assistant can act on it without sports-science knowledge. Gear tracking and coach/follower sharing are out of scope.

1. Training load without a power meter: heart-rate load from time at each heart rate (HRSS), pace load for runs,
   per-activity-type shares (strength adds fatigue only; yoga and mobility add nothing), and a weekly ramp status.
2. One daily readiness answer (HRV, resting heart rate, sleep, form, how the user feels): `ready`, `normal`,
   `take_it_easy` or `not_enough_data`, with reasons.
3. Subjective data collected by the assistant: effort and feel per workout; sleep quality, soreness, stress, mood,
   motivation and injury per day; `check_in` lists what to ask.
4. Threshold suggestions (new max heart rate, higher threshold heart rate or pace, FTP for power users), applied only
   after the user agrees.
5. A one-line summary of each workout from detected intervals ("6×5 min hard, 2 min easy").
6. Planning inputs: weekly availability, A/B/C goal priority, generated weekly targets with recovery weeks and a
   taper, estimated race times for runners.
7. Later, on demand: strength sessions in plans, Hevy/Strong import, more wellness providers.

**Phase 2.6 — Evidence-based running plans**

The user's assistant designs running plans from 5 km to the marathon for recreational runners, using what it
knows about training. Supabody supplies the data, the numbers and a briefing on current research
([research/running-plans.md](research/running-plans.md)), and decides nothing: the server flags only what strong
research speaks to (a single run much longer than the 30-day longest, the taper before a half or full marathon),
each flag with its finding, and leaves every other choice to the assistant.

1. `get_running_base`: weekly running, longest recent runs, typical speed, best efforts, critical speed and a
   finishing-time range per running goal (Riegel as the fast end, wider for the marathon and low volume).
2. `check_planned_workouts` as a calculator for drafts (weekly distance, time, load, hard sessions, easy share,
   longest run against the 30 days before, fitness), with the same flags on `plan_workouts`; running distance
   and long run in weekly targets, set by the assistant.
3. The `running-plan` skill as an evidence briefing (graded evidence, how to write workouts, special cases,
   race week, sources), served in the plugins, over the MCP Skills extension and by `get_planning_guide`;
   prompts `plan_race` and `adjust_plan`.
4. A training profile (`set_training_profile`: experience, injury history, a current race time, runs per week,
   volume and intensity preferences, extras), read back by `get_running_base`, whose race equivalents use the
   reported race time; the course of an event on the goal (surface, how hilly, total climb). `generate_plan_targets` stays a generic load outline that the assistant may shape
   (`taperWeeks`, `maxGrowth`) or ignore.

**Phase 3 — In-chat widgets**
- MCP Apps bundles in `packages/widgets` (activity, plan calendar, daily nutrition, readiness/load), exposed via dedicated `show_*` tools, one implementation for Claude and ChatGPT with host feature detection.
- ChatGPT app submission; Claude Verified review.

**Phase 4 — Mobile apps**
- Expo app: sign-in, connections, read-only dashboard, profile.
- Apple Health and Health Connect sync; workout delivery to Apple Watch if WorkoutKit allows (to verify).
- App Store and Play health-data declarations, including consent for sharing with third-party AI.

**Phase 5 — More providers**
- Oura, Whoop, Strava (each subject to its terms for AI use), Polar, Withings, Wahoo, each in both credential modes; partner applications to Coros and Suunto (partner mode only).


## Risks to keep in view

1. **Provider terms.** Each provider's terms decide whether its data may be passed to an AI assistant; every connector stays behind its own switch.
2. **MCP auth churn.** better-auth's CIMD support is beta and the next MCP spec revision is due 2026-12-15. Auth stays isolated in one module with contract tests against real clients.
3. **GDPR Art. 9.** Explicit consent per category and provider, clear notice that the user's assistant provider receives the data, deletion within provider-required windows.
4. **Gemini.** Custom MCP servers in the consumer Gemini app are limited to adults in the US with personal accounts, in English, and there is no public directory; support is "works as custom connector" until that changes. Gemini CLI loads the extension, its skills and its prompts.
5. **Hosts that only call tools.** ChatGPT and the Gemini app do not reliably use MCP prompts, resources or skills from a server, so the guide is also a tool and the most important rules are also server checks.

## Verification

- `pnpm test` (Vitest): every provider mapper against recorded fixture payloads; every MCP tool; metrics against known FIT files.
- MCP contract tests with the official SDK client and MCP Inspector: OAuth flow (CIMD and DCR), scopes, tool annotations.
- Playwright: sign-up, connect provider (mocked), upload FIT, dashboard renders, export and delete account.
- `docker compose up` smoke test in CI from a clean checkout.
- Each adapter's test suite runs in both credential modes (mocked provider); a self-host run-through with a real Garmin Personal API key and Intervals.icu personal key before the phase 1 release.
- End of phase 1, manually: add the hosted `/mcp` URL as a custom connector in Claude and ChatGPT, upload a real FIT file, ask the assistant to summarise the week and log a manual weight; confirm the dashboard shows both and the audit log records the write.

## Status

**Phases 0, 1 and 2 are built, plus assistant plugins** (first-version draft, 2026-12-02). Nothing
is deployed. Where the build differs from the plan above, and what is not verified:

### Deviations

- **TypeScript 7** is the compiler; TypeScript 6 is installed only for the linter.
- **Exercise library** (strength parity with Tally Workout, step 1, 2026-12-09): about 1,740
  exercises from free-exercise-db (Unlicense) and wger (Creative Commons, per item), shipped as two
  separate bundles in `apps/server/data/exercises` and refreshed with `pnpm exercises:update`. Search
  runs in memory (static data, no `pg_trgm`); the `exercises` table mirrors the files at startup.
  The library ids are free-exercise-db's own (`Barbell_Bench_Press_-_Medium_Grip`), not slugs.
  wger videos (1.7 GB) are linked on wger.de, not copied. MCP: `search_exercises`, `get_exercise`.
- **Strength prescriptions** (step 2, 2026-12-09): a strength workout is saved set by set on its
  template (`workout_templates.strength`, schema in `packages/shared/src/strength-plan.ts`) and
  also written as blocks and steps, so device export, Intervals.icu, totals and checks work
  unchanged. Older reps-step plans are read back as a prescription. Planned workouts carry
  `source`, `user_modified` and `version`: assistants pass `expectedVersion`, and days the user
  changed in the app are protected unless `overrideUserModified`. New tools: `skip_planned_workout`,
  `move_planned_workout`. A user's own exercises live in the prescriptions and logged workouts,
  with no table of their own yet.
- **Gym mode** (step 3, 2026-12-09): `/train` and the planned-workout pages run, edit, skip and
  move strength days in the web app; drag a planned strength day to another day on the Plan
  calendar or the Today week strip (pointer events: a mouse drags at once, a finger after a short
  hold). MCP `get_active_session` shows the workout in progress.
- **Maxes, progress, muscles, programs** (step 4, 2026-12-10): `lifter_maxes` (one-rep max and
  training-max percent per exercise, from a date) with `update_max`. Planned sets may give `load`
  as a percent of a max: the weight is computed when the day is written, when a session starts, and
  again for days still to come whenever a max or the weight step (`profiles.weight_step_kg`)
  changes. `get_strength_summary` counts work sets per muscle (1 for primary, 0.5 for secondary),
  and the Progress page draws them on our own front/back figure. Programs are code, not JSON
  (`packages/shared/src/programs.ts`, our own write-ups of public schemes): `program_enrollments`
  plus `planned_workouts.program_enrollment_id`/`program_session`, scheduled six weeks ahead by
  the hourly job. A session never replaces a day that already has a strength workout. Reminders
  are not built (web push needs a service worker).
- **Hosting:** supabody.app runs this code; its deployment configuration lives in a separate
  private repository. Self-hosters use plain Compose with the one-command `docker/setup.sh`; see
  [self-hosting.md](self-hosting.md).
- **MCP scopes** are `data:read`, `data:write`, `clinical:read` and `offline_access`, not one pair per
  domain: a consent screen with three plain choices is easier to understand. Per-category control is
  the user's storage consent in Settings → Privacy and data. The sign-in challenge offers all three; the user
  decides on the consent screen (clinical readings start unticked).
- **MCP SDK:** `@modelcontextprotocol/server` v2 (stateless handler), not the v1 `sdk` package.
- **Web navigation** is a left menu (a bottom tab bar on phones) with five screens, Today, Activities,
  Plan, Progress and Nutrition, and Settings apart. Progress gathers training, recovery and body, each
  section shown only when it has data. Fitness, fatigue and form are called Fitness, Tiredness and
  Freshness in the web app; the API and the MCP tools keep their names.
- **No admin settings page.** Partner apps are configured with environment variables; personal keys
  are entered per user on the Data sources page.
- **`samples` is not partitioned** yet. Add monthly partitions when a real instance shows the need.
- **Raw payloads are not kept for ever:** provider responses and webhook bodies are deleted after
  `RAW_PAYLOAD_RETENTION_DAYS` (default 90, 0 = keep). Uploaded files are kept. Canonical tables are
  therefore rebuildable from raw payloads only within that window, or from uploaded files.
- **`sync_runs` is built** (per connection: trigger, outcome, record counts, error kind, message;
  newest 50 kept; shown on Data sources). The per-provider coverage table is not built.
- **Per-assistant disconnect:** the Assistant page lists connected assistants. Access tokens are
  signed, so `/mcp` also checks on every request that the user's grant still exists and is not
  newer than the token. Refresh tokens rotate; a repeated refresh within 60 s gets the same answer.
- **Onboarding** is a three-step guide on the Today page, not a wizard; hiding it is remembered
  per browser.
- **Garmin mode follows the server:** with a Garmin app configured (the hosted service, Starter tier)
  only Garmin's sign-in is offered; without one, only Personal API keys. `GARMIN_PERSONAL_KEYS`
  overrides; existing connections keep their mode, but an expired personal key
  can only be replaced while personal keys are offered.
- **Garmin partner mode** handles push, history requests (`GARMIN_BACKFILL_DAYS`, default 90, paced
  background jobs, only the gap on reconnect), deregistration and permission-change notices and
  cycle tracking. Workout push through Garmin's Training API is not built: the request format still
  needs research.
- **Cycle tracking** (Garmin, both modes) is stored as `menstrual_cycle` events behind the
  `reproductive_health` consent: start date and lengths only; no forecasts, symptoms or pregnancy
  data. Pushed cycle data is dropped unstored without that consent.
- **Consent controls storage and erasure:** every raw kind an adapter stores is declared with its
  consent categories (`rawKinds`); pushes of kinds the user does not allow, or that Supabody does not
  map, are dropped unstored, and polls only ask for allowed kinds. Withdrawing a category deletes
  everything held in it, raw payloads and audit copies included (`ingest/erase.ts`); withdrawing
  assistant access revokes every assistant's tokens; deleting the account first tells each provider
  to end Supabody's access (Garmin deregistration).
- **Computed training metrics:** power and pace curves per workout (`workout_curves`, computed at
  ingest, backfilled at worker start, versioned), zone distribution per week or month, and metric
  baselines (7-day average against a 28- or 60-day baseline, computed at read time). Best efforts
  are measured over clock time; a pause counts as zero. Grade-adjusted pace, critical power, W′ and
  RR-interval analysis are not built.
- **Strength training:** `strength_exercises` → `strength_sets`. Imported from FIT `set` messages
  or logged by the assistant. Estimated one-rep maximum uses the Epley formula.
- **Nutrition:** every nutrient figure lives on `meal_items` (a totals-only meal is one item);
  saved-meal items and the long tail on foods are JSON. Open Food Facts text search uses
  search.openfoodfacts.org; USDA is optional (`USDA_API_KEY`) with its own cache tables; food lookups
  are rate-limited in process.
- **Nutrition parity with the Nutrition MCP** (akutishevsky/nutrition-mcp, MIT; read for behaviour,
  nothing copied). Built on top of the phase 2 nutrition model:
  - *Meals:* a source per nutrient figure (`meal_items.nutrient_sources`), consistency rules on
    logging (`nutrition/meal-rules.ts`), limits as well as targets, goal progress for a day, search
    over past meals, portions on saved meals and foods, alcohol tracking as an opt-in, repeat-safe
    logging (`idempotencyKey`).
  - *Body:* weight updates, the smoothed weight trend with a target weight, tape measurements at
    nine sites, active energy with an activity-credit setting, weight and length unit preferences.
  - *Apple Health without the mobile app:* an iPhone Shortcut sends weight, active energy and more to
    `/api/apple-health/sync` with a per-connection token and can write logged nutrition back to
    Health; see [providers/apple-health.md](providers/apple-health.md). The phase 4 app remains the
    full route.
  - *Analytics, computed at read time from day totals:* trailing 7/14/30-day figures, averages per
    calendar week, month, quarter or year, meal patterns and a digest of one period
    (`read/nutrition-trends.ts`, `read/nutrition-digest.ts`; shapes in
    `packages/shared/src/nutrition-insights.ts`). A day counts for a nutrient only with meals and a
    whole total; a running day is never averaged; each day is judged against the goals in force that
    day, with counted exercise energy taken off the energy figure. The weekly summary is also an MCP
    resource (`supabody://nutrition/weekly-summary`).
  - *Import and export:* `preview_meal_import` and `import_meals` read CSV exports from
    MyFitnessPal, Cronometer, Lose It!, MacroFactor, generic spreadsheets and Supabody's own
    `food_diary.csv`: per-meal validation, safe re-sends, figures marked `import_<app>`, one undo per
    import. The account export is also offered as a ZIP of CSV files with a README
    (`/api/account/export-csv`, Privacy and data page). One export runs per user at a time (429
    `export_running`); CSV parts split at 500,000 lines or 1 GiB.
  - *In-chat widgets (phase 3 started):* `packages/widgets` builds one self-contained HTML bundle
    per widget: nutrition summary, meal saved, goal progress, nutrition trends, weight trend and
    nutrition digest. Deviation from phase 3 as planned: widgets are attached to the existing tools,
    not to dedicated `show_*` tools, and a profile setting (`widgetsEnabled`, `widgetsExpanded`; on
    the Profile page and in `set_preferences`) switches them off, as in the reference. The bundles
    talk to the host through a hand-written bridge for MCP Apps (2026-01-26) and ChatGPT's globals,
    without the ext-apps SDK; about 240 kB each, nearly all of it React. Activity, plan calendar and
    readiness widgets are not built.
  - *In-chat food diary importer* (`meal-import` widget): `start_meal_import` opens it;
    `preview_meal_import` shows it with the file the assistant passed. The file is read in the
    browser (`@supabody/shared/diary`, no Zod), checked per part with `preview_meal_import`, and
    imported per part with `import_meals` only when the user presses the import button.
    `import_meals` is the only write tool a widget may call (`WIDGET_WRITE_TOOLS`). Every tool
    states `_meta.ui.visibility`, because MCP Apps hosts treat an unstated one as open to widgets.
    No widget has been verified in a real host.
  - *Web:* History page (`/nutrition/history`: month calendar of logged days, search over meals,
    saved meals and own foods, the library with portions) and Body page (`/body`: weight trend and
    single readings, tape sites over time, active energy and the activity credit). Both read-only,
    served by GET-only routes under `/api/data/nutrition/history` and `/api/data/body/history`.
  - *Meal planning:* `plan_meal` (up to 30 meals per call, all or none, each described as for
    `log_meal`), `get_meal_plan`, `confirm_planned_meal`, `update_planned_meal` and
    `delete_planned_meal`. Planned meals live in `planned_meals` (items as JSON, like saved meals),
    never in `events`, so they are in no total, trend, digest or listing until confirmed; confirming
    logs them through `createMeal`, the same insert as `log_meal`. A day's projection (logged plus
    planned, against the goals in force that day) is `projectDay` in `read/nutrition-progress.ts`.
    Unlike the reference: a plan's figures cannot be edited (plan a new one instead); "missed" (still
    planned, date passed) is worked out when read, and housekeeping removes every plan a week after
    its date; undoing a confirm removes the logged meal unless it was changed since. Shown in the
    `meal-plan` widget and read-only on the web at `/nutrition/plan` ("Food plan").
  - *Deliberately different from the reference:* no scores, verdicts, "best/worst day" labels or
    food suggestions; unlogged days are left out of averages instead of counted as zero; nothing is
    judged before a goal existed; meal type is never guessed from the time; no download link is
    handed out in chat; the web app shows this data read-only; account deletion stays in the web
    app; the reference's translations are not ported.
- **Planning:** goals, plans, templates → blocks → steps, planned workouts matched automatically to
  completed ones, compliance, projected load, push to the Intervals.icu calendar (off until the user
  switches it on through the assistant; two-week window), FIT workout download, `check_in`. Plan data
  sits under the "activity" storage consent.
- **Running plans:** `get_running_base`, `check_planned_workouts`, guardrails on `plan_workouts`,
  race-time ranges, running distance and long runs in weekly targets, paces per session type, the `running-plan` skill and its references,
  `get_planning_guide`, the MCP Skills extension and the `plan_race`/`adjust_plan` prompts. The rules
  come from [research/running-plans.md](research/running-plans.md).
- **Assistant plugins** (not in the original plan): plugins for Claude, ChatGPT/Codex and Gemini CLI,
  generated from `plugins/src` and served by every server under `/plugins/`; see
  [assistants.md](assistants.md).

### Not verified

- **No provider has been exercised live.** Garmin (both modes, including backfill and the cycle
  payload's field names) and Intervals.icu (sync and calendar push) are tested against stand-ins
  built from documentation and recorded shapes. A run-through with real keys is still to do.
- **Food databases:** mappers are tested against responses recorded on 2026-12-02; the lookup has
  not run against the live services from the server.
- **Assistants:** the Codex CLI signed in against a local server; Claude's and Gemini's real
  clients, ChatGPT on the web and the served plugin marketplace need the public HTTPS address.
- **FIT workout files** were decoded with the SDK, not loaded on a device.

### Still to do for a launch

Deployment (DNS, HTTPS, mail), privacy policy and terms pages, a real-key run-through per provider,
the hosted beta, and the assistant directory submissions. Then phase 3 (in-chat widgets).
