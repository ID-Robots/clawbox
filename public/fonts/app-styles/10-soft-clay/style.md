# 10 · Soft Clay

> Friendly, touchable surfaces that look pressed out of soft clay: puffy raised cards, pressed-in wells, rounded type, and text that still passes AA.

## When it fits

Smart-home controls, kids and family apps, onboarding, simple single-purpose tools (timers, counters, remotes), consumer wellness.

Avoid for: dense lists, tables or data-heavy screens (the shadows need space).

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Nunito | Everything (rounded terminals) | 500, 600, 700, 800, 900 | SIL Open Font License 1.1 | `/fonts/app-styles/nunito/Nunito-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Nunito", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 58px / 1 | 800 | -0.02em | ui |
| h1 | 34px / 1.15 | 800 | -0.02em | ui |
| h2 | 19px / 1.25 | 800 | -0.01em | ui |
| body | 16px / 1.45 | 600 | 0 | ui |
| small | 14px / 1.4 | 600 | 0 | ui |

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#e9edf4` | Clay base (page and raised surfaces share it) |
| surface | `#eef1f7` | Raised cards (slightly lighter for lift) |
| text | `#262b40` | Primary text |
| muted | `#565d78` | Secondary text |
| accent | `#5b4ee0` | Violet clay: primary button, ring, checks |
| onAccent | `#ffffff` | Text on violet |
| success | `#1d8a5b` | Done marks (not text) |
| warning | `#c2560f` | Streak flame |
| danger | `#cc3348` | Errors |
| peach | `#ffd2bf` | Habit blob 1 |
| mint | `#c4efd9` | Habit blob 2 |
| sky | `#cfe3ff` | Habit blob 3 |
| lilac | `#e2d9ff` | Habit blob 4 |
| butter | `#fff0b8` | Habit blob 5 |
| shade | `rgba(150,163,190,.55)` | decorative / lines (not used for text) |
| light | `rgba(255,255,255,.95)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#262b40` | bg `#e9edf4` | 11.91:1 | 4.5:1 | body text | pass |
| text `#262b40` | surface `#eef1f7` | 12.36:1 | 4.5:1 | body text on cards | pass |
| muted `#565d78` | bg `#e9edf4` | 5.53:1 | 4.5:1 | secondary text | pass |
| muted `#565d78` | surface `#eef1f7` | 5.74:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#5b4ee0` | 5.82:1 | 4.5:1 | primary button label | pass |
| accent `#5b4ee0` | surface `#eef1f7` | 5.14:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#1d8a5b` | surface `#eef1f7` | 3.84:1 | 3:1 | success marks | pass |
| warning `#c2560f` | surface `#eef1f7` | 4.01:1 | 3:1 | streak / warning marks | pass |
| danger `#cc3348` | surface `#eef1f7` | 4.49:1 | 3:1 | danger marks | pass |
| text `#262b40` | peach `#ffd2bf` | 10.14:1 | 4.5:1 | text on peach | pass |
| text `#262b40` | lilac `#e2d9ff` | 10.39:1 | 4.5:1 | text on lilac | pass |
| text `#262b40` | butter `#fff0b8` | 12.26:1 | 4.5:1 | text on butter | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 14px
- `--r-md`: 20px
- `--r-lg`: 32px
- `--r-pill`: 999px

Puffy: cards 32px, rows 20px, buttons fully round.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 22 · 28 · 36 · 48 → `--s-1` … `--s-8`. 28px card padding, 28px gaps (shadows need air), rows 64px.

## Elevation

- `--shadow-raised`: `10px 10px 24px rgba(150,163,190,.55), -10px -10px 24px rgba(255,255,255,.95), inset 1px 1px 1px rgba(255,255,255,.8)`
- `--shadow-small`: `5px 5px 12px rgba(150,163,190,.5), -5px -5px 12px rgba(255,255,255,.95)`
- `--shadow-pressed`: `inset 5px 5px 10px rgba(150,163,190,.5), inset -5px -5px 10px rgba(255,255,255,.95)`
- `--shadow-accent`: `8px 8px 18px rgba(91,78,224,.35), -6px -6px 14px rgba(255,255,255,.9), inset 2px 2px 4px rgba(255,255,255,.35), inset -3px -3px 6px rgba(40,25,140,.35)`

Two-sided soft shadows (dark bottom-right, white top-left) for raised parts; the same pair inset for wells (inputs, unchecked boxes, toggle track). Coloured clay (violet) gets inner highlights so it looks moulded.

## Motion

- `--dur-fast`: 140ms
- `--dur-base`: 240ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.34,1.4,.64,1)

Squishy: pressing a button swaps raised→pressed shadow in 140ms; checkboxes pop with a small overshoot; ring eases 500ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Round-ended, 54px. Primary: violet clay with inner highlight, white label. Secondary: base clay, raised; pressed state = inset shadow.
- **Inputs:** Pressed well (inset shadow), 54px, fully round, no border.
- **Cards:** Raised clay, 32px radius, 28px padding. No borders, ever: edges come from light and shade.
- **Lists:** Each row is a small raised pill with a pastel blob on the left; checkbox is a pressed well that becomes a violet bump when done.
- **Charts:** Round-topped clay pillars in a pressed tray; best day violet.
- **Toggles:** Pressed track, raised round knob; on = violet track.

## Do

- Keep surfaces the same hue as the page; separation comes from shadow.
- Put text on solid fills and check AA (the shadows don’t help legibility).
- Use pastel blobs to tell items apart, one strong accent for actions.

## Don’t

- Don’t add borders or 1px lines.
- Don’t use clay for dense tables; it wastes space and gets muddy.
- Don’t put light grey text on the clay base: the soft look tempts it, AA forbids it.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.25.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
