# 19 · Mono Pro

> Pure black and white developer-grade UI: hairline borders, Geist and Geist Mono, tabs and tables, zero colour — confidence through restraint.

## When it fits

Developer platforms, deployment and build dashboards, API consoles, admin panels, documentation sites, B2B SaaS settings.

Avoid for: consumer lifestyle, kids, warm or emotional products.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Geist | UI and headings | 400, 500, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/geist/Geist-wght.woff2` |
| Geist Mono | Numbers, timer, codes, table values | 400, 500 | SIL Open Font License 1.1 | `/fonts/app-styles/geistmono/GeistMono-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Geist", system-ui, sans-serif`; `--font-mono: "Geist Mono", ui-monospace, monospace`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 68px / 1 | 400 | -0.04em | mono |
| h1 | 32px / 1.2 | 600 | -0.04em | ui |
| h2 | 14px / 1.4 | 500 | 0 | ui |
| body | 14px / 1.5 | 400 | 0 | ui |
| small | 13px / 1.45 | 400 | 0 | ui |
| num | 24px / 1 | 500 | -0.02em | mono |

Tight negative tracking on headings (−0.04em). Everything numeric is Geist Mono.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#000000` | Page |
| surface | `#0a0a0a` | Cards |
| surface2 | `#1a1a1a` | Hover, inputs, tracks |
| text | `#ededed` | Primary text |
| muted | `#a1a1a1` | Secondary text |
| accent | `#ffffff` | Primary button, ring, best bar |
| onAccent | `#000000` | Text on white |
| success | `#ededed` | Done (white, no colour) |
| warning | `#a1a1a1` | Streak marks (grey) |
| danger | `#ff4f4f` | Errors only |
| line | `#262626` | decorative / lines (not used for text) |
| line-2 | `#333333` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#ededed` | bg `#000000` | 17.94:1 | 4.5:1 | body text | pass |
| text `#ededed` | surface `#0a0a0a` | 16.91:1 | 4.5:1 | body text on cards | pass |
| muted `#a1a1a1` | bg `#000000` | 8.13:1 | 4.5:1 | secondary text | pass |
| muted `#a1a1a1` | surface `#0a0a0a` | 7.66:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#000000` | accent `#ffffff` | 21.00:1 | 4.5:1 | primary button label | pass |
| accent `#ffffff` | surface `#0a0a0a` | 19.80:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#ededed` | surface `#0a0a0a` | 16.91:1 | 3:1 | success marks | pass |
| warning `#a1a1a1` | surface `#0a0a0a` | 7.66:1 | 3:1 | streak / warning marks | pass |
| danger `#ff4f4f` | surface `#0a0a0a` | 6.11:1 | 3:1 | danger marks | pass |
| muted `#a1a1a1` | surface2 `#1a1a1a` | 6.74:1 | 4.5:1 | placeholder / hover rows | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 6px
- `--r-md`: 8px
- `--r-lg`: 12px
- `--r-pill`: 999px

Small and consistent: controls 6px, cards 12px.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 48 → `--s-1` … `--s-8`. 4px grid; cards 24px padding, 16px gaps, table rows 52px.

## Elevation

- `--shadow-1`: `0 0 0 1px #262626`
- `--shadow-2`: `0 0 0 1px #333, 0 8px 30px rgba(0,0,0,.6)`

Borders, not shadows: every surface is outlined with a 1px #262626 hairline.

## Motion

- `--dur-fast`: 100ms
- `--dur-base`: 150ms
- `--dur-slow`: 300ms
- `--ease`: ease

Barely there: 100–150ms colour changes, 300ms ring. No transforms on hover.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** 36px, 6px radius, 14px medium. Primary: white fill, black label. Secondary: black with 1px hairline; hover lightens the border.
- **Inputs:** 36px, black fill, hairline, 6px radius; focus ring 2px white at 30% + white border.
- **Cards:** Black-ish surface with hairline, 12px radius, header row with title + mono meta, no shadows.
- **Lists:** A real table: header row in muted 13px, 52px rows separated by hairlines, mono values right-aligned.
- **Charts:** Thin white/grey bars with a hairline baseline and mono axis; best day solid white.
- **Toggles:** 36×20 switch; on = white track, black knob.

## Do

- Use only black, white and greys; colour is reserved for errors.
- Put numbers, IDs and durations in Geist Mono.
- Structure with tabs, breadcrumbs, tables and hairlines.

## Don’t

- Don’t add an accent colour “to make it pop”.
- Don’t use shadows or gradients for depth.
- Don’t go below 13px or use muted grey for primary text.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.5.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
