# Working on Supabody

Supabody is an AI-native health data foundation: it collects activity, health, nutrition and
training-plan data and exposes it to the user's own AI assistant through an MCP server. All code in
this repository is written by coding agents; this file is the contract they work under.

The project plan (decisions, data model, phases, reference repositories) is in `docs/plan.md`.
Read the relevant section before starting a phase.

## Commands

```
pnpm dev:setup    # set up (.env, packages, database, migrations), then run the app
pnpm db:up        # start the development Postgres (port 5437)
pnpm dev          # server on :3000, web app on :5173 (proxying the server's paths); open :5173
pnpm dev:tunnel   # the app on a temporary public HTTPS address, for claude.ai and other remote assistants
pnpm lint && pnpm typecheck && pnpm test
pnpm build && pnpm e2e   # browser tests against the built app
```

All five checks (lint, typecheck, test, build, e2e) must pass before work is called done.

## Layout

- `apps/server` — the monolith:
  - `api/` JSON API for web and mobile; `auth/` sign-in and the OAuth server for assistants;
    `db/` schema and migrations; `jobs/` background work.
  - `ingest/` canonical records, file parsers and `writer.ts` with its helpers (`curves.ts`, `strength.ts`,
    `nutrition.ts`): the only code that writes health data.
  - `providers/` one folder per provider (adapter + pure mappers) and `service.ts`, which runs them.
  - `mcp/` the assistant-facing server: one file per area in `tools/` (`read`, `write`, `training`, `strength`,
    `nutrition`, `nutrition-more`, `nutrition-insights`, `import-export`, `meal-import-start`, `body`, `planning`, `checkin`,
    `cycles`), shared checks in `context.ts`.
  - `planning/` goals, plans, matching planned to completed workouts, push to providers, projection.
  - `nutrition/` food database lookup (Open Food Facts, USDA) with its cache.
  - `read/` queries shared by the API and the MCP tools; `metrics/` training-load maths.
- `apps/web` — React + Vite single-page app, served by the server in production.
- `packages/shared` — Zod schemas and types used by server, web, widgets and mobile.
- `packages/widgets` — in-chat widgets (MCP Apps): one self-contained HTML bundle per widget, served
  by `apps/server/src/mcp/widgets.ts`.
- `plugins` — assistant plugins: `src/` is the source, the other folders are generated (rule 16).
- `e2e` — Playwright tests.
- `docker` — the image, compose files and `setup.sh`. `docker compose up` (which `setup.sh` wraps) must
  stay the whole self-hosting story.
- Deployments with zero downtime run the old and new release side by side while migrations apply
  (the hosted service does): every migration must stay compatible with the release before it. The
  hosted service's deploy configuration is not in this repository.

## Rules

1. **The stack is fixed.** Node, Hono, Drizzle, Postgres, pg-boss, better-auth, React, Vite, Zod.
   Do not add a second framework, an ORM, Redis, or another database. New runtime dependencies need
   a reason stated in the change description.
2. **One container plus Postgres.** Nothing may require another service to run.
3. **Who may change what.** The web and mobile apps (`api/`) edit only profile data and manage
   connections and consents. Health, activity, nutrition and plan data is written only by provider
   ingestion and by MCP tools. Do not add API endpoints that create or edit such data.
   **One exception, strength training** (`/api/strength/*`, the gym screens): the web app may run
   and finish strength workouts, edit, add, skip and move planned *strength* days, and save
   workouts for later, as the Tally app does. These routes call the same functions as the MCP
   tools, audit with the actor `web` (undoable with `undo_change`), and a planned day the user
   changed becomes `userModified`, which the assistant leaves alone unless told otherwise.
   Endurance plans, nutrition, body and health data stay assistant-only.
4. **Validate at every boundary.** Request bodies, environment variables, provider payloads and MCP
   tool inputs are parsed with Zod schemas; schemas shared with a client live in `packages/shared`.
5. **Every user-owned table** references `users.id` with `ON DELETE CASCADE` and is added to
   the export in `apps/server/src/api/export.ts` (credentials excepted).
6. **Auth stays behind `apps/server/src/auth/`.** No other module imports better-auth.
7. **Time.** Store instants as `timestamptz` in UTC, plus the UTC offset and IANA zone where the
   source gives them. Day-valued data is keyed by local calendar date. Never bucket days at UTC
   midnight and never create a `Date` without an explicit zone.
8. **Missing is not zero.** `null` means not reported; zero means zero.
9. **Tests.** Every API route, provider mapper and MCP tool has tests. Server tests run against a
   real Postgres (see `apps/server/test/harness.ts`), not mocks. Provider mappers are tested against
   recorded fixture payloads.
10. **Schema changes** go through `pnpm db:generate`; commit the generated migration. Never edit an
    applied migration.
