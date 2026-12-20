# 02 · Midnight Glass

> Deep navy night with one sheet of frosted glass floating over soft blue-violet light; quiet, premium, a little cinematic.

## When it fits

Personal dashboards, media and music apps, wellness and sleep tools, smart-home and ambient displays, anything shown in the evening or on a wall screen.

Avoid for: dense data tables and forms; the glass needs room around it.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Plus Jakarta Sans | Everything (light for the timer, semibold for UI) | 300, 400, 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/plusjakartasans/PlusJakartaSans-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Plus Jakarta Sans", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 96px / 1 | 200 | -0.04em | ui |
| h1 | 40px / 1.1 | 300 | -0.03em | ui |
| h2 | 16px / 1.3 | 600 | -0.01em | ui |
| body | 15px / 1.5 | 400 | 0 | ui |
| small | 13px / 1.45 | 400 | 0 | ui |
| label | 12px / 1.2 | 600 | 0.12em | ui |

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#070b1c` | Night background (with two static radial glows) |
| surface | `#10162b` | Card fill (rgba(255,255,255,.045) over bg, effective colour) |
| glass | `#1a2140` | Frosted hero panel, effective colour over the glow |
| text | `#eef1ff` | Primary text |
| muted | `#a4acd0` | Secondary text |
| accent | `#9aa8ff` | Periwinkle: ring, primary button start, focus |
| accent2 | `#6fe3ff` | Cyan: gradient end, today bar |
| onAccent | `#0a0f26` | Label on the gradient button |
| success | `#62e6b4` | Done habits |
| warning | `#ffcf7a` | Streak mark |
| danger | `#ff8aa1` | Errors |
| line | `rgba(255,255,255,.09)` | decorative / lines (not used for text) |
| line-strong | `rgba(255,255,255,.16)` | decorative / lines (not used for text) |
| glow-a | `rgba(108,92,255,.38)` | decorative / lines (not used for text) |
| glow-b | `rgba(40,170,255,.22)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#eef1ff` | bg `#070b1c` | 17.38:1 | 4.5:1 | body text | pass |
| text `#eef1ff` | surface `#10162b` | 15.93:1 | 4.5:1 | body text on cards | pass |
| muted `#a4acd0` | bg `#070b1c` | 8.75:1 | 4.5:1 | secondary text | pass |
| muted `#a4acd0` | surface `#10162b` | 8.01:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#0a0f26` | accent `#9aa8ff` | 8.49:1 | 4.5:1 | primary button label | pass |
| accent `#9aa8ff` | surface `#10162b` | 8.04:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#62e6b4` | surface `#10162b` | 11.52:1 | 3:1 | success marks | pass |
| warning `#ffcf7a` | surface `#10162b` | 12.34:1 | 3:1 | streak / warning marks | pass |
| danger `#ff8aa1` | surface `#10162b` | 8.02:1 | 3:1 | danger marks | pass |
| text `#eef1ff` | glass `#1a2140` | 13.97:1 | 4.5:1 | text on glass | pass |
| muted `#a4acd0` | glass `#1a2140` | 7.03:1 | 4.5:1 | muted text on glass | pass |
| onAccent `#0a0f26` | accent2 `#6fe3ff` | 12.72:1 | 4.5:1 | button label at gradient end | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 10px
- `--r-md`: 16px
- `--r-lg`: 28px
- `--r-pill`: 999px

Big soft radii: glass panel 28px, cards 24px, controls pill-shaped.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 40 · 56 → `--s-1` … `--s-8`. Airy: 32px card padding, 24px gaps, rows 52px.

## Elevation

- `--shadow-1`: `0 1px 0 rgba(255,255,255,.08) inset`
- `--shadow-2`: `0 30px 80px -20px rgba(0,0,0,.7), 0 1px 0 rgba(255,255,255,.12) inset`
- `--shadow-glow`: `0 10px 30px -8px rgba(130,140,255,.6)`

One floating layer (the glass hero) with a long soft shadow; other cards are flat translucent fills with a 1px top highlight.

## Motion

- `--dur-fast`: 160ms
- `--dur-base`: 260ms
- `--dur-slow`: 600ms
- `--ease`: cubic-bezier(.22,1,.36,1)

Slow and smooth: ring 600ms per tick, toggle and checkbox 260ms, hover brightens borders in 160ms. Nothing pulses.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: pill, periwinkle→cyan gradient, dark label, soft glow. Secondary: pill, transparent with 1px white/16% border. 48px high.
- **Inputs:** Pill, translucent fill rgba(255,255,255,.06), 1px line; focus = accent border + glow.
- **Cards:** Translucent fill (no blur), 1px white/9% border, 24px radius. Only the hero panel is frosted (backdrop-filter: blur(24px)).
- **Lists:** Rows 52px, round 22px checkboxes; checked = gradient fill. Streak shown as a small warm dot + number.
- **Charts:** Thin 10px rounded bars on a faint track, gradient for the best day, cyan for today.
- **Toggles:** 52×30 pill; on = gradient track with white knob.

## Do

- Use exactly one frosted panel; everything else stays flat translucent.
- Let light come from two static radial glows behind the content, not from coloured cards.
- Use the light 200–300 weights for big numbers and greetings.

## Don’t

- Don’t stack blurred layers or animate the blur (Orin Nano GPU cost).
- Don’t put muted text on the brightest part of the glow without checking contrast.
- Don’t use pure white surfaces or hard black shadows.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.75.

## Performance notes (Jetson Orin Nano)

Exactly one `backdrop-filter` (the hero panel). Glows are two static radial gradients on the body, no animation.
