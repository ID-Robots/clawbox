# 09 · Aurora

> Precise dark product UI lit by a faint aurora: hairline borders, 13–14px type, keyboard hints and one gradient of light at the top.

## When it fits

Productivity and project tools, issue/task trackers, AI assistants, settings-heavy apps, developer dashboards for a wider audience.

Avoid for: kids, hospitality or anything that should feel warm and tactile.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Inter | Everything (opsz axis: display cut for big numbers) | 400, 500, 600 | SIL Open Font License 1.1 | `/fonts/app-styles/inter/Inter-opsz-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-ui: "Inter", system-ui, sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| display | 64px / 1 | 500 | -0.04em | ui |
| h1 | 26px / 1.2 | 600 | -0.025em | ui |
| h2 | 13px / 1.3 | 500 | -0.005em | ui |
| body | 14px / 1.5 | 400 | -0.006em | ui |
| small | 12px / 1.4 | 400 | 0 | ui |

Small and exact: 14px body, 13px headers, 12px meta. Big numbers use Inter’s display optical size with tight tracking.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#08090b` | App background |
| surface | `#101114` | Panels |
| surface2 | `#17181c` | Hover, inputs, kbd |
| text | `#f7f8f8` | Primary text |
| muted | `#8b9099` | Secondary text, icons |
| accent | `#5e6ad2` | Indigo: primary button, focus, selection |
| accent2 | `#4fd1c5` | Aurora teal: gradient end, today |
| onAccent | `#ffffff` | Text on indigo |
| success | `#4cc38a` | Done |
| warning | `#f2a64a` | Streak |
| danger | `#eb5757` | Errors |
| line | `rgba(255,255,255,.075)` | decorative / lines (not used for text) |
| line-strong | `rgba(255,255,255,.12)` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#f7f8f8` | bg `#08090b` | 18.72:1 | 4.5:1 | body text | pass |
| text `#f7f8f8` | surface `#101114` | 17.74:1 | 4.5:1 | body text on cards | pass |
| muted `#8b9099` | bg `#08090b` | 6.21:1 | 4.5:1 | secondary text | pass |
| muted `#8b9099` | surface `#101114` | 5.89:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#ffffff` | accent `#5e6ad2` | 4.70:1 | 4.5:1 | primary button label | pass |
| accent `#5e6ad2` | surface `#101114` | 4.02:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#4cc38a` | surface `#101114` | 8.52:1 | 3:1 | success marks | pass |
| warning `#f2a64a` | surface `#101114` | 9.29:1 | 3:1 | streak / warning marks | pass |
| danger `#eb5757` | surface `#101114` | 5.42:1 | 3:1 | danger marks | pass |
| muted `#8b9099` | surface2 `#17181c` | 5.53:1 | 4.5:1 | placeholder in input | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 5px
- `--r-md`: 8px
- `--r-lg`: 12px
- `--r-pill`: 999px

Small, consistent radii: controls 6–8px, panels 12px.

## Spacing

Scale (px): 2 · 4 · 8 · 12 · 16 · 20 · 24 · 32 → `--s-1` … `--s-8`. Compact 4px grid: 36px list rows, 16–20px panel padding, 12px gaps between panels.

## Elevation

- `--shadow-1`: `0 0 0 1px rgba(255,255,255,.075)`
- `--shadow-2`: `0 0 0 1px rgba(255,255,255,.1), 0 16px 48px -12px rgba(0,0,0,.8)`

Borders are 1px white at 7.5%, drawn as box-shadow; only popovers/toasts get a real shadow.

## Motion

- `--dur-fast`: 100ms
- `--dur-base`: 160ms
- `--dur-slow`: 300ms
- `--ease`: cubic-bezier(.25,.1,.25,1)

Fast and precise: hover backgrounds 100ms, toggles 160ms, ring 300ms. No decorative motion; the aurora is a static gradient.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** 32px high, 8px radius, 13px medium. Primary: indigo fill with a 1px lighter top edge. Secondary: surface2 with hairline. Keyboard hint (kbd) inside on the right.
- **Inputs:** Command-bar style: 36px, surface2, hairline, leading icon; focus = indigo ring 2px at 40%.
- **Cards:** Panels: surface fill, hairline, 12px radius, header row 44px with title + meta, divided from content by a hairline.
- **Lists:** 36px rows like issues: status circle (dashed when open, filled when done), title, meta in muted, streak right-aligned; hover = surface2.
- **Charts:** Narrow bars with an indigo→teal gradient on the best day, others white at 12%; axis labels 12px muted.
- **Toggles:** 32×18 compact switch; on = indigo.

## Do

- Keep type small and aligned; use weight 500 instead of bigger sizes.
- Show keyboard shortcuts next to actions.
- Keep the aurora behind the header only, at low opacity.

## Don’t

- Don’t use the gradient on surfaces or text blocks.
- Don’t mix radii or border colours.
- Don’t use pure black #000 or pure white panels.

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.75.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
