# Supabody

An AI-native data foundation for your health. Supabody collects your activity, health, nutrition and
training-plan data in one place and makes it available to your own AI assistant (Claude, ChatGPT,
Gemini and others) through an MCP server, so the assistant can answer questions about your training,
sleep and nutrition from your own data.

**Status: first-version draft, not yet deployed.** File import, Garmin and Intervals.icu
connections, training metrics, strength, nutrition, training plans, the MCP server (102 tools), the
read-only web app and assistant plugins are built; see the status section of [the plan](docs/plan.md)
for what is not yet verified against live services.

## Hosted or self-hosted

[supabody.app](https://supabody.app) runs this code as a hosted service: sign up there and connect
your assistant, nothing to install. Or run your own server with the steps under Self-hosting; it
does the same, with your own provider keys.

## Connect your assistant

Sign in to Supabody and open **Assistant**: it shows a one-click link or a one-line command for
Claude, ChatGPT and Gemini. For Claude Code, with the Supabody skills:

```
/plugin install supabody --marketplace https://supabody.app/plugins/marketplace.json
```

All routes are described in [docs/assistants.md](docs/assistants.md).

Ask your assistant for a running plan ("plan my first marathon on 4 October") and it designs one from
your own data, briefed by Supabody on current research for running plans from 5 km to the marathon
([the review](docs/research/running-plans.md)). Supabody works out the numbers of each draft and
points out what strong research warns about. Supabody itself runs no AI: your assistant does the thinking.

## Self-hosting

One container plus Postgres. With Docker installed:

```
git clone https://github.com/supabody/supabody.git supabody && cd supabody && ./docker/setup.sh
```

The script asks how Supabody will be reached: on your own network, at your own domain with HTTPS,
or through a Cloudflare Tunnel. It then writes the settings and starts everything. Update later
with `git pull && ./docker/setup.sh`. Details: [docs/self-hosting.md](docs/self-hosting.md).

## Development

Requires Node 24 and Docker. One command sets everything up and starts the app: it creates `.env`,
installs packages (fetching pnpm if needed), starts and migrates the development database, and runs
the server and web app. Run it again any time; finished steps are skipped.

```
node scripts/dev.mjs setup      # or: pnpm dev:setup
```

Open http://localhost:5173. Sign-in links are printed in the output until SMTP is configured. Later,
`pnpm dev` starts the app alone.

To sign up and connect from an assistant against your local server, see
[Testing with a local server](docs/assistants.md#testing-with-a-local-server).

```
pnpm lint && pnpm typecheck && pnpm test   # unit and integration tests
pnpm build && pnpm e2e                     # browser tests
```

Conventions for contributors and coding agents are in [AGENTS.md](AGENTS.md).

## Contributing and security

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Pull requests need a signed
[Contributor License Agreement](CLA.md). Report security problems privately, as described in
[SECURITY.md](SECURITY.md), never in a public issue.

## License and trademark

Copyright (C) 2026 Sebastian Brandes.

Supabody is free software under the [GNU Affero General Public License v3.0](LICENSE). If you run
a modified version for others, the licence requires you to offer them its source; set
`SOURCE_URL` to where you publish it (see [docs/self-hosting.md](docs/self-hosting.md)).

The licence covers the code, not the name. "Supabody" and the Supabody logo are trademarks of
Sebastian Brandes. You may say that your service runs Supabody, but please give a service you run
for others its own name and logo, so that people can tell it apart from supabody.app.

Supabody provides training and wellness information, not medical advice.
