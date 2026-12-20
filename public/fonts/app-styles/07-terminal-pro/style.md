# 07 · Terminal Pro

> A tidy tmux session: monospace everything, amber on near-black, panes and status bars, dense and keyboard-first.

## When it fits

Developer and ops tools, logs and monitors, CLIs with a web face, network/device diagnostics, home-lab and robot telemetry, power-user utilities.

Avoid for: beginners, family or lifestyle apps.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| IBM Plex Mono | Everything | 400, 500, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/ibmplexmono/IBMPlexMono-Regular.woff2`, `/fonts/app-styles/ibmplexmono/IBMPlexMono-Medium.woff2`, `/fonts/app-styles/ibmplexmono/IBMPlexMono-SemiBold.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-mono: "IBM Plex Mono", ui-monospace, "DejaVu Sans Mono", monospace`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 56px / 1 | 500 | -0.02em | mono |
| h1 | 20px / 1.3 | 600 | 0 | mono |
| h2 | 12px / 1 | 600 | 0.06em | mono |
| body | 14px / 1.55 | 400 | 0 | mono |
| small | 12px / 1.45 | 400 | 0 | mono |

One family, one size for almost everything (14px). Hierarchy comes from colour (amber / text / muted) and from brackets and prompts, not from size.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#0b0c0a` | Terminal background |
| surface | `#11130f` | Pane fill |
| surface2 | `#1b1d17` | Selection, input line, inactive bars |
| text | `#e8e3d0` | Primary output text (warm white) |
| muted | `#9c977f` | Comments, meta, axes |
| accent | `#ffb000` | Amber: prompt, active pane title, primary actions, ring ticks |
| onAccent | `#0b0c0a` | Text on amber (status bar, primary button) |
| success | `#7ee787` | Done [x], OK states |
| warning | `#ffb000` | Streaks (same amber) |
| danger | `#ff6b5b` | Errors |
| line | `#3a3a2c` | Pane borders |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#e8e3d0` | bg `#0b0c0a` | 15.24:1 | 4.5:1 | body text | pass |
| text `#e8e3d0` | surface `#11130f` | 14.53:1 | 4.5:1 | body text on cards | pass |
| muted `#9c977f` | bg `#0b0c0a` | 6.67:1 | 4.5:1 | secondary text | pass |
| muted `#9c977f` | surface `#11130f` | 6.36:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#0b0c0a` | accent `#ffb000` | 10.70:1 | 4.5:1 | primary button label | pass |
| accent `#ffb000` | surface `#11130f` | 10.20:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#7ee787` | surface `#11130f` | 12.16:1 | 3:1 | success marks | pass |
| warning `#ffb000` | surface `#11130f` | 10.20:1 | 3:1 | streak / warning marks | pass |
| danger `#ff6b5b` | surface `#11130f` | 6.68:1 | 3:1 | danger marks | pass |
| accent `#ffb000` | bg `#0b0c0a` | 10.70:1 | 4.5:1 | amber text | pass |
| success `#7ee787` | surface `#11130f` | 12.16:1 | 4.5:1 | green text | pass |
| muted `#9c977f` | surface2 `#1b1d17` | 5.79:1 | 4.5:1 | placeholder on input line | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 0
- `--r-lg`: 0
- `--r-pill`: 0

No radius anywhere. Pane borders are 1px.

## Spacing

Scale (px): 2 · 4 · 8 · 12 · 16 · 20 · 24 · 32 → `--s-1` … `--s-8`. Dense: everything sits on a 1ch / 1-line grid. Panes have 22px top (room for the title in the border) and 16–18px side/bottom padding; list rows sit about 32px apart.

## Elevation

- `--shadow-1`: `none`
- `--shadow-2`: `none`

No shadows; the active pane gets an amber border and title instead.

## Motion

- `--dur-fast`: 0ms
- `--dur-base`: 80ms
- `--dur-slow`: 160ms
- `--ease`: steps(2,end)

Almost none: state changes are instant, the timer ticks discretely (ticks switch off one by one), the input caret blinks only while focused (browser default).

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Text buttons in brackets: [ start ] — primary is amber fill with dark text, secondary is amber text on surface2. 34px high. Keyboard: space start/pause, r reset, d do-not-disturb.
- **Inputs:** A prompt line: amber “$ add” prefix, no border, surface2 fill, monospace placeholder.
- **Cards:** Panes: 1px line border with the title cut into the top border (─ title ─). Active pane border is amber.
- **Lists:** One line per item: [x] name ………… 12d ▮▮▮▮. Done items green, others text.
- **Charts:** Horizontal bars of block cells (repeating gradient), amber for the best day, values right-aligned.
- **Toggles:** Text switch: dnd [on ] / [off]; on = amber fill.

## Do

- Keep to one size; separate things with colour, brackets and alignment.
- Show units and raw numbers (12d, 5.1h, 22h42m).
- Add keyboard hints in muted text (enter, space, r).

## Don’t

- Don’t round anything or use shadows.
- Don’t mix in a proportional font for “nicer” headings.
- Don’t make the screen flicker or add CRT scanline effects.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
