# 14 · Japanese Minimal

> Ma — meaningful emptiness: rice-paper white, sumi ink, hairlines, one vermilion seal, and nothing that doesn’t need to be there.

## When it fits

Meditation and breathing, reading and writing, tea/coffee or craft shops, portfolios, calm single-task tools, anything that benefits from restraint.

Avoid for: feature-dense dashboards or apps that must show many numbers at once.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Crimson Pro | Greeting, timer and big numerals (light) | 200, 300, 400 | SIL Open Font License 1.1 | `/fonts/app-styles/crimsonpro/CrimsonPro-wght.woff2` |
| Hanken Grotesk | UI text, labels (light, letter-spaced) | 300, 400, 500 | SIL Open Font License 1.1 | `/fonts/app-styles/hankengrotesk/HankenGrotesk-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-serif: "Crimson Pro", Georgia, serif`; `--font-ui: "Hanken Grotesk", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 104px / 1 | 200 | -0.01em | serif |
| h1 | 40px / 1.2 | 300 | 0 | serif |
| h2 | 11px / 1.4 | 500 | 0.28em | ui |
| body | 15px / 1.7 | 400 | 0.02em | ui |
| small | 13px / 1.6 | 400 | 0.03em | ui |

Big type is very light (200–300); small type is spaced out. Line height is generous (1.7) — air between lines is part of the style.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#f6f4ee` | Washi paper |
| surface | `#f6f4ee` | No raised surfaces |
| surface2 | `#ebe7dd` | Rare quiet fill (input) |
| text | `#1d1c1a` | Sumi ink |
| muted | `#615e57` | Secondary text |
| accent | `#c03a22` | Shu vermilion: the seal, ring progress, the single best value |
| onAccent | `#ffffff` | Text on vermilion |
| success | `#1d1c1a` | Done = ink dot |
| warning | `#c03a22` | Streak mark (vermilion dot) |
| danger | `#c03a22` | Errors |
| hair | `#d6d1c4` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#1d1c1a` | bg `#f6f4ee` | 15.48:1 | 4.5:1 | body text | pass |
| text `#1d1c1a` | surface `#f6f4ee` | 15.48:1 | 4.5:1 | body text on cards | pass |
| muted `#615e57` | bg `#f6f4ee` | 5.88:1 | 4.5:1 | secondary text | pass |
| muted `#615e57` | surface `#f6f4ee` | 5.88:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#c03a22` | 5.43:1 | 4.5:1 | primary button label | pass |
| accent `#c03a22` | surface `#f6f4ee` | 4.93:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#1d1c1a` | surface `#f6f4ee` | 15.48:1 | 3:1 | success marks | pass |
| warning `#c03a22` | surface `#f6f4ee` | 4.93:1 | 3:1 | streak / warning marks | pass |
| danger `#c03a22` | surface `#f6f4ee` | 4.93:1 | 3:1 | danger marks | pass |
| accent `#c03a22` | bg `#f6f4ee` | 4.93:1 | 4.5:1 | vermilion small text | pass |
| muted `#615e57` | surface2 `#ebe7dd` | 5.24:1 | 4.5:1 | placeholder | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 0
- `--r-lg`: 0
- `--r-pill`: 999px

Square edges; circles only where they mean something (ring, dots, seal is square).

## Spacing

Scale (px): 4 · 8 · 16 · 24 · 32 · 48 · 72 · 96 → `--s-1` … `--s-8`. Very generous and asymmetric: 72–96px between areas, content pushed off-centre, at least 40% of the screen empty.

## Elevation

- `--shadow-1`: `none`
- `--shadow-2`: `none`

No shadows. Structure comes from 1px hairlines in warm grey.

## Motion

- `--dur-fast`: 200ms
- `--dur-base`: 400ms
- `--dur-slow`: 1000ms
- `--ease`: cubic-bezier(.4,0,.2,1)

Slow, calm fades (400ms). The ring moves like ink spreading: 1s ease per tick. Nothing slides or bounces.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: ink rectangle, paper text, 44px, small spaced label. Secondary: text with a hairline under it.
- **Inputs:** A single hairline underneath, light placeholder, no fill.
- **Cards:** None. Areas are separated by space and the occasional hairline.
- **Lists:** Hairline-separated rows, a hollow 14px circle that fills with ink when done; streak as a small vermilion dot and a light numeral.
- **Charts:** Lollipop lines: 1px ink stems with a 7px dot; best day vermilion; no axis lines except a baseline hairline.
- **Toggles:** Hairline track 40×20 with an ink dot; on = ink track, paper dot.

## Do

- Leave large, uneven empty areas; place things off-centre.
- Use vermilion for exactly one mark per area (seal, best day, ring).
- Write labels in spaced small caps and keep sentences short.

## Don’t

- Don’t fill space with cards, icons or decoration.
- Don’t use bold weights for big type.
- Don’t use fake Japanese motifs (waves, cherry blossoms) as decoration.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.25.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
