# Design

How Supabody looks: the logo, colours, type and the rules the web app follows. The code that applies
them is `apps/web/src/styles.css` (the palette and fonts) and `apps/web/src/index.css` (their mapping
onto shadcn/ui). For how screens are built, see rule 30 in `AGENTS.md`.

## Logo

| File | Use |
| --- | --- |
| [`brand/supabody-logo.svg`](../apps/web/src/assets/brand/supabody-logo.svg) | Icon and name, on light backgrounds |
| [`brand/supabody-logo-on-dark.svg`](../apps/web/src/assets/brand/supabody-logo-on-dark.svg) | Icon and name, on dark backgrounds |
| [`brand/supabody-icon.svg`](../apps/web/src/assets/brand/supabody-icon.svg) | The icon alone: app and plugin icons, favicons, avatars |

The icon is a lowercase s built from three rounded bars joined by half circles, one bar each for
training, sleep and food. The bars mean data in layers; the mark avoids the heartbeats, pulse lines,
rings, runners and speed slants that most training and health apps use.

Construction, on a 512 × 512 grid:

- **Tile:** a rounded square, corner radius 116, filled lime `#b8e954`.
- **Mark:** one stroke, 64 wide, round caps, colour ink `#0a0a0a`, along
  `M356 160H214a48 48 0 0 0 0 96h84a48 48 0 0 1 0 96H156`.
- **Name:** "supabody" in Outfit 600, letter spacing −0.02 em, outlined to paths so it renders the
  same without the font.
  - **Size:** the tops of b and d reach 46 % of the icon's height.
  - **Position:** the name's s is centred vertically on the icon, and the name starts 104 units
    (about a fifth of the icon) to its right.

Using it:

- **Clear space:** keep at least a quarter of the icon's height clear on every side.
- **Smallest sizes:** the icon alone works down to 16 px. Use the full logo at 24 px tall or more.
- **Colours:** keep the tile lime and the mark ink, on light and dark backgrounds alike. On a dark
  background, use the version with a white name.
- **Don't change it:** don't retype the name, recolour, outline, stretch, rotate or add effects, and
  don't put the icon on a photo without its tile.
- **The name in text** is "Supabody", capitalised. Only the logo is lowercase.

"Supabody" and the logo are trademarks (see the README): a service someone else runs from this code
gets its own name and logo.

## Colour

The palette is the Citrus theme, adjusted where it failed contrast. Tokens are in `styles.css`. Every
colour that changes with the theme is a `light-dark()` pair, and components use the tokens, never
raw values.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--accent` | lime `oklch(0.8719 0.1829 125.59)` ≈ `#b8e954` | same | Brand, primary buttons, the logo tile |
| `--accent-text` | black | black | Text and icons on lime |
| `--secondary` | teal `oklch(0.5591 0.0631 185.87)` | same | Secondary buttons |
| `--link`, `--ring` | teal | lime | Links and focus rings |
| `--bg`, `--surface`, `--text`, `--muted`, `--border` | near-white neutrals | near-black neutrals | Everything else |
| `--danger` | red | red | Errors only |

- **Never set text in lime on a light background.** It is 1.4:1 against white. Lime is a fill with
  black on it, and becomes a text colour only in dark mode.
- **Colours never judge.** No green for good or red for bad in health data, charts or widgets; red
  means an error in the app, never a reading.
- **Contrast:** at least 4.5:1 for text, 3:1 for large text and for the controls' outlines.

## Type

| Role | Font | Weights | Where |
| --- | --- | --- | --- |
| Headings and the logo | Outfit (`--font-heading`) | 600, 700 | `h1`–`h3`, the name in the logo |
| Body and interface | Onest (`--font-text`) | 400, 500, 600 | Everything else |
| Code | the system monospace | 400 | `code`, ids, keys |

- **Why these two:** Outfit and Onest are both geometric sans-serifs with round bowls and a tall
  x-height, so headings and body read as one family. Outfit's round, level stroke ends match the
  icon. Onest is built for running text and interface labels, so it does that work.
- **Headings:** Outfit at 600, or 700 for the page title, with letter spacing between −0.01 and
  −0.02 em at large sizes.
- **Body:** Onest at 400, 500 for labels and emphasis, line height 1.5.
- **Packaging:** both fonts come from `@fontsource-variable`, under the SIL Open Font License, and
  are bundled with the app: no requests to a font service.
- **Widgets** (`packages/widgets`) use the host's font, not these two, so they sit naturally inside
  Claude, ChatGPT and other chat apps.

## Light and dark

The app follows the device's setting. The sign-in page is always light: it sets
`data-color-scheme="light"` on `<html>`, which both `light-dark()` and Tailwind's `dark:` variant
respect.

## Imagery

The sign-in page uses a photo of a group run (Joshua Tsu, Unsplash License), credited in
`apps/web/src/assets/sign-in/README.md`. Photos show ordinary people training together, not elite
athletes or products. Every photo is resized and served as AVIF with a JPEG fallback, its metadata
stripped.

## Words

Plain words over jargon, and no medical claims (rule 13 in `AGENTS.md`). Missing data is shown as
"not recorded", never as zero.