11. **Secrets.** No credentials in the repository. Provider tokens are encrypted before storage.
12. **Licensing.** The project is AGPL-3.0. Code may be ported from MIT, Apache-2.0, GPL-3.0 and
    AGPL-3.0 sources with attribution in the file header; never from unlicensed or GPL-2.0-only code.
13. **No medical claims** in UI text, tool descriptions or docs. Supabody provides training and
    wellness information, not medical advice.
14. **Providers.** An adapter maps provider payloads to canonical records and hands them to the
    sync session; it never touches the database. Every adapter works in both credential modes it
    supports (`partner`: the instance's approved app; `personal`: the user's own key) and is tested
    with a stand-in for the provider's server (`apps/server/test/providers.test.ts`). Keep the
    provider's raw response (`session.storeRaw`) before mapping it. Send a user's token only to the
    provider's own hosts.
15. **MCP tools** are defined with `defineTool` (`mcp/context.ts`), which enforces the user's
    assistant-access consent and the token's scopes. Read and write tools stay separate; every write
    is recorded with `audit` and must be reversible by `undo_change`. Tool results are compact;
    error messages tell the assistant what to do next.
16. **Assistant plugins** are generated. Edit `plugins/src` (skills, shared guide `guide.md`, listing)
    or the generator `apps/server/src/plugins/bundles.ts`, then run `pnpm plugins:build`; never edit
    `plugins/claude`, `plugins/chatgpt` or `plugins/gemini` by hand. Skills describe how to use the
    MCP tools; when a tool changes, check the skills still match. The server serves the same skill
    files over the MCP Skills extension and through `get_planning_guide` (`mcp/guide.ts`), so a skill
    is also what assistants without the plugin read. Skill frontmatter must parse as strict YAML
    (quote a description that contains ": "). Running-plan advice follows
    `docs/research/running-plans.md`: change the review first, then the skill and the guardrails in
    `planning/guardrails.ts`. The assistant designs plans: server checks report numbers and flag only
    what strong research supports, and never decide for it. The MCP tools and server checks never
    call a language model. The paid hosted assistant (docs/plan.md, "Paid plans") is a separate
    module behind a config flag, off by default and on self-hosted servers; nothing else may depend
    on it.
17. **Auth tables.** Code that reads or deletes better-auth's OAuth tables (grants, tokens) lives in
    `auth/assistants.ts`. `protectMcp` must keep checking that the user's grant still exists.
18. **Undo.** A new undoable entity type needs a case in `revert()` (`mcp/tools/write.ts`) or in the
    area's own `revert*` function that it delegates to, and a test that undo restores the exact
    previous state.
19. **Nutrition.** Nutrient figures live on `meal_items` only; totals are computed and must report
    nutrients that some items lack (`incomplete`) rather than treat them as zero. Open Food Facts
    data stays in the `off_*` tables or is marked `food_source = open_food_facts` (ODbL). Food
    lookups send only the search text or barcode, through the injectable fetch. A logged meal must
    pass `checkMealItems` (`nutrition/meal-rules.ts`): energy, protein, carbohydrate and fat on every
    item, the all-or-none nutrients on every item or none, and a `nutrient_sources` entry per figure.
    Imported meals (`nutrition/meal-import.ts`) deliberately skip that check: a file cannot be asked
    to complete itself, so never fill in missing figures on import. Alcohol figures and goals appear
    in an output only while `profile.alcoholTracking` is on. Analytics follow the counting rules at
    the top of `read/nutrition-trends.ts` (a day counts for a nutrient only with meals and a whole
    total; today is not averaged; goals as in force on the day) and describe the log without advice,
    scores or verdicts. Diary CSV reading lives in `packages/shared` (pure, no Node or DOM types) so
    a widget can run it in the browser.
20. **Planning.** Plan data changes only through MCP tools, except strength days (rule 3);
    `/api/plan/*` is read-only. After
    anything that adds, removes or relabels a workout, call `rematchPlanned`. Pushing planned
    workouts to a provider is per user and off by default.
21. **Provider runs and sensitive pushes.** Every sync, handled push and history request records a
    row in `sync_runs` through `service.ts`; its message must never contain keys, tokens or user
    data. Every raw kind an adapter stores is listed in its `rawKinds` with the consent categories it
    can hold: a push of an unlisted kind, or of a kind none of whose categories the user allows, is
    dropped unstored, and polls ask only for kinds the user allows. Withdrawing a consent category
    deletes what is held in it (`ingest/erase.ts`): a new table of health data needs a line there.
22. **Body measurements and energy.** Weight and tape measurements are samples, entered through
    `log_measurement` and corrected through `update_measurement`; they are recorded as given, with
    no targets for tape sites. Energy burned in exercise never changes the energy target: what
    counts against a day goes through `countedActiveEnergy` (`read/body.ts`) and the user's
    activity-credit setting.
