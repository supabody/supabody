# Connecting an AI assistant

The **Assistant** page of a Dynadash server shows these steps with that server's own address
filled in, including a one-click link for Claude. This page is the reference behind it.

Replace `https://dynadash.com` with your own address if you self-host. Assistants that run in the
cloud (Claude, ChatGPT, the Gemini app) can only reach a server on a public HTTPS address;
command-line assistants on your own computer can also use `http://localhost`.

On first use the assistant opens Dynadash in your browser. You sign in and choose what it may do:
read your data (always), add and change data (on by default), read clinical readings (off by
default). You can switch off all assistant access under **Privacy and data**.

## What a plugin adds

The connection alone gives the assistant the Dynadash tools. The plugins add five skills on top:

| Skill | What it does |
|---|---|
| `coach` | How to read Dynadash data well: where to start, units, gaps, training load, what never to guess |
| `plan` | Building and adjusting a training plan: goals, weeks of structured workouts, sending them to devices |
| `weekly-review` | A review of the last week against the weeks before |
| `check-in` | A short daily look at sleep, recovery and load, with a suggestion for the day |
| `log` | Recording what you tell it (weight, a meal, a workout without a watch, a note) and reading it back |

## Claude

**Claude app (web, desktop, phone), connection only.** Open this link, choose Add, then Connect:

```
https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Dynadash&connectorUrl=https%3A%2F%2Fdynadash.com%2Fmcp
```

**Claude app, with skills.** Download `https://dynadash.com/plugins/dynadash-claude.zip` and upload it
under Customize → Plugins → Add → Upload plugin. Or add the marketplace
`https://dynadash.com/plugins/marketplace.json` there and install Dynadash from it.

**Claude Code.**

```
claude plugin install dynadash --marketplace https://dynadash.com/plugins/marketplace.json
```

Then run `/mcp`, pick `dynadash` and sign in. Connection only:
`claude mcp add --transport http dynadash https://dynadash.com/mcp`.

## ChatGPT

**ChatGPT on the web.** Open <https://chatgpt.com/plugins>, choose the plus button, then "Add custom
MCP server". Paste `https://dynadash.com/mcp`, keep sign-in on OAuth, sign in, then choose "Create as
a plugin". It then also works in the phone and desktop apps. This needs a paid plan; on some plans
custom servers can read but not change data. ChatGPT has no link that fills the form in for you.

**Codex and the ChatGPT desktop app.**

```
codex mcp add dynadash --url https://dynadash.com/mcp
```

This opens the sign-in page. With skills, once the repository is public:
`codex plugin marketplace add dynadashcom/dynadash` and `codex plugin add dynadash@dynadash`.

## Gemini

**Gemini CLI.**

```
gemini mcp add --transport http dynadash https://dynadash.com/mcp
```

Then run `/mcp auth dynadash` inside Gemini CLI. With skills and the `/dynadash:review`,
`/dynadash:check-in`, `/dynadash:plan` and `/dynadash:log` commands: download
`https://dynadash.com/plugins/dynadash-gemini.zip`, unzip it and run
`gemini extensions install <folder>`.

**Gemini app.** Settings → Connected Apps → Custom apps → Add a custom app, then paste
`https://dynadash.com/mcp`. Google offers this only to personal accounts in the United States.

**Antigravity.** Add to `~/.gemini/config/mcp_config.json`:

```json
{ "mcpServers": { "dynadash": { "serverUrl": "https://dynadash.com/mcp" } } }
```

## Other assistants

Anything that supports remote MCP servers with OAuth sign-in works (Le Chat, for example): add a
custom connector with the address `https://dynadash.com/mcp`.

## Daily updates

Assistants that can run scheduled tasks can send a daily update using the `check_in` tool; see
[scheduled-check-ins.md](scheduled-check-ins.md).

## For maintainers

- The plugins are generated from `plugins/src` by `apps/server/src/plugins/bundles.ts`. After a
  change run `pnpm plugins:build`, which rewrites `plugins/claude`, `plugins/chatgpt` and
  `plugins/gemini` (the copies for the hosted service). A test fails if they are out of date.
- Every server serves its own copies at `/plugins/dynadash-<assistant>.zip` and a Claude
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

Known gap: Google asks that renewing access returns the same renewal token, but Dynadash issues a
new one on every renewal (the safer default, and the sign-in library has no switch for it). The
Gemini app may therefore ask its users to sign in again; this needs a test with a US account.

### Directory listings (hosted service only)

| Directory | Needs |
|---|---|
| Claude | Submission at claude.ai/directory/manage; privacy policy; answers about handling health data |
| ChatGPT | Submission at platform.openai.com/plugins of `dynadash-chatgpt.zip`; proof of domain ownership (`OPENAI_APPS_CHALLENGE`); website, support, privacy and terms pages; a demo account that signs in with a password (Dynadash has only links and Google/Apple sign-in today); OpenAI's policy restricts health data, so review may refuse; projects with EU data residency cannot submit |
| Gemini app | Application to Google's Connected Apps Platform; proof of domain ownership (`GOOGLE_CONNECTED_APPS_VERIFICATION`) |
| Gemini CLI gallery | A public repository with the extension at its top level (a copy of `plugins/gemini`), the topic `gemini-cli-extension` and a tagged release |
