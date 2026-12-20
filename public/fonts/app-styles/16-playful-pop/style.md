# 16 · Playful Pop

> Candy-coloured and chunky: rounded heavy type, squishy 3D buttons, confetti shapes and small bouncy reactions that make ticking a box fun.

## When it fits

Kids and family apps, habit and chore trackers, learning apps, games, party planners, onboarding and rewards screens.

Avoid for: professional tools, finance, medical, anything that must feel serious.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Fredoka | Everything (chunky rounded; wdth 100–112) | 400, 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/fredoka/Fredoka-wdth-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Fredoka", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 76px / 1 | 700 | -0.01em | ui |
| h1 | 44px / 1.05 | 700 | -0.01em | ui |
| h2 | 22px / 1.2 | 600 | 0 | ui |
| body | 17px / 1.4 | 500 | 0 | ui |
| small | 14px / 1.35 | 400 | 0.01em | ui |

Fredoka at 600–700 for anything that matters, slightly widened (font-stretch 108%) for headlines.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#fff5e9` | Cream |
| surface | `#ffffff` | Cards |
| surface2 | `#fbeedd` | Wells, input, chart track |
| text | `#2b1846` | Grape ink |
| muted | `#5f4d78` | Secondary text |
| accent | `#7637e8` | Grape: primary button, timer card |
| onAccent | `#ffffff` | Text on grape |
| pink | `#ff6fae` | Candy pink |
| yellow | `#ffd23f` | Lemon |
| mint | `#38d996` | Mint |
| sky | `#46c2f0` | Sky |
| success | `#16a06a` | Done marks only (not text: done text stays grape ink) |
| warning | `#e8590c` | Streak flame |
| danger | `#e03157` | Errors |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#2b1846` | bg `#fff5e9` | 14.74:1 | 4.5:1 | body text | pass |
| text `#2b1846` | surface `#ffffff` | 15.89:1 | 4.5:1 | body text on cards | pass |
| muted `#5f4d78` | bg `#fff5e9` | 6.91:1 | 4.5:1 | secondary text | pass |
| muted `#5f4d78` | surface `#ffffff` | 7.45:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#7637e8` | 6.03:1 | 4.5:1 | primary button label | pass |
| accent `#7637e8` | surface `#ffffff` | 6.03:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#16a06a` | surface `#ffffff` | 3.35:1 | 3:1 | success marks | pass |
| warning `#e8590c` | surface `#ffffff` | 3.58:1 | 3:1 | streak / warning marks | pass |
| danger `#e03157` | surface `#ffffff` | 4.42:1 | 3:1 | danger marks | pass |
| text `#2b1846` | yellow `#ffd23f` | 11.00:1 | 4.5:1 | text on lemon | pass |
| text `#2b1846` | pink `#ff6fae` | 6.16:1 | 4.5:1 | text on pink | pass |
| text `#2b1846` | mint `#38d996` | 8.73:1 | 4.5:1 | text on mint | pass |
| text `#2b1846` | sky `#46c2f0` | 7.74:1 | 4.5:1 | text on sky | pass |
| yellow `#ffd23f` | accent `#7637e8` | 4.18:1 | 3:1 | lemon ring on grape | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 14px
- `--r-md`: 20px
- `--r-lg`: 30px
- `--r-pill`: 999px

Everything round and squishy; cards 30px, buttons pill.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 20 · 24 · 32 · 44 → `--s-1` … `--s-8`. Chunky: 24px card padding, 20px gaps, 60px rows; tap targets ≥ 48px.

## Elevation

- `--shadow-1`: `0 5px 0 rgba(43,24,70,.12)`
- `--shadow-press`: `0 6px 0 #4b1fa3`
- `--shadow-card`: `0 6px 0 rgba(43,24,70,.1), 0 18px 30px -18px rgba(43,24,70,.25)`

Solid “3D” bottom shadows (0 5–6px 0) in a darker shade of the fill, so buttons look pressable; pressing removes the shadow and moves the button down 5px.

## Motion

- `--dur-fast`: 120ms
- `--dur-base`: 260ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.34,1.56,.64,1)

Bouncy overshoot easing on hover (lift 2px, rotate −1°), on checking a habit (box pops 1→1.2→1) and on the toggle knob. One-shot only, never looping.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Pill, 56px, 3D bottom shadow. Primary: lemon on the grape card / grape elsewhere. Secondary: white with grape text and grey 3D edge.
- **Inputs:** 56px pill, surface2 well, 2px dashed grape border on focus.
- **Cards:** White, 30px radius, 3D card shadow; the timer card is grape with confetti shapes.
- **Lists:** Each habit is a candy-coloured chip (pink, lemon, mint, sky, lilac) with a big round check that pops when done: a white circle with a 3px grape-ink ring (6.16:1 on pink to 11.00:1 on lemon) and a grape-ink tick (15.89:1 on the white), never a white check on the candy (1.44:1 on lemon).
- **Charts:** Rounded candy bars, each day its own colour, best day with a crown dot.
- **Toggles:** 64×36 pill with a 2px grape-ink border, so the track stands out from the page (14.74:1 on bg, 15.89:1 on cards; mint alone is 1.82:1 on white); on = mint with a grape-ink knob that bounces across (8.73:1), off = surface2 with the same knob on the left (13.90:1).

## Do

- Give every item its own candy colour; keep text dark grape on them for AA.
- Make buttons look pressable with 3D bottom shadows.
- Use bounce only as a reaction to the user (tap, check, toggle).

## Don’t

- Don’t loop animations or add idle wiggles.
- Don’t put white text on lemon or mint (fails AA).
- Don’t use emoji as icons (fonts differ per device and break offline).

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 2.5.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
