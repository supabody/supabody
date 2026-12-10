# Garmin

Supabody can read from Garmin in two ways. Which one is offered depends on how the server is set up:

- **Self-hosted servers** (no Garmin app configured): each user pastes a Personal API key.
- **The hosted Supabody service**, and any server with its own Garmin Connect Developer Program app: users sign in with Garmin, and the personal key option is not shown, because Garmin's Personal API is meant for a person's own use, not for a service run for others. `GARMIN_PERSONAL_KEYS=true` offers both; `false` hides personal keys even without an app.

Connections made before the setting changed keep syncing in the mode they were made in. A personal key that expires can only be replaced while personal keys are offered; otherwise the user reconnects with Garmin sign-in.

## Personal API key (self-hosted default)

Each user pastes their own key. No setup is needed on the server.

1. In Garmin Connect, open <https://connect.garmin.com/app/settings/personalApiToken> and create a key. Choose how long it stays valid (up to one year). Garmin shows the key once.
2. In Supabody, open **Data sources**, paste the key under Garmin and select **Connect Garmin**.

What happens next:

- Supabody fetches the last four weeks first, then works back through one year, four weeks at a time.
- It checks for new data every 15 minutes.
- It reads activities (the original FIT file), daily totals, sleep, HRV, weight and VO2 max. It never writes to Garmin.
- Cycle tracking is read only if the user switches on **Cycle tracking** under **Privacy and data**; see below.
- When the key expires, the connection shows that it needs attention. Create a new key and paste it; nothing is lost and only the gap is fetched.

Limits of the Personal API: read-only (no sending workouts to the watch), and Garmin does not publish its request limits.

## Garmin Connect Developer Program app (hosted instances)

For an instance that serves other people, with data pushed by Garmin as soon as a device syncs.

1. Apply to the Garmin Connect Developer Program and create an app with the Health and Activity APIs.
2. Set the redirect address to `<PUBLIC_URL>/api/connections/garmin/callback`.
3. Choose a long random value for `GARMIN_WEBHOOK_SECRET` and register this address for **push** delivery of every summary type (not ping): `<PUBLIC_URL>/api/webhooks/garmin/<GARMIN_WEBHOOK_SECRET>`. Garmin does not sign its pushes, so this secret address is what keeps others from posting data.
4. Set `GARMIN_CLIENT_ID`, `GARMIN_CLIENT_SECRET` and `GARMIN_WEBHOOK_SECRET` and restart.

Users then see a **Connect Garmin** button that sends them to Garmin's sign-in. The personal key option is hidden from then on; set `GARMIN_PERSONAL_KEYS=true` to offer it as well.

Not built yet: sending planned workouts to devices through Garmin's Training API. Until then there are two ways to get a planned workout onto a Garmin device: connect Intervals.icu, link Garmin there and let Supabody send planned workouts to Intervals.icu; or download the workout as a FIT file from its page in Supabody and copy it to the device.

### History

Garmin pushes only new data. Older data has to be asked for, and Supabody does that in the background after a user connects:

- It asks for the last `GARMIN_BACKFILL_DAYS` days (default 90; 0 switches this off), newest first, in ranges of 30 days, one request per data type. The data then arrives through the same push address.
- The user must allow **historical data** on Garmin's screen. Without it nothing is asked for, and the connection's recent updates say so. If the user allows it later, Supabody starts when Garmin announces the change.
- When a user connects again after a break, only the gap since data last arrived is asked for.
- Requests are spaced so that at most `GARMIN_BACKFILL_REQUESTS_PER_MINUTE` (default 60) go out per minute over all users, with a minute between two ranges of one user. If Garmin limits requests, Supabody waits as long as Garmin says.
- A data type Garmin refuses for a range is not asked for in older ranges. Garmin may limit how far back each type goes.
- Garmin is reported to offer history requests only above the Starter tier. On Starter, expect them to be refused; file upload is the way to bring in history there.
- Activities asked for this way arrive as summaries. Whether Garmin also sends their FIT files is not known yet.

### When a user changes or withdraws access at Garmin

Garmin announces both. These notices can arrive late, after the user has connected again, so Supabody never acts on the notice alone: it asks Garmin what the user shares now. If Garmin says the access is gone, the connection is marked **Access withdrawn** and nothing more is requested. If permissions changed, the new list is recorded and shown in the connection's recent updates.

Pushes for a connection marked **Access withdrawn** are dropped unstored. When the user disconnects Garmin in Supabody, or deletes their account, Supabody deregisters the user at Garmin first.

Register the **deregistration** and **user permissions change** notices to the same push address. Summary types Supabody does not map (epochs, stress details and others) and types whose consent category the user has switched off are dropped unstored, so registering them does no harm.

Not built yet: sending planned workouts to devices.

## Attribution

Garmin requires "Garmin [device model]" (or "Garmin" when the model is not known) wherever its data appears: under the heading of every page and chart that shows it, beside every record in the CSV and JSON exports (`data_source`), in every answer to an assistant (`garminAttribution`, with the request to credit Garmin when the assistant shows the data) and in the in-chat widgets. Pages with figures computed from all data, such as Today and Progress, say "Insights derived in part from Garmin device-sourced data." Garmin names the device on activities; daily summaries, sleep and weight usually come without one and are shown as "Garmin".

## Cycle tracking

Garmin's menstrual cycle tracking is read in both modes (the Personal API's cycle summary; the partner app's `mct` push, which needs the Women's Health API enabled for the app), but only for users who switch on **Cycle tracking** under **Privacy and data**. Without that, the Personal API is not asked for it and pushed cycle data is dropped on arrival, unstored.

Supabody stores little: the date each cycle started, the period length and the cycle length. It does not store forecasts of future cycles, fertile-window or ovulation estimates, logged symptoms, moods or notes, or anything about a pregnancy.

## Recent updates

Each connection on the **Data sources** page lists its last five updates: when, what started it (a regular check, the user, data sent by the service, a request for past data), how many records were stored, and the reason if it failed. The server keeps the last 50 per connection; the full list is in the data export.

Everything in this mode, the history requests, the notices and cycle tracking included, has been tested against recorded or documented payload shapes and a stand-in for Garmin's servers, not against Garmin's live service. The field names of the `mct` push in particular come from memory of Garmin's Women's Health API documentation, not from a recorded payload. Run through a real connection before relying on it.
