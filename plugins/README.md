# Assistant plugins

One-step ways to hook an AI assistant up to Supabody. Each plugin holds the connection to a
Supabody server and the same five skills: `insights`, `plan`, `weekly-review`, `check-in` and `log`.

- `src/` is the source: the skills, the guide they share (`guide.md`) and the listing details.
- `claude/`, `chatgpt/` and `gemini/` are generated from `src/` for the hosted service
  (`https://supabody.app`). Do not edit them; run `pnpm plugins:build`.

Every Supabody server also serves the same plugins pointing at itself, under `/plugins/`, so
people who self-host get the same one-step install. The **Assistant** page of the web app shows
the exact commands and links. See [docs/assistants.md](../docs/assistants.md).
