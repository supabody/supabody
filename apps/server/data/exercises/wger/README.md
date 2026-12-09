# wger exercise data

Generated from the wger REST API (`https://wger.de/api/v2/exerciseinfo/`); the retrieval date is in
`exercises.json`. Licences: see `LICENSE.md` in this folder.

- `exercises.exercises`: wger exercises that are not in the core library, as entries of their own.
  English text only. Changes: HTML formatting removed from descriptions; muscles, equipment and
  category mapped to Supabody's vocabulary.
- `exercises.coreMedia`: wger images and videos of exercises that are also in the core library,
  keyed by the core id. Matches are exact name matches or the hand-checked list in
  `../overrides.json`; the text of a matched wger exercise is not used.
- `media/`: images, copied as wger's 400 px thumbnails ("resized to 400 px"). Images wger marks as
  AI-generated are left out. Videos are not copied; the app links to them on wger.de.

Kept apart from the core library on purpose: merging CC-BY-SA text into the public-domain file
would put the whole file under CC-BY-SA.

Regenerate with `pnpm exercises:update` and review the diff.
