# 05 · Nordic Calm

> A quiet Scandinavian room: soft greys, sage green, lots of air and gently rounded shapes that never shout.

## When it fits

Wellbeing, habit and health trackers, meditation, family planners, home and plant care, journaling, calm productivity apps used every day.

Avoid for: urgent alerting, trading or anything that must feel high-energy.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| DM Sans | Everything (300 for greetings, 500 for UI) | 300, 400, 500, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/dmsans/DMSans-opsz-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "DM Sans", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 60px / 1 | 300 | -0.03em | ui |
| h1 | 44px / 1.1 | 300 | -0.03em | ui |
| h2 | 18px / 1.3 | 500 | -0.01em | ui |
| body | 16px / 1.5 | 400 | 0 | ui |
| small | 14px / 1.45 | 400 | 0 | ui |
| label | 13px / 1.2 | 500 | 0.01em | ui |

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#edefeb` | Soft grey page |
| surface | `#fafaf8` | Cards |
| surface2 | `#e2e7e0` | Tracks, inputs, quiet chips |
| text | `#23302a` | Primary text (deep green-grey, never black) |
| muted | `#5b6961` | Secondary text |
| accent | `#4e6f57` | Sage: primary button, ring, checked boxes |
| accentSoft | `#dbe6db` | Sage tint: selected rows, bar fills, chips |
| onAccent | `#ffffff` | Text on sage |
| success | `#4e6f57` | Done (same sage) |
| warning | `#b0703a` | Streak mark (clay) |
| danger | `#b4473e` | Errors |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#23302a` | bg `#edefeb` | 11.88:1 | 4.5:1 | body text | pass |
| text `#23302a` | surface `#fafaf8` | 13.15:1 | 4.5:1 | body text on cards | pass |
| muted `#5b6961` | bg `#edefeb` | 4.99:1 | 4.5:1 | secondary text | pass |
| muted `#5b6961` | surface `#fafaf8` | 5.52:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#4e6f57` | 5.62:1 | 4.5:1 | primary button label | pass |
| accent `#4e6f57` | surface `#fafaf8` | 5.38:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#4e6f57` | surface `#fafaf8` | 5.38:1 | 3:1 | success marks | pass |
| warning `#b0703a` | surface `#fafaf8` | 3.85:1 | 3:1 | streak / warning marks | pass |
| danger `#b4473e` | surface `#fafaf8` | 5.14:1 | 3:1 | danger marks | pass |
| text `#23302a` | accentSoft `#dbe6db` | 10.70:1 | 4.5:1 | text on sage tint | pass |
| muted `#5b6961` | surface2 `#e2e7e0` | 4.60:1 | 4.5:1 | placeholder in input | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 12px
- `--r-md`: 18px
- `--r-lg`: 30px
- `--r-pill`: 999px

Everything soft: cards 30px, inputs and buttons fully rounded, round checkboxes.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 44 · 64 → `--s-1` … `--s-8`. Airy: 32–36px card padding, 24px gaps, 64px rows. Fewer things per screen; whitespace is the luxury.

## Elevation

- `--shadow-1`: `0 1px 2px rgba(35,48,42,.04), 0 8px 24px -12px rgba(35,48,42,.12)`
- `--shadow-2`: `0 20px 40px -20px rgba(35,48,42,.28)`

Barely-there shadow so white cards lift 1–2px off the grey; no borders.

## Motion

- `--dur-fast`: 180ms
- `--dur-base`: 300ms
- `--dur-slow`: 700ms
- `--ease`: cubic-bezier(.25,.8,.25,1)

Gentle and slower than default: 300ms fills and toggles, 700ms ring easing. Hover only softens colours.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Pill, 52px. Primary: sage fill, white label. Secondary: sage-tint fill, deep text. Generous 28px side padding.
- **Inputs:** Pill, 52px, surface2 fill, no border; focus = 2px sage ring.
- **Cards:** Surface fill, 30px radius, 32px padding, soft shadow, no border. Title 18px medium + small muted meta.
- **Lists:** Rows 60px, round 26px checkboxes (sage when done), done rows on a sage tint pill. Streak as “12 days” chip.
- **Charts:** Fully rounded pill bars in sage tint, the best day in sage, values only on hover/best.
- **Toggles:** 52×30 pill; on = sage with white knob.

## Do

- Leave a lot of space; one card should hold one idea.
- Use light 300 weight for greetings and the big numbers.
- Use sage and its tint for every state; colour should whisper.

## Don’t

- Don’t use pure black text or pure white page backgrounds.
- Don’t add borders around cards; let the shadow and space separate them.
- Don’t mix in saturated reds/blues except for real errors.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.75.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
