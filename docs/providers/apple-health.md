# Apple Health (iPhone Shortcut)

Apple Health keeps its data on the phone and has no web service, so a server cannot fetch from it. The full Apple Health and Health Connect integration comes with the Dynadash mobile app. Until then, a **Shortcut** you build once on your iPhone does the job, without any app:

- **Apple Health → Dynadash.** The shortcut reads a few daily values from Health and sends them to your Dynadash server.
- **Dynadash → Apple Health** (optional, off until you switch it on). A second shortcut fetches the nutrition totals of finished days and writes them into Health.

There is no ready-made shortcut file to download. A shortcut that reads Health has to be built on the phone it runs on, and a shared one would have to carry your server address anyway. The steps below build it by hand.

> **What has and has not been tested.** The server side is tested (`apps/server/test/apple-health.test.ts`). The Shortcut steps are **not verified on a device**: Dynadash's developers could not run an iPhone. The steps for Active Energy and for writing nutrition totals follow the published build notes of the open-source project whose shortcuts Dynadash's route is modelled on (written for iOS 27); the steps marked *untested extension* go beyond those notes. Action names differ a little between iOS versions. Expect to adjust details, and use "Checks on your phone" at the end.

## 1. Create a sync token

1. In Dynadash, open **Data sources**. Under **Apple Health**, select **Create sync token**.
2. Copy the token (it starts with `ddah_`). It is shown once. Dynadash stores only a hash of it, so nobody can show it to you again; if you lose it, select **Replace token**.
3. Note the address under **How to set up the shortcut**. It is `<your server>/api/apple-health/sync`.

About the token:

- It only lets a device send daily Health values to your account and, if you switch that on, fetch your daily nutrition totals. It opens nothing else: not your account, not your other data, not the assistant connection.
- It stays valid for 90 days after each use and for one year at most. After that, replace it.
- **Replace token** makes the old one stop working at once. **Revoke token** disconnects Apple Health; data already received stays until you delete it.
- The token sits in the shortcut as text. Do not share that shortcut (a shared copy contains the token), and keep it on devices only you use. The Shortcuts app may sync it to your other Apple devices through iCloud. If the token may have leaked, replace it.

## 2. Build the shortcut "Dynadash Sync"

It sends today and the two days before on every run. Sending the same days again changes nothing: each day's value replaces the earlier one.

Before you start: in **Settings → Apps → Shortcuts**, set new shortcuts to open in the **Editor** if your iOS offers the choice. Build on the iPhone, not a Mac: Health actions cannot be added on a Mac.

### 2.1 Top of the shortcut

1. **Text**: the sync address, e.g. `https://dynadash.example/api/apple-health/sync`. Then **Set Variable** `SyncURL`.
2. **Text**: your sync token. Then **Set Variable** `Token`.
3. In the **Receive … from …** row at the very top, choose **Text** only, from **Nowhere**, and **If there's no input: Continue**.
4. **Text** containing only **Shortcut Input** (no space or line break after it). Then **Set Variable** `Input`. Automations pass the text `auto` here, so they can stay quiet.
5. **Date** (Current Date) → **Format Date**, custom format `VV` → **Set Variable** `PhoneTZ`. This is the phone's time zone name, such as `Europe/Helsinki`.

### 2.2 Read three days

