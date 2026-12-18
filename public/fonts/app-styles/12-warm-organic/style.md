# 12 · Warm Organic

> Sun-warmed earth: sand and terracotta, olive and ochre, soft serif headlines and pebble-like shapes that feel made by hand.

## When it fits

Food, recipes and meal planning, gardening, wellness and yoga, slow-living journals, local shops and small-business tools, family routines.

Avoid for: technical dashboards, dense data, night-time use.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Fraunces | Headlines, numerals (SOFT 100, WONK on for italics) | 400, 500, 600 + italic 400 | SIL Open Font License 1.1 | `/fonts/app-styles/fraunces/Fraunces-SOFT-WONK-opsz-wght.woff2`, `/fonts/app-styles/fraunces/Fraunces-Italic-SOFT-WONK-opsz-wght.woff2` |
| Karla | Body and UI | 400, 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/karla/Karla-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-serif: "Fraunces", Georgia, serif`; `--font-ui: "Karla", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 66px / 1 | 500 | -0.02em | serif |
| h1 | 48px / 1.05 | 400 | -0.02em | serif |
| h2 | 22px / 1.2 | 500 | -0.01em | serif |
| body | 16px / 1.5 | 400 | 0 | ui |
| small | 14px / 1.45 | 500 | 0 | ui |
| label | 12px / 1.2 | 700 | 0.1em | ui |

Fraunces with font-variation-settings "SOFT" 100 rounds every terminal; italics use "WONK" 1 for the leaning, hand-made letters.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#f1e6d6` | Sand |
| surface | `#faf3e8` | Light clay cards |
| surface2 | `#e9dac4` | Tracks, input fill |
| text | `#3a2a1f` | Dark earth text |
| muted | `#6c5646` | Secondary text |
| accent | `#b0502c` | Terracotta: primary action, ring, best day |
| olive | `#5f6435` | Olive card, done checks |
| ochre | `#d9a441` | Ochre: streak, highlights |
| blush | `#ecc4ae` | Blob shapes, soft fills |
| onAccent | `#fff8ef` | Text on terracotta / olive |
| success | `#5f6435` | Done (olive) |
| warning | `#a86a12` | Streak marks (not text) |
| danger | `#a8321e` | Errors |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#3a2a1f` | bg `#f1e6d6` | 11.12:1 | 4.5:1 | body text | pass |
| text `#3a2a1f` | surface `#faf3e8` | 12.44:1 | 4.5:1 | body text on cards | pass |
| muted `#6c5646` | bg `#f1e6d6` | 5.57:1 | 4.5:1 | secondary text | pass |
| muted `#6c5646` | surface `#faf3e8` | 6.23:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#fff8ef` | accent `#b0502c` | 4.94:1 | 4.5:1 | primary button label | pass |
| accent `#b0502c` | surface `#faf3e8` | 4.73:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#5f6435` | surface `#faf3e8` | 5.67:1 | 3:1 | success marks | pass |
| warning `#a86a12` | surface `#faf3e8` | 4.02:1 | 3:1 | streak / warning marks | pass |
| danger `#a8321e` | surface `#faf3e8` | 6.07:1 | 3:1 | danger marks | pass |
| onAccent `#fff8ef` | olive `#5f6435` | 5.93:1 | 4.5:1 | text on olive card | pass |
| text `#3a2a1f` | blush `#ecc4ae` | 8.54:1 | 4.5:1 | text on blush | pass |
| muted `#6c5646` | surface2 `#e9dac4` | 5.00:1 | 4.5:1 | placeholder in input | pass |
| text `#3a2a1f` | ochre `#d9a441` | 6.10:1 | 4.5:1 | text on ochre chip | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 12px
- `--r-md`: 22px
- `--r-lg`: 40px 18px 40px 18px
- `--r-pill`: 999px

Asymmetric “pebble” corners on cards (40/18/40/18), round controls, blobs drawn as SVG paths.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 56 → `--s-1` … `--s-8`. Relaxed: 30px card padding, 24px gaps, rows 58px; content is allowed to overlap shapes slightly.

## Elevation

- `--shadow-1`: `0 1px 0 rgba(255,255,255,.6) inset, 0 10px 30px -18px rgba(90,50,20,.35)`
- `--shadow-2`: `0 24px 50px -24px rgba(90,50,20,.45)`

Warm, brown-tinted soft shadows; never grey or black.

## Motion

- `--dur-fast`: 160ms
- `--dur-base`: 280ms
- `--dur-slow`: 600ms
- `--ease`: cubic-bezier(.3,.9,.3,1)

Easy-going: fills and toggles 280ms, ring 600ms. Shapes never move.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Pill, 52px. Primary: terracotta, cream label. Secondary: sand fill, earth text, 1.5px earth border at 25%.
- **Inputs:** Pill, surface2 fill, no border, Karla 16px.
- **Cards:** Light clay surface with pebble corners, warm shadow. One card in olive with cream text as an accent.
- **Lists:** Rows with a 1px dashed earth line; pebble checkboxes (rounded 45%), olive when done; streak in an ochre chip.
- **Charts:** Stone-shaped bars (round tops) in sand/blush, the best day terracotta, values in Fraunces.
- **Toggles:** 54×30 pill; on = olive, cream knob.

## Do

- Use the earth palette in big friendly areas (an olive card, a blush blob).
- Set headlines in Fraunces SOFT; use italics for warmth.
- Let one organic blob sit behind the hero element.

## Don’t

- Don’t use pure white or cool greys anywhere.
- Don’t add more than one blob per view.
- Don’t use sharp 0px corners or thin hairline UI.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.9.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
