# Connecting an AI assistant

The **Assistant** page of a Supabody server shows these steps with that server's own address
filled in, including a one-click link for Claude. This page is the reference behind it.

Replace `https://supabody.app` with your own address if you self-host. Assistants that run in the
cloud (Claude, ChatGPT, the Gemini app) can only reach a server on a public HTTPS address;
command-line assistants on your own computer can also use `http://localhost`.

On first use the assistant opens Supabody in your browser. You sign in and choose what it may do:
read your data (always), add and change data (on by default), read clinical readings (off by
default). You can switch off all assistant access under **Privacy and data**.

## What a plugin adds

The connection alone gives the assistant the Supabody tools. The plugins add six skills on top:

| Skill | What it does |
|---|---|
| `insights` | How to read Supabody data well: where to start, units, gaps, training load, what never to guess |
| `plan` | Building and adjusting a training plan (goals, weeks of structured workouts, sending them to devices) and a meal plan |
| `running-plan` | A briefing for running plans from 5 km to the marathon: current research on recreational runners with how strong each finding is, the tools to use, and what to ask the runner. The assistant designs the plan |
| `weekly-review` | A review of the last week against the weeks before |
| `check-in` | A short daily look at sleep, recovery and load, with a suggestion for the day |
| `log` | Recording what you tell it (weight, a meal, a workout without a watch, a note) and reading it back |

Assistants without the plugin get the same know-how from the server. Supabody has no AI of its own:

- `get_planning_guide` returns the running-plan skill and its references, so any assistant that calls
  tools can read it. Without arguments it returns the briefing and the graded evidence in one call.
- `get_running_base` gives what a running plan starts from: weekly running, the longest recent runs,
  best efforts, critical speed, race equivalents, the threshold pace and the runner's training
  profile (`set_training_profile`: experience, injury history, a current race time, preferences).
- Hosts that load skills from an MCP server (the MCP Skills extension) find all six skills there.
- Hosts that show MCP prompts offer **Plan for a race** (`plan_race`) and **Adjust my training plan**
  (`adjust_plan`); in Gemini CLI they are slash commands.