6. **Repeat** 3 times. Inside it:
   1. **Calculate**: **Repeat Index** − `1` → **Set Variable** `DaysBack` (0, 1, 2).
   2. **Date** → **Adjust Date**: subtract `DaysBack` days → **Adjust Date**: **Get Start of Day** → **Set Variable** `DayStart`.
   3. **Adjust Date**: add `1` day to `DayStart` (pick `DayStart` explicitly) → **Set Variable** `DayEnd`.
   4. **Format Date** `DayStart`, custom format `yyyy-MM-dd` → **Set Variable** `DayText`.
   5. **Active energy.** **Number** `0` → **Set Variable** `Kcal`. Then **Find Health Samples**: type **Active Energy** (iOS 27 calls it **Active Calories**), filter **Start Date is between** `DayStart` and `DayEnd`, unit **kcal**, **Group By Day**. **Set Variable** `Samples`. **If** `Samples` has any value: **Get Details of Health Sample** → **Value**, **Calculate Statistics** → **Sum**, **Round Number** to a whole number, **Set Variable** `Kcal`. **End If**.
   6. *Untested extension — other totals.* Repeat step 5 with its own variable for **Steps** (`Steps`) and, if you want it, **Resting Energy** (`RestingKcal`, unit kcal).
   7. *Untested extension — readings.* For **Weight** (unit **kg**), **Body Fat Percentage** and **Resting Heart Rate**: **Text** left empty → **Set Variable** `Weight`. **Find Health Samples** of that type between `DayStart` and `DayEnd`, **Sort by Start Date, Latest First**, **Limit** 1, no grouping. **If** it has any value: **Get Details of Health Sample** → **Value** → **Set Variable** `Weight`. **End If**. Check what Body Fat Percentage returns: Dynadash expects per cent (`18.5`). If your phone gives a fraction (`0.185`), multiply by 100 with **Calculate** first.
   8. **Text**, typed exactly, with the variables inserted (leave out the fields you do not read):

      ```
      {"date":"DayText","active_kcal":Kcal,"steps":Steps,"weight_kg":"Weight"}
      ```

      Whole numbers go in without quotes. Readings that can have decimals go **inside quotes**: an iPhone set to most European regions writes `70,4`, which is only valid inside quotes. Dynadash reads `70,4` and `70.4` alike, and treats empty quotes as "no value".
   9. **Add to Variable** `DayItems` (not Set Variable, which would keep only the last day).
7. After the Repeat: **Combine Text** `DayItems` with the custom separator `,` → **Set Variable** `DaysJSON`.

### 2.3 Send

8. **Text**: `{"tz":"PhoneTZ","days":[DaysJSON]}` with the two variables inserted.
9. **Get Contents of URL** `SyncURL`: **Method** POST; **Headers** `Authorization` = `Bearer ` (with the space) followed by `Token`, and `Content-Type` = `application/json`; **Request Body** **File**, the Text from step 8. **Set Variable** `Reply`. Then **Text** containing **Contents of URL** → **Set Variable** `ReplyText`.
10. **If** `Input` **is not** `auto`: **Get Dictionary Value** `message` in `Reply` (pick `Reply` explicitly) → **Show Notification** with it. **End If**. Dynadash always answers with a `message` meant to be shown as it is, for example "Dynadash stored 5 values for 3 days."
11. **If** `ReplyText` **contains** `invalid_token`: **Show Notification** "The Dynadash sync token no longer works. Create a new one under Settings → Data sources." **End If**.

The first run asks for permission to read each Health type, and then whether the shortcut may send health data to your server. Choose **Always Allow**, or automatic runs stop at that question.

### 2.4 Run it automatically

1. Create a second shortcut, **Dynadash Sync Auto**, with two actions: **Text** `auto`, then **Run Shortcut** `Dynadash Sync` with that Text as input and **Show While Running** off.
2. Add automations that run **Dynadash Sync Auto** (in iOS 27 at the top of the shortcut, earlier in the **Automation** tab): for example **App → your assistant app → Is Opened**, **App → Health → Is Opened**, **Charger → Is Connected**, and a few **Time of Day** triggers. Choose **Run Immediately**.

Extra runs do no harm, and a missed run is caught up by the next one.

## What Dynadash does with it

Request: `POST /api/apple-health/sync`, header `Authorization: Bearer <token>`, at most 8 days and 16 kB.

| Field | Meaning | Stored as |
| --- | --- | --- |
| `date` | Local calendar day, `YYYY-MM-DD` (required) | |
| `active_kcal` | Active energy, day total | `active_energy` |
| `resting_kcal` | Resting energy, day total | `basal_energy` |
| `steps` | Steps, day total | `steps` |
| `weight_kg` | Body weight, latest reading of the day | `weight` |
| `body_fat_pct` | Body fat in per cent | `body_fat_percentage` |
| `resting_hr` | Resting heart rate, beats per minute | `resting_heart_rate` |

- A value of **0 is ignored**. It writes nothing and removes nothing: a shortcut reads 0 both for a day without data and for a read Health refused. A missing field is simply not reported.
- **Today and the six days before** are accepted. "Today" is taken in your profile's time zone and in the phone's (`tz`); a date is accepted when either would accept it. Other dates are skipped, and the rest of the request is still stored.
- Values far outside what is possible (for example 25,000 active kcal) are skipped.
- Each kind of data is stored only if you allow it under **Privacy and data**: weight and body fat need *Body*, the others *Health metrics*. What is not allowed is not kept in any form.
- When another source reports the same day, the usual ranking decides: Garmin first, then Apple Health, then Intervals.icu, then values entered by hand or through the assistant. Your assistant can change the order.
- A request with a wrong shape is refused as a whole, with a message naming the first problem. Unknown fields are refused.
- Limits: 40 requests a minute per token, 120 a minute per address, and an address that sends ten tokens that do not work has to wait.

