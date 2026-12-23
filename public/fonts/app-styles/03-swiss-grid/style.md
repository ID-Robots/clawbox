# 03 · Swiss Grid

> International Typographic Style: white paper, black type, one red, a strict 12-column grid and numbers big enough to read across the room.

## When it fits

Timers, clocks, counters, scoreboards, KPI and status boards, transit/info displays, anything where one number is the hero; also documentation-like tools.

Avoid for: playful consumer apps or content that needs many colours to separate categories.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Inter Tight | Everything; 800 for numerals, 500 for text | 400, 500, 600, 700, 800 | SIL Open Font License 1.1 | `/fonts/app-styles/intertight/InterTight-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Inter Tight", "Helvetica Neue", Arial, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 248px / .8 | 800 | -0.055em | ui |
| h1 | 44px / 1 | 700 | -0.035em | ui |
| h2 | 13px / 1.2 | 700 | 0 | ui |
| body | 16px / 1.35 | 500 | -0.005em | ui |
| small | 13px / 1.35 | 500 | 0 | ui |
| num | 40px / 1 | 800 | -0.04em | ui |

Two sizes do most of the work: 248px for the hero number and 16px for everything else; 44px and 40px numerals bridge them. All type is flush left, ragged right.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#ffffff` | Paper |
| surface | `#ffffff` | Same as paper: no cards, only rules |
| surface2 | `#f2f2f2` | Chart track, input fill |
| text | `#000000` | Type, rules, primary bars |
| muted | `#5c5c5c` | Secondary text, labels |
| accent | `#e1251b` | Swiss red: primary button, best day, ring, one highlight per view |
| onAccent | `#ffffff` | Text on red |
| success | `#000000` | Done = solid black box (no green) |
| warning | `#e1251b` | Streak square |
| danger | `#e1251b` | Errors (red, with text) |
| rule | `#000000` | decorative / lines (not used for text) |
| hair | `#d6d6d6` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#000000` | bg `#ffffff` | 21.00:1 | 4.5:1 | body text | pass |
| text `#000000` | surface `#ffffff` | 21.00:1 | 4.5:1 | body text on cards | pass |
| muted `#5c5c5c` | bg `#ffffff` | 6.69:1 | 4.5:1 | secondary text | pass |
| muted `#5c5c5c` | surface `#ffffff` | 6.69:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#e1251b` | 4.69:1 | 4.5:1 | primary button label | pass |
| accent `#e1251b` | surface `#ffffff` | 4.69:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#000000` | surface `#ffffff` | 21.00:1 | 3:1 | success marks | pass |
| warning `#e1251b` | surface `#ffffff` | 4.69:1 | 3:1 | streak / warning marks | pass |
| danger `#e1251b` | surface `#ffffff` | 4.69:1 | 3:1 | danger marks | pass |
| accent `#e1251b` | bg `#ffffff` | 4.69:1 | 4.5:1 | red used for small text | pass |
| muted `#5c5c5c` | surface2 `#f2f2f2` | 5.97:1 | 4.5:1 | placeholder in input | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 0
- `--r-lg`: 0
- `--r-pill`: 999px

Square everything. The only round things are the timer ring and the toggle.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 64 → `--s-1` … `--s-8`. 12 columns, 24px gutters, 40px outer margins. Every edge aligns to a column; vertical rhythm in 8px steps.

## Elevation

- `--shadow-1`: `none`
- `--shadow-2`: `none`

No shadows. Hierarchy comes from size, weight and 1px / 2px black rules.

## Motion

- `--dur-fast`: 100ms
- `--dur-base`: 160ms
- `--dur-slow`: 300ms
- `--ease`: cubic-bezier(.4,0,.2,1)

Minimal and mechanical: colour swaps in 100ms, toggle slides in 160ms, ring steps linearly. No bounces, no fades longer than 160ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Rectangles, 48px high. Primary: red fill, white label. Secondary: 2px black border, black label; hover inverts.
- **Inputs:** No box: a 2px black bottom rule, 48px high; placeholder muted; focus turns the rule red.
- **Cards:** None. Sections are separated by a 2px black top rule and a numbered label (01, 02 …).
- **Lists:** Table rows with 1px hairlines, index numbers in muted, square 20px checkboxes (black when done), streak as big right-aligned numerals with a small red square.
- **Charts:** Black bars on a baseline, the best day in red, values above in bold tabular numerals, no grid lines.
- **Toggles:** Rectangular track 48×24, black when on, square knob.

## Do

- Make one number huge and let it carry the page.
- Align every edge to the 12-column grid; use rules instead of boxes.
- Use red once per view, for the one thing that matters.

## Don’t

- Don’t round corners or add shadows.
- Don’t centre text; flush left only.
- Don’t introduce a second accent colour or tints of red.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.25.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