- `check_planned_workouts` works out the numbers of a draft before anything is saved (weekly distance,
  time, load, hard sessions, each week's longest run against the 30 days before, fitness) and flags
  only what strong research speaks to; `plan_workouts` reports the same flags after writing.

## Claude

**Claude app (web, desktop, phone), connection only.** Open this link, choose Add, then Connect:

```
https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Supabody&connectorUrl=https%3A%2F%2Fsupabody.app%2Fmcp
```

**Claude app, with skills.** Download `https://supabody.app/plugins/supabody-claude.zip` and upload it
under Customize → Plugins → Add → Upload plugin. Or add the marketplace
`https://supabody.app/plugins/marketplace.json` there and install Supabody from it.

**Claude Code.**

```
claude plugin install supabody --marketplace https://supabody.app/plugins/marketplace.json
```

Then run `/mcp`, pick `supabody` and sign in. Connection only:
`claude mcp add --transport http supabody https://supabody.app/mcp`.

## ChatGPT

**ChatGPT on the web.** Open <https://chatgpt.com/plugins>, choose the plus button, then "Add custom
MCP server". Paste `https://supabody.app/mcp`, keep sign-in on OAuth, sign in, then choose "Create as
a plugin". It then also works in the phone and desktop apps. This needs a paid plan; on some plans
custom servers can read but not change data. ChatGPT has no link that fills the form in for you.

**Codex and the ChatGPT desktop app.**

```
codex mcp add supabody --url https://supabody.app/mcp
```

This opens the sign-in page. With skills, once the repository is public:
`codex plugin marketplace add supabody/supabody` and `codex plugin add supabody@supabody`.

## Gemini

**Gemini CLI.**

```
gemini mcp add --transport http supabody https://supabody.app/mcp
```

Then run `/mcp auth supabody` inside Gemini CLI. With skills and the `/supabody:review`,
`/supabody:check-in`, `/supabody:plan` and `/supabody:log` commands: download
`https://supabody.app/plugins/supabody-gemini.zip`, unzip it and run
`gemini extensions install <folder>`.

**Gemini app.** Settings → Connected Apps → Custom apps → Add a custom app, then paste
`https://supabody.app/mcp`. Google offers this only to personal accounts in the United States.

**Antigravity.** Add to `~/.gemini/config/mcp_config.json`:

```json
{ "mcpServers": { "supabody": { "serverUrl": "https://supabody.app/mcp" } } }
```

## Other assistants

Anything that supports remote MCP servers with OAuth sign-in works (Le Chat, for example): add a
custom connector with the address `https://supabody.app/mcp`.

## Daily updates

Assistants that can run scheduled tasks can send a daily update using the `check_in` tool; see
[scheduled-check-ins.md](scheduled-check-ins.md).

## Testing with a local server

For development, an assistant can connect to Supabody running on your computer and sign up there
like a new user. Start the app with `pnpm dev:setup` (or `pnpm dev`), which serves everything at
`http://localhost:5173`. Sign-in links are printed in that terminal until SMTP is configured.

- **Claude Code, Codex, Gemini CLI** run on your computer and can use localhost:
  `claude mcp add --transport http supabody-dev http://localhost:5173/mcp`, then `/mcp` in Claude
  Code to sign in. A browser opens on the sign-in page; use any email address and open the link from
  the terminal.
- **claude.ai, Claude Desktop, ChatGPT** connect from their own servers, which cannot reach your
  localhost. Run `pnpm dev:tunnel` instead. It opens a temporary public HTTPS address through a
  Cloudflare quick tunnel (no account needed; it uses `cloudflared` if installed, otherwise its
  Docker image on Linux), runs the app on it and prints a link that adds the connector to Claude.
  Anyone who learns the address can reach your server while it runs. The address changes each run,
  so remove the old connector first.

## For maintainers

- The plugins are generated from `plugins/src` by `apps/server/src/plugins/bundles.ts`. After a
  change run `pnpm plugins:build`, which rewrites `plugins/claude`, `plugins/chatgpt` and
  `plugins/gemini` (the copies for the hosted service). A test fails if they are out of date.
- Every server serves its own copies at `/plugins/supabody-<assistant>.zip` and a Claude
  marketplace at `/plugins/marketplace.json`, built for its `PUBLIC_URL`.
- `.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` make the repository
  itself a marketplace for Claude Code and Codex once it is public.
- The icon in `plugins/src/assets` is a placeholder until there is a logo.

### What has been checked, and what has not

Checked with the real tools: the Claude plugin and marketplace pass `claude plugin validate`; the
Codex CLI registers the server and completes sign-in (it identifies itself with a client metadata
document and a loopback redirect). Checked by automated tests: registration with the redirect
addresses Claude, ChatGPT and Gemini use, the discovery documents, and the plugin archives.

Not checked, because they need the public HTTPS address or an account: installing from the
served marketplace in Claude Code and claude.ai, the claude.ai link, ChatGPT on the web, and the
Gemini app. 

Known gap: Google asks that renewing access returns the same renewal token, but Supabody issues a
new one on every renewal (the safer default, and the sign-in library has no switch for it). The
Gemini app may therefore ask its users to sign in again; this needs a test with a US account.

### Directory listings (hosted service only)

| Directory | Needs |
|---|---|
| Claude | Submission at claude.ai/directory/manage; privacy policy; answers about handling health data |
| ChatGPT | Submission at platform.openai.com/plugins of `supabody-chatgpt.zip`; proof of domain ownership (`OPENAI_APPS_CHALLENGE`); website, support, privacy and terms pages; a demo account that signs in with a password (Supabody has only links and Google/Apple sign-in today); OpenAI's policy restricts health data, so review may refuse; projects with EU data residency cannot submit |
| Gemini app | Application to Google's Connected Apps Platform; proof of domain ownership (`GOOGLE_CONNECTED_APPS_VERIFICATION`) |
| Gemini CLI gallery | A public repository with the extension at its top level (a copy of `plugins/gemini`), the topic `gemini-cli-extension` and a tagged release |