Every answer is JSON with `ok`. Failures look like `{"ok":false,"error":"invalid_token","message":"…"}`; `error` is one of `invalid_token`, `rate_limited`, `bad_request`, `too_large`, `not_enabled`, `busy`, `not_found`, `server_error`.

Each run shows up under **Data sources → Apple Health → Recent updates**.

## 3. Optional: write nutrition totals into Apple Health

What your assistant logs as meals can be copied into Health: Dietary Energy, Protein, Carbohydrates, Total Fat, Fiber, Caffeine, and Water if you ask for it. Sugar, alcohol and other nutrients are not sent.

Switch it on first: **Data sources → Apple Health → Let my shortcut fetch my daily nutrition totals**, choose whether past days are included, and **Save**.

How it behaves:

- Only **finished days** are written. A day is finished at 05:00 the next morning in your profile's time zone. Today is never in Health.
- Each day is written once, as one sample per nutrient at 12:00. If you add food to that day later, the next run writes the difference at 12:01, then 12:02, up to nine times. Changes under 20 kcal, 2 g, 10 mg or 100 mL are ignored.
- Apple Health cannot be corrected from outside. If a day gets **lower** after it was written, the shortcut shows a notice that says how to delete the entries in Health and which total to enter by hand. Never use "Delete All Data from Shortcuts" in Health for this: it removes what every shortcut ever wrote.
- A rise of more than half and more than 800 kcal after a day was written is treated as a possible logging mistake and announced instead of written.
- Each run looks at the last 7 finished days. Dynadash keeps a record of what was written for 8 days; it is part of your data export and is deleted when you revoke the token or delete the account.
- A nutrient where some foods of the day have no figure is sent as the sum of the known figures.

### Build the shortcut "Dynadash Nutrition"

Add every **Log Health Sample** on the iPhone, and do not edit the finished shortcut on a Mac.

1. **Text** with `<your server>/api/apple-health/nutrition` → **Set Variable** `BaseURL`. **Text** with the token → **Set Variable** `Token`. **Text** with **Shortcut Input** → **Set Variable** `Input` (set the top row to receive **Text** from **Nowhere**, as in 2.1).
2. **Text**: `BaseURL` followed by `?mode=` and `Input`. **Get Contents of URL** of it: **Method** GET, header `Authorization` = `Bearer ` + `Token`. **Set Variable** `Reply`; **Text** [Contents of URL] → **Set Variable** `ReplyText`.
3. **If** `ReplyText` **does not contain** `"ok":true`: **If** `Input` **is not** `auto` → **Get Dictionary Value** `message` in `Reply` → **Show Notification**. **End If**. **Stop This Shortcut**. **End If**.
4. **Get Dictionary Value** `lease_until` in `Reply` → **Set Variable** `LeaseUntil`.
5. **Get Dictionary Value** `entries` in `Reply` → **Repeat with Each**:
   1. **Get Dictionary Value** `sample_local` in **Repeat Item** → **Get Dates from Input** → **Set Variable** `SampleDate`.
   2. Date check, so nothing is ever logged on the wrong day: **Format Date** `SampleDate` with custom format `yyyy-MM-dd` → **Set Variable** `SampleDay`. **Get Dictionary Value** `date` in **Repeat Item** → **Text** → **Set Variable** `EntryDay`. **If** `SampleDay` **is not** `EntryDay`: **Show Notification** "Could not read the date. Nothing was written." → **Stop This Shortcut**. **End If**.
   3. **Get Dictionary Value** `values` in **Repeat Item** → **Set Variable** `Values`.
   4. One block per row of the table: **Get Dictionary Value** *key* in `Values` → **If** it has any value → **Log Health Sample** with the type, that value, the unit, and Date = `SampleDate` → **End If**. In each Log Health Sample, tap the `SampleDate` variable in the Date field and give it the custom format `yyyy-MM-dd HH:mm:ss`; without it, some phone languages put the sample on the day the shortcut ran.

      | key | Health type | Unit |
      | --- | --- | --- |
      | `energy_kcal` | Dietary Energy | kcal |
      | `protein_g` | Protein | g |
      | `carbohydrates_g` | Carbohydrates | g |
      | `fat_g` | Total Fat | g |
      | `fiber_g` | Fiber | g |
      | `caffeine_mg` | Caffeine | mg |
      | `water_ml` | Water | mL |

   5. Confirm the entry right away: **Text** `{"entries":[` + **Repeat Item** + `],"done":false}` → **Get Contents of URL** `BaseURL` + `/ack`: POST, the same `Authorization` header, `Content-Type` = `application/json`, **Request Body** **File** = that Text.
