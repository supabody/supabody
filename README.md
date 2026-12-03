# Dynadash

An AI-native data foundation for your health. Dynadash collects your activity, health, nutrition and
training-plan data in one place and makes it available to your own AI assistant (Claude, ChatGPT,
Gemini and others) through an MCP server, so the assistant can act as your coach.

**Status: first-version draft, not yet deployed.** File import, Garmin and Intervals.icu
connections, training metrics, strength, nutrition, training plans, the MCP server (79 tools), the
read-only web app and assistant plugins are built; see the status section of [the plan](docs/plan.md)
for what is not yet verified against live services.

## Hosted or self-hosted

[dynadash.com](https://dynadash.com) runs this code as a hosted service: sign up there and connect
your assistant, nothing to install. Or run your own server with the steps under Self-hosting; it
does the same, with your own provider keys.

## Connect your assistant

Sign in to Dynadash and open **Assistant**: it shows a one-click link or a one-line command for
Claude, ChatGPT and Gemini. For Claude Code, with the coaching skills:

```
/plugin install dynadash --marketplace https://dynadash.com/plugins/marketplace.json
```

All routes are described in [docs/assistants.md](docs/assistants.md).

## Self-hosting

One container plus Postgres. With Docker installed:

```
git clone https://github.com/dynadashcom/dynadash.git dynadash && cd dynadash && ./docker/setup.sh
```

The script asks how Dynadash will be reached: on your own network, at your own domain with HTTPS,
or through a Cloudflare Tunnel. It then writes the settings and starts everything. Update later
with `git pull && ./docker/setup.sh`. Details: [docs/self-hosting.md](docs/self-hosting.md).

## Development

Requires Node 24, pnpm (via `corepack enable`) and Docker.

```
cp .env.example .env
pnpm install
pnpm db:up
pnpm dev
```

Open http://localhost:5173. Sign-in links are printed in the server output until SMTP is configured.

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

Dynadash is free software under the [GNU Affero General Public License v3.0](LICENSE). If you run
a modified version for others, the licence requires you to offer them its source; set
`SOURCE_URL` to where you publish it (see [docs/self-hosting.md](docs/self-hosting.md)).

The licence covers the code, not the name. "Dynadash" and the Dynadash logo are trademarks of
Sebastian Brandes. You may say that your service runs Dynadash, but please give a service you run
for others its own name and logo, so that people can tell it apart from dynadash.com.

Dynadash provides training and wellness information, not medical advice.
