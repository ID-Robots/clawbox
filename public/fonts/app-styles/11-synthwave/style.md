# 11 · Synthwave

> An 80s night drive, kept tasteful: deep purple sky, a striped sunset sun, a perspective grid floor and two neon colours used sparingly.

## When it fits

Music and media players, games and game companions, party/event screens, creative toys, retro-themed personal dashboards.

Avoid for: work tools used all day, finance, health, anything serious.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Orbitron | Timer digits, wordmark, short numeric readouts only | 500, 700, 800 | SIL Open Font License 1.1 | `/fonts/app-styles/orbitron/Orbitron-wght.woff2` |
| Outfit | Headings, UI and body | 300, 400, 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/outfit/Outfit-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-display: "Orbitron", "Outfit", sans-serif`; `--font-ui: "Outfit", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 68px / 1 | 700 | 0.02em | display |
| h1 | 34px / 1.1 | 600 | -0.01em | ui |
| h2 | 14px / 1.2 | 600 | 0.16em | ui |
| body | 16px / 1.45 | 400 | 0 | ui |
| small | 14px / 1.4 | 400 | 0 | ui |
| num | 26px / 1 | 700 | 0.02em | display |

Orbitron only for digits and the wordmark (it has no curly apostrophe and gets tiring in sentences). Section titles are Outfit caps, tracked.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#150a2a` | Night sky |
| surface | `#1e1038` | Panels (solid, slightly lighter purple) |
| surface2 | `#2a1750` | Tracks, inputs |
| text | `#f7eeff` | Primary text |
| muted | `#c3acdf` | Secondary text |
| accent | `#ff4fae` | Hot pink: primary action, ring, best day |
| accent2 | `#36e2ea` | Neon cyan: bars, toggle, focus |
| onAccent | `#1a0628` | Text on pink / cyan |
| success | `#36e2ea` | Done (cyan) |
| warning | `#ffb86b` | Streak (sunset orange) |
| danger | `#ff6b6b` | Errors |
| sun-a | `#ffd36b` | decorative / lines (not used for text) |
| sun-b | `#ff4fae` | decorative / lines (not used for text) |
| sun-c | `#9b4dff` | decorative / lines (not used for text) |
| grid | `rgba(255,79,174,.55)` | decorative / lines (not used for text) |
| line | `rgba(195,172,223,.18)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#f7eeff` | bg `#150a2a` | 16.80:1 | 4.5:1 | body text | pass |
| text `#f7eeff` | surface `#1e1038` | 15.70:1 | 4.5:1 | body text on cards | pass |
| muted `#c3acdf` | bg `#150a2a` | 9.28:1 | 4.5:1 | secondary text | pass |
| muted `#c3acdf` | surface `#1e1038` | 8.67:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#1a0628` | accent `#ff4fae` | 6.34:1 | 4.5:1 | primary button label | pass |
| accent `#ff4fae` | surface `#1e1038` | 5.88:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#36e2ea` | surface `#1e1038` | 11.15:1 | 3:1 | success marks | pass |
| warning `#ffb86b` | surface `#1e1038` | 10.38:1 | 3:1 | streak / warning marks | pass |
| danger `#ff6b6b` | surface `#1e1038` | 6.38:1 | 3:1 | danger marks | pass |
| onAccent `#1a0628` | accent2 `#36e2ea` | 12.01:1 | 4.5:1 | text on cyan | pass |
| muted `#c3acdf` | surface2 `#2a1750` | 7.69:1 | 4.5:1 | placeholder in input | pass |
| accent `#ff4fae` | surface `#1e1038` | 5.88:1 | 4.5:1 | pink small text | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 8px
- `--r-md`: 12px
- `--r-lg`: 18px
- `--r-pill`: 999px

Moderate radii; panels 18px with a 1px neon edge.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 56 → `--s-1` … `--s-8`. 24px panel padding, 28px gaps; the centre column stays open so the sun and grid can breathe.

## Elevation

- `--shadow-1`: `0 0 0 1px rgba(195,172,223,.18)`
- `--shadow-pink`: `0 0 0 1px rgba(255,79,174,.6), 0 0 24px -4px rgba(255,79,174,.55)`
- `--shadow-cyan`: `0 0 0 1px rgba(54,226,234,.55), 0 0 22px -6px rgba(54,226,234,.6)`

Glow is a static box-shadow on max. three elements (primary button, timer ring, active panel). No animated glow, no blur filters.

## Motion

- `--dur-fast`: 120ms
- `--dur-base`: 220ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.2,.8,.2,1)

Snappy neon switch-on: colour/glow transitions 120–220ms. The sun and grid are static images made with CSS gradients — nothing scrolls or pulses.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: hot pink fill, dark label, pink glow, 50px pill. Secondary: transparent with 1px cyan edge and cyan label.
- **Inputs:** 50px, surface2 fill, 1px line; focus = cyan glow ring.
- **Cards:** Solid surface panels with 1px lilac line at 18%, 18px radius; title in tracked caps.
- **Lists:** Rows 56px with a 1px line, rounded square checkbox: cyan with glow when done; streak in sunset orange Orbitron digits.
- **Charts:** Cyan neon bars with soft glow tops, best day pink; Orbitron values.
- **Toggles:** Pill 54×30, on = cyan with dark knob.

## Do

- Keep neon to two colours (pink for action, cyan for data) and glow on max. three elements.
- Use the sunset gradient once (sun / wordmark).
- Keep body text in calm Outfit at normal weight.

## Don’t

- Don’t animate the grid or sun (looping animation costs the Orin and dates the look).
- Don’t set paragraphs in Orbitron.
- Don’t use chrome text effects, scanlines or VHS noise.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
