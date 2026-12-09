# Third-party notices

Supabody's code is licensed under AGPL-3.0 (see `LICENSE`). The data below ships with it under its
own licence and is **not** covered by the AGPL.

## Exercise library

### Core library — public domain

`apps/server/data/exercises/core/` is generated from
[yuhonas/free-exercise-db](https://github.com/yuhonas/free-exercise-db), released under the
Unlicense (`apps/server/data/exercises/core/LICENSE.md`). Only the text and data are used.
free-exercise-db's images are not used, because their origin is unknown.

### wger exercises, pictures and videos — Creative Commons

`apps/server/data/exercises/wger/` comes from [wger.de](https://wger.de) (the wger project). Each
exercise and each picture keeps its own licence and authors, recorded in its `credit`:
CC-BY-SA 3.0, CC-BY-SA 4.0, CC-BY 4.0 or CC0 1.0. Licence texts are linked in
`apps/server/data/exercises/wger/LICENSE.md`.

- Changes we made are recorded per item: HTML removed from descriptions; images resized to
  400 px (wger's own thumbnails). Our changes are released under the item's licence.
- Pictures wger marks as AI-generated are left out. Videos are not copied; the app links to them on
  wger.de.
- The app and the assistant tools show each item's title, authors, licence and source wherever the
  item is shown.
- The wger material is kept in its own files and is never merged into the public-domain core files.
