# 08 · Luxury Noir

> A private members’ lounge after dark: true black, champagne gold hairlines, a thin high-contrast serif and a lot of quiet space.

## When it fits

Premium personal tools, concierge and booking apps, finance overviews for individuals, wine/fashion/collection catalogues, event and venue screens.

Avoid for: dense data, long forms, kids or casual apps.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Cormorant Garamond | Display numerals, headlines, names (light, italic) | 300, 400, 500 + italic 400 | SIL Open Font License 1.1 | `/fonts/app-styles/cormorantgaramond/CormorantGaramond-wght.woff2`, `/fonts/app-styles/cormorantgaramond/CormorantGaramond-Italic-wght.woff2` |
| Jost | Tracked uppercase labels, buttons, small text | 400, 500 | SIL Open Font License 1.1 | `/fonts/app-styles/jost/Jost-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-serif: "Cormorant Garamond", "Times New Roman", serif`; `--font-sans: "Jost", "Futura", sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 124px / .9 | 300 | -0.01em | serif |
| h1 | 46px / 1.05 | 300 | 0 | serif |
| h2 | 11px / 1.2 | 500 | 0.32em | sans |
| body | 21px / 1.35 | 400 | 0 | serif |
| small | 13px / 1.5 | 400 | 0.04em | sans |
| label | 11px / 1.2 | 500 | 0.32em | sans |

Cormorant needs size: never below 19px. Everything small is Jost caps with 0.32em tracking.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#0a0a09` | True black (slightly warm) |
| surface | `#121210` | Barely lifted panels |
| text | `#f1ece2` | Ivory text |
| muted | `#a59e90` | Secondary text, captions |
| accent | `#d6b981` | Champagne gold: hairlines, ring, primary button |
| onAccent | `#14110b` | Text on gold |
| success | `#b7c79a` | Done (muted olive-gold) |
| warning | `#d6b981` | Streak (gold) |
| danger | `#d98a7a` | Errors (dusty coral) |
| hair | `rgba(214,185,129,.28)` | decorative / lines (not used for text) |
| hair-soft | `rgba(241,236,226,.08)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#f1ece2` | bg `#0a0a09` | 16.82:1 | 4.5:1 | body text | pass |
| text `#f1ece2` | surface `#121210` | 15.93:1 | 4.5:1 | body text on cards | pass |
| muted `#a59e90` | bg `#0a0a09` | 7.44:1 | 4.5:1 | secondary text | pass |
| muted `#a59e90` | surface `#121210` | 7.05:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#14110b` | accent `#d6b981` | 9.97:1 | 4.5:1 | primary button label | pass |
| accent `#d6b981` | surface `#121210` | 9.93:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#b7c79a` | surface `#121210` | 10.40:1 | 3:1 | success marks | pass |
| warning `#d6b981` | surface `#121210` | 9.93:1 | 3:1 | streak / warning marks | pass |
| danger `#d98a7a` | surface `#121210` | 7.03:1 | 3:1 | danger marks | pass |
| accent `#d6b981` | bg `#0a0a09` | 10.48:1 | 4.5:1 | gold small caps labels | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 0
- `--r-lg`: 0
- `--r-pill`: 999px

Square, except the ring and the toggle.

## Spacing

Scale (px): 4 · 8 · 16 · 24 · 32 · 48 · 64 · 96 → `--s-1` … `--s-8`. Generous: 64px between columns, 48px outer margins, rows 64px. Leave at least a third of the screen empty.

## Elevation

- `--shadow-1`: `none`
- `--shadow-2`: `0 30px 60px -30px rgba(0,0,0,.9)`

No shadows on the page; elegance comes from 1px gold hairlines at 28% opacity.

## Motion

- `--dur-fast`: 200ms
- `--dur-base`: 400ms
- `--dur-slow`: 900ms
- `--ease`: cubic-bezier(.19,1,.22,1)

Slow, expensive-feeling ease-out: hover underlines draw in over 400ms, ring glides 900ms per tick. Never bouncy.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: gold fill, black Jost caps tracked 0.32em, 52px, square. Secondary: no fill, gold 1px border at 28% that turns solid on hover.
- **Inputs:** Single gold hairline underneath, Cormorant italic placeholder at 21px.
- **Cards:** No cards; three columns divided by gold hairlines. Section labels are gold tracked caps.
- **Lists:** Roman numerals (I–V) in gold, names in Cormorant 24px, hairline separators, circular 20px outline checkboxes filled gold when done.
- **Charts:** 2px hairline bars in ivory at 35%, the best day in gold with its value; numbers in Cormorant.
- **Toggles:** Thin 44×24 outline track; on = gold outline and gold knob.

## Do

- Leave a lot of black; one focal element per column.
- Use gold only for lines, numerals and the single primary action.
- Pair big light serif numbers with tiny tracked caps.

## Don’t

- Don’t use gold for body text below 19px or for large fills.
- Don’t add gradients, glows or glossy metal effects.
- Don’t crowd: if it doesn’t fit with the spacing, cut content.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.25.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
