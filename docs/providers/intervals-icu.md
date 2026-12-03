# Intervals.icu

Intervals.icu is also the route for devices Dynadash does not connect to directly: anything Intervals.icu collects from Wahoo, Coros, Suunto, Polar and others arrives in Dynadash through it.

## Personal API key (self-hosted default)

1. In Intervals.icu, open **Settings** and scroll to **Developer Settings**. Copy the API key.
2. In Dynadash, open **Data sources**, paste the key under Intervals.icu and select **Connect Intervals.icu**.

Dynadash fetches the last four weeks first, then works back through five years, and checks for new data every 15 minutes. It reads activities (the original file where there is one) and wellness values such as weight, resting heart rate, HRV, sleep and steps. It writes to Intervals.icu only when you ask for it: see “Sending planned workouts” below.

## What Intervals.icu does not pass on

- Activities that reached Intervals.icu **from Strava** are listed without their data, because Strava does not allow it. They are skipped.
- Intervals.icu has announced that data that reached it **from Garmin** may be withheld from other apps. Connect Garmin directly for that data.

## OAuth app (hosted instances)

1. Ask Intervals.icu to approve an OAuth app with the scopes `ACTIVITY:READ`, `WELLNESS:READ` and `CALENDAR:WRITE`. Without `CALENDAR:WRITE` everything works except sending planned workouts; people who connected before it was added reconnect once to grant it.
2. Set the redirect address to `<PUBLIC_URL>/api/connections/intervals_icu/callback`.
3. Optionally set a webhook to `<PUBLIC_URL>/api/webhooks/intervals_icu` with a secret of your choice, so new activities arrive at once rather than at the next check.
4. Set `INTERVALS_CLIENT_ID`, `INTERVALS_CLIENT_SECRET` and, if used, `INTERVALS_WEBHOOK_SECRET`, then restart.

This mode has been tested against recorded payload shapes, not against the live service.

## Sending planned workouts

Dynadash can put the workouts your assistant plans on your Intervals.icu calendar. Intervals.icu passes them on to the devices you have linked there (Garmin, Wahoo and others), so this is also the way to get a planned workout onto a watch.

- It is **off until you switch it on**. Ask your assistant: “send my planned workouts to Intervals.icu”. Ask it to stop and the upcoming entries are removed again.
- Only workouts in the **next two weeks** are sent. The window moves forward every hour, and a change to a planned workout is sent at once.
- Each workout is one calendar entry. Moving, changing, skipping or deleting it in Dynadash updates or removes that same entry; nothing is duplicated. Entries you made yourself in Intervals.icu are never touched.
- Steps are written in Intervals.icu's workout text. What it cannot express is rewritten and reported back to the assistant as a warning: heart rate in beats per minute becomes a percentage of threshold heart rate (or plain text when no threshold is set), an effort (RPE) target becomes text, a step that ends on the lap button becomes a timed step with the cue “Press lap”, and strength exercises become text.
- With a personal API key nothing more is needed. With an OAuth app the `CALENDAR:WRITE` scope is needed.

Sending has been tested against a stand-in for Intervals.icu built from its API documentation, not against the live service.
