# Scheduled check-ins

Supabody sends no notifications of its own. If you want a regular update, for example every morning, let your AI assistant do it: most assistants can run a prompt on a schedule, and Supabody has one tool made for that, `check_in`.

## What `check_in` does

Each time an assistant calls `check_in`, it gets what changed since that assistant last called it:

- new workouts, and the planned workout each one fulfilled
- new nights of sleep
- the latest resting heart rate, HRV and weight next to their 28-day average
- planned against done since last time
- what is planned for today and tomorrow
- how fresh each data source is, and whether a connection needs attention
- anything unusual in training load, stated as plain numbers

Supabody remembers the moment of the last call for each connected assistant separately, so two assistants do not take each other's news. The first call covers the last 24 hours. The tool works with a read-only connection.

If a run fails halfway, nothing is lost for good: the assistant can ask again from an earlier moment (`since`), or look without moving the marker (`peek`).

## Before you start

1. Connect your assistant to Supabody (see [assistants.md](assistants.md)).
2. In a normal chat, ask: “Use Supabody to check in.” Approve the tool if asked. A scheduled run cannot ask you for approval, so in the connector's settings allow the Supabody tools to run without asking each time (at least `check_in`).

## A prompt to schedule

Use this as the scheduled prompt, and change the wording to taste:

> Call the Supabody tool `check_in`. Write me a short update from the result: what I did since last time and how it compared with the plan, how I slept, anything that stands out in resting heart rate, HRV or training load, and what is planned for today. If a data source needs attention, say so. If nothing is new, say that in one line. Do not give medical advice.

## Setting up the schedule

The steps below are generic. **The menu names have not been checked against the current apps** and change often; if they do not match what you see, search the assistant's help for “scheduled tasks”.

### Claude

1. Open Claude where you have the Supabody connector (web or desktop app).
2. Find the scheduling feature. Depending on the app and plan it may be called *Scheduled tasks*, *Tasks* or *Routines*. (Unverified wording.)
3. Create a new task, paste the prompt above, and choose when it runs, for example every day at 07:00.
4. Make sure the Supabody connector is switched on for the task and its tools are allowed without asking.
5. Run it once by hand to see that it works.

### ChatGPT

1. Open ChatGPT where you have Supabody connected.
2. Ask in a chat: “Every day at 07:00, do the following: …” followed by the prompt above. ChatGPT offers to create a scheduled task. Scheduled tasks are also listed in the settings, possibly under *Tasks* or *Schedules*. (Unverified wording; whether a scheduled task may call a connected app can depend on your plan.)
3. Run it once by hand to see that it works.

### Other assistants and scripts

Anything that can call an MCP tool on a timer works the same way: call `check_in` and have the result summarised. Command-line assistants can be started from `cron` or a system timer with the prompt above.

## Good to know

- A scheduled run counts like any other use of your assistant: your data goes to the company that runs it, as when you chat.
- Use one schedule per assistant. Two schedules in the same assistant share one marker and will split the news between them.
- The window never reaches back more than 30 days. After a longer break, ask the assistant for a summary of the period instead.
