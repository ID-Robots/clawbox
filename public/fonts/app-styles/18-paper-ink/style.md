# 18 · Paper & Ink

> An open notebook: ruled paper, a red margin, fountain-pen blue ink, handwritten notes and doodled circles — personal, but still neat.

## When it fits

Journals, planners, study and note apps, to-do lists, teaching tools, personal trackers, anything that should feel handmade and private.

Avoid for: data-dense or enterprise tools; long handwritten text (keep Caveat for short notes).

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Caveat | Headlines, notes, numbers in the margin (handwriting) | 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/caveat/Caveat-wght.woff2` |
| Lora | Body and UI text (calm serif) | 400, 500, 600 + italic 400 | SIL Open Font License 1.1 | `/fonts/app-styles/lora/Lora-wght.woff2`, `/fonts/app-styles/lora/Lora-Italic-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-hand: "Caveat", "Comic Sans MS", cursive`; `--font-serif: "Lora", Georgia, serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 84px / 1 | 600 | 0 | hand |
| h1 | 54px / 1 | 700 | 0 | hand |
| h2 | 32px / 1 | 700 | 0 | hand |
| body | 16px / 32px | 400 | 0 | serif |
| small | 14px / 1.4 | 400 | 0 | serif |
| note | 24px / 1 | 600 | 0 | hand |

Body line height is exactly the ruling (32px) so text sits on the lines. Caveat never below 22px.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#e9e4d8` | Desk behind the notebook |
| surface | `#fbf8f0` | Paper |
| surface2 | `#f1ece0` | Hatched fills, input |
| text | `#1e2740` | Ink black-blue |
| muted | `#55607a` | Pencil grey-blue |
| accent | `#1f3f9a` | Fountain-pen blue: primary, ring, checks |
| onAccent | `#ffffff` | Text on ink blue |
| margin | `#d9534f` | Red margin line and corrections |
| success | `#1f3f9a` | Done (ink tick) |
| warning | `#b54708` | Streak note |
| danger | `#c0362c` | Errors (red pen) |
| rule | `#dbe3f0` | decorative / lines (not used for text) |
| hatch | `rgba(31,63,154,.35)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#1e2740` | bg `#e9e4d8` | 11.66:1 | 4.5:1 | body text | pass |
| text `#1e2740` | surface `#fbf8f0` | 13.94:1 | 4.5:1 | body text on cards | pass |
| muted `#55607a` | bg `#e9e4d8` | 4.96:1 | 4.5:1 | secondary text | pass |
| muted `#55607a` | surface `#fbf8f0` | 5.92:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#1f3f9a` | 9.39:1 | 4.5:1 | primary button label | pass |
| accent `#1f3f9a` | surface `#fbf8f0` | 8.85:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#1f3f9a` | surface `#fbf8f0` | 8.85:1 | 3:1 | success marks | pass |
| warning `#b54708` | surface `#fbf8f0` | 5.11:1 | 3:1 | streak / warning marks | pass |
| danger `#c0362c` | surface `#fbf8f0` | 5.20:1 | 3:1 | danger marks | pass |
| accent `#1f3f9a` | surface `#fbf8f0` | 8.85:1 | 4.5:1 | blue handwriting | pass |
| muted `#55607a` | surface2 `#f1ece0` | 5.33:1 | 4.5:1 | placeholder | pass |
| margin `#d9534f` | surface `#fbf8f0` | 3.73:1 | 3:1 | red margin notes (large) | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 4px
- `--r-md`: 255px 15px 225px 15px / 15px 225px 15px 255px
- `--r-lg`: 6px
- `--r-pill`: 999px

The “hand-drawn” radius (255/15/225/15) on buttons and boxes makes outlines look sketched without images.

## Spacing

Scale (px): 4 · 8 · 16 · 24 · 32 · 40 · 48 · 64 → `--s-1` … `--s-8`. Everything on a 32px ruling; margins 96px on the left page edge (red line), 40px elsewhere.

## Elevation

- `--shadow-1`: `0 1px 0 rgba(0,0,0,.04), 0 24px 40px -24px rgba(60,50,30,.45)`
- `--shadow-2`: `2px 3px 0 rgba(30,39,64,.85)`

The notebook casts one soft shadow on the desk; buttons get a 2px ink offset like a pen stroke.

## Motion

- `--dur-fast`: 120ms
- `--dur-base`: 220ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.3,.8,.3,1)

Ink appears rather than slides: ticks fade in 220ms, buttons nudge 1px on hover, ring eases 500ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Sketched outline (hand-drawn radius), 2px ink border, ink offset shadow. Primary: ink-blue fill, white label. Secondary: paper fill.
- **Inputs:** Writing on a line: no box, 2px ink line under, Lora italic placeholder.
- **Cards:** No cards; two notebook pages with ruling, a red margin and a spiral binding. Sections start with a Caveat heading and a doodled underline.
- **Lists:** Rows on the ruling (32px); sketched checkbox, done = handwritten tick + strikethrough in ink; streak written in the margin (“12 days!”).
- **Charts:** Hatched bars with an ink outline, the best day solid ink with a doodled arrow and note.
- **Toggles:** Sketched pill outline with an ink dot that moves; on = filled ink.

## Do

- Keep text on the ruling (32px line height).
- Use Caveat for headings and short notes only, Lora for anything to read.
- Add one or two doodles (circle, arrow, underline) per page, drawn as SVG paths.

## Don’t

- Don’t set long text or buttons in the handwriting font.
- Don’t use photos of paper or textures (CSS ruling only).
- Don’t scatter doodles everywhere; it stops looking clean.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
