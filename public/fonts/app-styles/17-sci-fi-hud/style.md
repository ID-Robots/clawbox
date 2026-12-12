# 17 · Sci-fi HUD

> A starship console: cyan line-work on black glass, angled corners, corner brackets, tick-marked dials and monospaced readouts.

## When it fits

Robot and drone control, device telemetry, home-lab and sensor dashboards, game companions, demo screens for the box itself.

Avoid for: everyday consumer apps, long reading, older or non-technical users.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Chakra Petch | Labels, headings, UI (squared, technical) | 400, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/chakrapetch/ChakraPetch-Regular.woff2`, `/fonts/app-styles/chakrapetch/ChakraPetch-SemiBold.woff2` |
| Share Tech Mono | Readouts, timer, numbers | 400 | SIL Open Font License 1.1 | `/fonts/app-styles/sharetechmono/ShareTechMono-Regular.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Chakra Petch", system-ui, sans-serif`; `--font-mono: "Share Tech Mono", ui-monospace, monospace`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 84px / 1 | 400 | 0.02em | mono |
| h1 | 26px / 1.2 | 600 | 0.02em | ui |
| h2 | 12px / 1.2 | 600 | 0.22em | ui |
| body | 15px / 1.45 | 400 | 0.01em | ui |
| small | 13px / 1.4 | 400 | 0.04em | ui |
| read | 14px / 1.2 | 400 | 0.06em | mono |

Labels are uppercase Chakra Petch tracked 0.22em with a “//” prefix; every number is Share Tech Mono.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#03070b` | Deep space black |
| surface | `#07121a` | Panel glass (solid) |
| surface2 | `#0c1d28` | Input, track, segments off |
| text | `#d8f8ff` | Primary text |
| muted | `#7fb1bd` | Secondary readouts |
| accent | `#35e8ff` | HUD cyan: lines, ring, primary |
| onAccent | `#021219` | Text on cyan |
| success | `#5cffb1` | Nominal / done |
| warning | `#ffb547` | Streak / caution |
| danger | `#ff4d6a` | Alert |
| line | `rgba(53,232,255,.28)` | decorative / lines (not used for text) |
| line-soft | `rgba(53,232,255,.12)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#d8f8ff` | bg `#03070b` | 18.08:1 | 4.5:1 | body text | pass |
| text `#d8f8ff` | surface `#07121a` | 16.92:1 | 4.5:1 | body text on cards | pass |
| muted `#7fb1bd` | bg `#03070b` | 8.59:1 | 4.5:1 | secondary text | pass |
| muted `#7fb1bd` | surface `#07121a` | 8.04:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#021219` | accent `#35e8ff` | 12.82:1 | 4.5:1 | primary button label | pass |
| accent `#35e8ff` | surface `#07121a` | 12.73:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#5cffb1` | surface `#07121a` | 14.76:1 | 3:1 | success marks | pass |
| warning `#ffb547` | surface `#07121a` | 10.76:1 | 3:1 | streak / warning marks | pass |
| danger `#ff4d6a` | surface `#07121a` | 5.87:1 | 3:1 | danger marks | pass |
| accent `#35e8ff` | bg `#03070b` | 13.61:1 | 4.5:1 | cyan text | pass |
| warning `#ffb547` | surface `#07121a` | 10.76:1 | 4.5:1 | amber readouts | pass |
| success `#5cffb1` | surface `#07121a` | 14.76:1 | 4.5:1 | green readouts | pass |
| muted `#7fb1bd` | surface2 `#0c1d28` | 7.30:1 | 4.5:1 | placeholder | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 0
- `--r-lg`: 0
- `--r-cut`: 14px

No rounded corners. Panels and buttons have 45° cut corners (clip-path) of 14px / 10px; panels also get cyan corner brackets.

## Spacing

Scale (px): 2 · 4 · 8 · 12 · 16 · 20 · 24 · 32 → `--s-1` … `--s-8`. Fairly dense: 16–20px panel padding, 16px gaps, 40px rows; the centre dial keeps the most space.

## Elevation

- `--shadow-1`: `none`
- `--shadow-glow`: `0 0 18px rgba(53,232,255,.35)`

No drop shadows; a faint static cyan glow (text-shadow) on the timer only.

## Motion

- `--dur-fast`: 80ms
- `--dur-base`: 160ms
- `--dur-slow`: 300ms
- `--ease`: cubic-bezier(.2,.9,.1,1)

Instrument-like: segments and ticks switch on/off instantly or in 80ms, hover brightens lines in 160ms. No sweeping radar loops or flicker.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Cut-corner rectangles, 44px. Primary: cyan fill, dark label, uppercase. Secondary: transparent with 1px cyan line (drawn by an inset shadow), cyan label.
- **Inputs:** 44px, surface2 fill, “>” prompt, 1px line bottom, mono text.
- **Cards:** Panels: solid glass fill, 1px cyan line at 28%, cut top-right corner, L-shaped corner brackets, header “// TITLE” with an index code on the right.
- **Lists:** Rows 44px with an index (01), square indicator (filled green when done), name, meta, streak as “STK 012” amber readout.
- **Charts:** Segmented vertical bars (4px segments with 2px gaps), best day amber, mono values.
- **Toggles:** Two-state segmented switch [ OFF | ON ], active side filled cyan.

## Do

- Prefix labels with “//” and give panels short index codes.
- Use mono for every number and pad them (012, 05.1).
- Keep amber for warnings/streaks and green for nominal, cyan for everything else.

## Don’t

- Don’t animate scanlines, radar sweeps or glitch effects.
- Don’t round corners.
- Don’t add more glow than the timer.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.75.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
