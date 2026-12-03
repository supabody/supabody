# Contributing to Dynadash

Thank you for helping. Dynadash is built in the open under the AGPL-3.0, and runs both on
self-hosted servers and as the hosted service at dynadash.com.

## Before you start

- For anything larger than a small fix, open an issue first and describe what you want to change,
  so we can agree on the approach before you spend time on it.
- Read [AGENTS.md](AGENTS.md). It holds the conventions every change follows, whether written by a
  person or a coding agent: the stack, where health data may be written, missing is not zero,
  migrations that stay compatible with the previous release, and the tests each kind of change
  needs.
- Report security problems privately as described in [SECURITY.md](SECURITY.md), not in an issue.

## Making a change

```
cp .env.example .env
pnpm install
pnpm db:up
pnpm dev
```

Before you open a pull request, all of these must pass:

```
pnpm lint && pnpm typecheck && pnpm test
pnpm build && pnpm e2e
```

Keep a pull request to one topic. Describe what changes for a user and how you tested it. Never
include real health data, credentials or provider keys, also not in test fixtures.

## Contributor License Agreement

Every contributor signs the [Contributor License Agreement](CLA.md) once, before the first pull
request is merged. A bot asks you to sign when you open the pull request. You keep the copyright
in your contribution; the agreement gives the project the rights it needs to distribute it,
including under licence terms other than the AGPL-3.0. If you contribute for your employer, the
entity version must be signed by someone who may sign for it.

## Assistant plugins

Files under `plugins/claude`, `plugins/chatgpt` and `plugins/gemini` are generated. Change
`plugins/src` and run `pnpm plugins:build`.
