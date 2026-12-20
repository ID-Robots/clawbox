# 15 · Bento

> A keynote slide you can use: a modular grid of rounded tiles, each with one idea, one big number and a tiny label.

## When it fits

Overview and home screens, personal stats, product/feature summaries, device status pages, launchers, anything that is “many small facts at a glance”.

Avoid for: long lists, editing-heavy workflows, text-heavy reading.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Figtree | Everything; 800 for big numbers, 500 for labels | 500, 600, 700, 800 | SIL Open Font License 1.1 | `/fonts/app-styles/figtree/Figtree-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Figtree", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 96px / 1 | 700 | -0.045em | ui |
| h1 | 52px / 1.02 | 700 | -0.035em | ui |
| big | 44px / 1 | 800 | -0.03em | ui |
| h2 | 15px / 1.3 | 600 | -0.01em | ui |
| body | 16px / 1.45 | 500 | -0.005em | ui |
| small | 13px / 1.4 | 500 | 0 | ui |

Big/small contrast is the whole trick: 44–96px numbers next to 13–15px labels. Tight negative tracking on anything above 40px.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#eeeef1` | Canvas between tiles |
| surface | `#ffffff` | Tiles |
| surface2 | `#f2f2f5` | Wells inside tiles, input, chart track |
| dark | `#111114` | Hero tile (timer) |
| onDark | `#f5f5f7` | Text on hero tile |
| mutedDark | `#a1a1aa` | Muted text on hero tile |
| text | `#111114` | Primary text |
| muted | `#62626b` | Labels |
| accent | `#2f62f0` | Blue: primary action, best day, toggle |
| onAccent | `#ffffff` | Text on blue |
| success | `#1f9d55` | Done |
| warning | `#e8590c` | Streak flame |
| danger | `#e5383b` | Errors |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#111114` | bg `#eeeef1` | 16.28:1 | 4.5:1 | body text | pass |
| text `#111114` | surface `#ffffff` | 18.85:1 | 4.5:1 | body text on cards | pass |
| muted `#62626b` | bg `#eeeef1` | 5.21:1 | 4.5:1 | secondary text | pass |
| muted `#62626b` | surface `#ffffff` | 6.04:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#2f62f0` | 5.09:1 | 4.5:1 | primary button label | pass |
| accent `#2f62f0` | surface `#ffffff` | 5.09:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#1f9d55` | surface `#ffffff` | 3.49:1 | 3:1 | success marks | pass |
| warning `#e8590c` | surface `#ffffff` | 3.58:1 | 3:1 | streak / warning marks | pass |
| danger `#e5383b` | surface `#ffffff` | 4.23:1 | 3:1 | danger marks | pass |
| onDark `#f5f5f7` | dark `#111114` | 17.31:1 | 4.5:1 | hero text | pass |
| mutedDark `#a1a1aa` | dark `#111114` | 7.35:1 | 4.5:1 | hero muted | pass |
| muted `#62626b` | surface2 `#f2f2f5` | 5.40:1 | 4.5:1 | placeholder | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 12px
- `--r-md`: 18px
- `--r-lg`: 28px
- `--r-pill`: 999px

Tiles 28px, inner wells 18px, controls pill. Inner radius = outer radius − padding.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 20 · 24 · 32 · 40 → `--s-1` … `--s-8`. 16px gutters between tiles, 24–28px padding inside, tiles snap to a 4-column grid.

## Elevation

- `--shadow-1`: `0 1px 2px rgba(17,17,20,.04)`
- `--shadow-2`: `0 20px 40px -20px rgba(17,17,20,.25)`

Almost flat: white tiles on a light grey canvas do the separation; only the toast lifts.

## Motion

- `--dur-fast`: 150ms
- `--dur-base`: 250ms
- `--dur-slow`: 450ms
- `--ease`: cubic-bezier(.2,.8,.2,1)

Tiles scale to 1.01 on hover in 250ms; toggles and checks 250ms; ring 450ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Pill, 52px. Primary: blue (or white on the dark tile). Secondary: translucent white on dark / surface2 on light.
- **Inputs:** Pill well (surface2), 50px, no border.
- **Cards:** Tiles: white, 28px radius, one idea each, title 15px top-left, big number, small label. Exactly one dark hero tile.
- **Lists:** Spacious rows inside a tile, 26px round checks (green when done), streak as big number on the right.
- **Charts:** Fat rounded bars in surface2 with the best day in blue, inside a small tile.
- **Toggles:** Big 64×36 switch as the tile’s main content; on = blue.

## Do

- Give every tile one job and one hero number.
- Mix tile sizes (2×2 hero, 1×2 list, 1×1 facts) on a strict grid.
- Keep one dark tile as the focal point.

## Don’t

- Don’t put two big numbers in one tile.
- Don’t use borders between tiles; use the gutter.
- Don’t break the grid with odd-sized tiles.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
