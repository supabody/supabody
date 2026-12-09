# Core exercise library

`exercises.json` is generated from [yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db)
(`dist/exercises.json`), released into the public domain under the Unlicense (see `LICENSE.md`).
The retrieval date is in the file.

Changes made by Supabody: equipment, category and muscle names mapped to Supabody's vocabulary
(`packages/shared/src/exercises.ts`), a coarse muscle group and a tracking type added
(`apps/server/src/exercises/normalise.ts`, with hand corrections in `../overrides.json`).

Not included: free-exercise-db's images. Their origin is unknown (see the upstream issues #2 and #13),
so they are not used.

Regenerate with `pnpm exercises:update` and review the diff.