6. After the Repeat: **Text** `{"entries":[],"done":true,"lease_until":"` + `LeaseUntil` + `"}` → the same POST to `/ack`. This ends the run.
7. **Get Dictionary Value** `notices` in `Reply` → **If** it has any value → **Combine Text** with new lines → **Show Notification**. **End If**.
8. **If** `Input` **is not** `auto` → **Show Notification** "Apple Health is up to date." **End If**.

For automatic runs, make **Dynadash Nutrition Auto** like in 2.4 (Text `auto` → Run Shortcut `Dynadash Nutrition`) and trigger it when **Health** is opened or an alarm is stopped. The first run by hand asks which Health types Shortcuts may write: allow all seven.

### How the two calls work

`GET /api/apple-health/nutrition` answers:

```json
{"ok":true,"time_zone":"Europe/Helsinki","lease_until":"2026-12-02T08:02:00.000Z",
 "entries":[{"entry_id":"2026-12-01:i","date":"2026-12-01","kind":"initial","sample_local":"2026-12-01 12:00:00",
             "values":{"energy_kcal":2140,"protein_g":132.4,"caffeine_mg":190}}],
 "notices":[],"status":{"sent_through":"2026-11-30","next_day_ready_at":"2026-12-03T03:00:00.000Z"}}
```

- A key missing from `values` means nothing was recorded for it; Dynadash never sends 0 for something no meal carried. `incomplete`, when present, lists nutrients whose total is a lower bound.
- The call takes a two-minute lease, so two runs never write the same day twice; a second run meanwhile gets `busy`. The final `done` confirmation with that `lease_until` hands it back.
- `POST /api/apple-health/nutrition/ack` takes the entry exactly as it was received. Confirming is safe to repeat. Dynadash records what the phone says it logged.
- An entry fetched three times without being confirmed is no longer offered to automatic runs (`?mode=auto`); a notice asks you to check that Shortcuts may write to Health (Health → Sharing → Apps → Shortcuts). A run by hand offers it again.
- If the switch is off, or storing nutrition data is not allowed under Settings → Privacy and data, both calls answer `not_enabled`.

## Checks on your phone

Because none of this was run on a device, check these once:

1. The number the shortcut sends for Active Energy matches **Health → Browse → Activity → Active Energy** for today. If it is higher, grouping by day did not merge overlapping iPhone and Watch samples.
2. Run it on a day with more than 1,000 kcal or steps. If Dynadash answers that a value "must be a plain number", the phone inserted a thousands separator: round the number and check the Text action.
3. After a run by hand, **Data sources → Apple Health → Recent updates** shows the run, and the values appear under Health in Dynadash.
4. Run it twice. Values in Dynadash do not double.
5. An automation run with the phone locked still sends (Health data is locked while the phone is; a run may then read 0, which Dynadash ignores).
6. For the nutrition shortcut: samples land on the entry's own date, also with the phone set to another language, and the confirmation (`/ack`) answers `"applied":1`. If it answers `bad_request`, show the Text of step 5.5 in an alert to see what was sent.

## For people running a server

Nothing to configure. The Shortcut calls `PUBLIC_URL`, so the server must be reachable from the phone over HTTPS. The limits are counted in memory per process.

**Behind a reverse proxy, `TRUST_PROXY=true` must be set** (`compose.proxy.yml` sets it; with your own nginx, Traefik or Caddy, put it in `.env`). Dynadash counts requests and wrong tokens per caller address: an IPv4 address, or an IPv6 /64 network. With `TRUST_PROXY=false` it uses the address of the connection, and behind a proxy that is the proxy for every request. All Shortcut users then share one count: together they get 120 requests a minute, and ten wrong tokens from anyone lock everyone out for up to ten minutes. With `TRUST_PROXY=true` Dynadash takes the last address in `X-Forwarded-For`, the one your proxy added, so the proxy has to set that header. Leave it `false` when the container is reached directly; otherwise a caller could send any address in that header.
