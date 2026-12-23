# 04 · Editorial Serif

> A well-set weekend magazine: warm paper, confident serif headlines, column rules and small-caps labels; reading, not operating.

## When it fits

Journals, reading lists, recipes, newsletters, personal blogs, reports and summaries, writing tools, anything text-first that should feel considered.

Avoid for: dense real-time controls or data-heavy monitoring.

## Fonts

| Family | Role | Weights used | Licence | File(s) |
|---|---|---|---|---|
| Newsreader | Headlines, body, numerals (optical sizes) | 400, 500, 600 + italic 400 | SIL Open Font License 1.1 | `/fonts/app-styles/newsreader/Newsreader-opsz-wght.woff2`, `/fonts/app-styles/newsreader/Newsreader-Italic-opsz-wght.woff2` |
| Libre Franklin | Small-caps labels, buttons, meta | 500, 600, 700 | SIL Open Font License 1.1 | `/fonts/app-styles/librefranklin/LibreFranklin-wght.woff2` |

The box serves these files itself at `/fonts/app-styles/…` (in the repository: `public/fonts/app-styles/`), so they work offline and inside a sandboxed app; the `@font-face` rules are at the top of this style's `tokens.css`. Sources and licences: `public/fonts/app-styles/SOURCES.md`.

Font stacks: `--font-serif: "Newsreader", Georgia, serif`; `--font-sans: "Libre Franklin", "Helvetica Neue", sans-serif`.

## Type scale

| Role | Size / line height | Weight | Tracking | Font |
|---|---|---|---|---|
| mast | 92px / .9 | 500 | -0.03em | serif |
| display | 96px / .9 | 400 | -0.03em | serif |
| h1 | 66px / 1 | 500 | -0.025em | serif |
| h2 | 24px / 1.15 | 500 | -0.01em | serif |
| body | 18px / 1.5 | 400 | 0 | serif |
| small | 15px / 1.45 | 400 | 0 | serif |
| label | 11px / 1.2 | 700 | 0.16em | sans |

Newsreader’s optical size axis does the work: big headlines use the display cut automatically (font-optical-sizing: auto). Labels are Libre Franklin caps, tracked 0.16em.

## Palette

| Role | Hex | Use |
|---|---|---|
| bg | `#f4eee3` | Warm paper |
| surface | `#f4eee3` | No cards: columns sit on the paper |
| surface2 | `#ebe2d2` | Chart track, input fill, quiet panels |
| text | `#221c15` | Ink |
| muted | `#66594a` | Decks, captions, meta |
| accent | `#8f2a1a` | Oxblood: primary button, best day, drop cap, done boxes |
| onAccent | `#fbf6ee` | Text on oxblood |
| success | `#3f6b3a` | Done state in text |
| warning | `#a8571a` | Streak mark |
| danger | `#a3261c` | Errors |
| rule | `#221c15` | decorative / lines (not used for text) |
| hair | `#d3c6b1` | decorative / lines (not used for text) |

### Contrast (WCAG 2.x, checked by script)

| Foreground | Background | Ratio | Needed | Use | Result |
|---|---|---|---|---|---|
| text `#221c15` | bg `#f4eee3` | 14.61:1 | 4.5:1 | body text | pass |
| text `#221c15` | surface `#f4eee3` | 14.61:1 | 4.5:1 | body text on cards | pass |
| muted `#66594a` | bg `#f4eee3` | 5.88:1 | 4.5:1 | secondary text | pass |
| muted `#66594a` | surface `#f4eee3` | 5.88:1 | 4.5:1 | secondary text on cards | pass |
| onAccent `#fbf6ee` | accent `#8f2a1a` | 7.76:1 | 4.5:1 | primary button label | pass |
| accent `#8f2a1a` | surface `#f4eee3` | 7.23:1 | 3:1 | accent UI (ring, toggle, focus) | pass |
| success `#3f6b3a` | surface `#f4eee3` | 5.39:1 | 3:1 | success marks | pass |
| warning `#a8571a` | surface `#f4eee3` | 4.50:1 | 3:1 | streak / warning marks | pass |
| danger `#a3261c` | surface `#f4eee3` | 6.38:1 | 3:1 | danger marks | pass |
| accent `#8f2a1a` | bg `#f4eee3` | 7.23:1 | 4.5:1 | oxblood small text | pass |
| muted `#66594a` | surface2 `#ebe2d2` | 5.28:1 | 4.5:1 | placeholder in input | pass |

4.5:1 = AA for body text; 3:1 = AA for large text and non-text UI (WCAG 1.4.11).

## Radius

- `--r-sm`: 0
- `--r-md`: 2px
- `--r-lg`: 2px
- `--r-pill`: 999px

Print has no rounded corners; 2px only to soften buttons. The ring is the only circle.

## Spacing

Scale (px): 4 · 8 · 12 · 16 · 24 · 32 · 48 · 64 → `--s-1` … `--s-8`. Magazine rhythm: 48px column gutters with a hairline rule in the middle, 24px between stories, baseline-ish 8px steps.

## Elevation

- `--shadow-1`: `none`
- `--shadow-2`: `0 18px 40px -18px rgba(60,40,20,.35)`

Flat. Only the toast lifts off the page.

## Motion

- `--dur-fast`: 140ms
- `--dur-base`: 220ms
- `--dur-slow`: 500ms
- `--ease`: cubic-bezier(.3,.7,.2,1)

Unhurried: underline grows on hover (220ms), checkbox ink fills in 220ms, ring eases over 500ms.

No endless animation. Everything is switched off under `prefers-reduced-motion: reduce`.

## Components

- **Buttons:** Primary: oxblood rectangle, cream Libre Franklin caps label, 46px. Secondary: text button with a 1px ink underline, caps label.
- **Inputs:** Underlined field on paper: 1px ink bottom rule, serif italic placeholder.
- **Cards:** None. Stories are separated by a double rule (1px + 3px) at the top and vertical hairline column rules.
- **Lists:** Numbered serif list (1–5), 1px hairline between items, square 18px checkbox; done = oxblood fill and struck-through title in muted.
- **Charts:** Slim ink bars like a printed figure, best day in oxblood, caption in italic under it (“Fig. 1”).
- **Toggles:** Small 40×22 track, ink outline; on = ink fill with paper knob.

## Do

- Lead with a real headline and an italic deck; let text be the interface.
- Use small-caps sans labels above every story, tracked wide.
- Separate with rules and whitespace, never with boxes.

## Don’t

- Don’t use rounded cards, shadows or pill buttons.
- Don’t set long text in the sans; the serif is the body face.
- Don’t justify text in narrow columns (rivers).

## Icons

Line icons in the Lucide manner, drawn inline as SVG, stroke width 1.5.

## Performance notes (Jetson Orin Nano)

No WebGL or canvas, no `backdrop-filter`, no looping animation; shadows are static.