23. **Token-authenticated routes.** `/api/apple-health/*` is called by an iPhone Shortcut with a
    per-connection sync token, not a session: keep these routes rate-limited, store only the token's
    hash and look the token up by it, and never accept a token in the URL. Key per-address limits
    with `addressKey` (`api/rate-limit.ts`). Any new route outside
    session or OAuth protection needs the same and a test for a wrong and a revoked token.
24. **Export.** The CSV export (`api/export-csv.ts`) is derived from the JSON export. Add a new
    user-owned table to `exportStream` or one of its section functions and it appears in both; add
    a line to `TABLES` in `api/export-csv-files.ts` to describe the file in the README. Export downloads go
    through `exportResponse` (`api/export-guard.ts`): one running export per user. No tool
    hands out a download link: `export_data` only says where the signed-in user downloads.
25. **Times.** A time from an assistant goes through `parseUserTime` (`ingest/time.ts`) with the
    user's zone, also for "now": the local date of an entry is never the UTC date. MCP resources
    check `assistant_access` themselves, as `defineTool` does for tools.
26. **Widgets.** A widget draws a tool's result and nothing else: no fetch, no storage, no second
    data path. Widget-only data goes in the result's `_meta` under `WIDGET_META_KEY` and must be
    optional. A widget may call a read tool that names it with `callableBy: "model_and_widget"`. It may
    call a write tool only if the tool is listed in `WIDGET_WRITE_TOOLS` (`mcp/widgets.ts`) and sets
    `calledFromWidget`; today that is `import_meals` alone, and a test fails if the list grows. Such
    a write starts only from a button the user presses, never on load or from a tool result. Code
    a widget imports from `packages/shared` comes through `@supabody/shared/widgets` or
    `@supabody/shared/diary`, which stay free of Zod and Node types. Missing is shown as "not recorded". No
    advice, scores or colours that judge. Strings live in the widget's `strings.ts`. A new widget
    needs a key in `packages/shared/src/widgets.ts`, a fixture from a real tool call
    (`WRITE_WIDGET_FIXTURES=1` on `apps/server/test/widgets.test.ts`), a render test and a case in
    `e2e/tests/widgets.spec.ts`.
27. **Read routes for the web app.** Query parameters of GET routes are validated with `parseQuery`
    (`apps/server/src/api/query.ts`, 400 `invalid_query`); every range and page size has an upper
    bound. A new view of health, nutrition or body data gets a GET route and the "ask your
    assistant" hint, never a form (strength training excepted, rule 3). Existing e2e specs use unscoped locators (link "Nutrition",
    region "Meal", img `/^Energy/`): name new links, regions and charts so they do not match them.
28. **Input from files and assistants is hostile until bounded.** Anything that parses text from a
    tool argument or upload needs limits before per-cell or per-line work (see `CSV_MAX_*` in
    `packages/shared/src/diary-csv.ts`) and regular expressions without overlapping quantifiers.
    `/mcp` refuses bodies over `MCP_MAX_BODY_BYTES`.
29. **Public repository.** This repository is public. Never commit credentials, server
    addresses, personal data or anything about how supabody.app itself is deployed; that lives in a
    separate private repository. Every page links to the running version's source (`SOURCE_URL`,
    `GIT_COMMIT`; AGPL-3.0 section 13): keep that link when changing the layout.
30. **Web app UI uses shadcn/ui.** New and reworked screens in `apps/web` are built from the
    components in `src/components/ui` (add more with `pnpm dlx shadcn@4.23.0 add <name>` in
    `apps/web`; check the result imports `cn` from `@/lib/utils`, not an npm package) and Tailwind
    classes. Colours come only from the tokens in `src/index.css`, which map shadcn's names onto
    the palette in `styles.css`, so light and dark keep working. The older pages still use the
    hand-written classes in `styles.css`; move a page over when you change it, whole, not one
    element at a time. Keep native `<select>` where e2e tests use `selectOption`. Widgets
    (`packages/widgets`) do not use shadcn or Tailwind: they must stay small. The logo, colours,
    fonts and their rules are in `docs/design.md`; use the logo files in `apps/web/src/assets/brand/`
    as they are.
31. **Garmin attribution.** Garmin's API brand guidelines (and the Garmin licence, section 6.4) ask
    for "Garmin [device model]" wherever Garmin device data is shown, exported or passed on, and a
    note where figures are derived from it. Name sources with `sourceLabel` (`@supabody/shared`).
    A web view of health or training data puts `<GarminAttribution>` directly under its heading
    (`sources` for data shown as recorded, `derived` for figures computed from everything); exports
    carry `dataSource` beside every `dataSourceId`; MCP read answers carry `garminAttribution`, and
    widget tools set `garminData` when the figures shown include Garmin data. Garmin asks for 30
    days' notice of new ways of showing its data (licence section 6.6): tell the maintainer.
