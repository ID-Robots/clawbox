---
name: theme-factory
description: Use when a deck, document, report or page should get a named theme or a consistent set of colors and fonts - 10 ready themes, or a new one made for the brief
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# Theme Factory

Ten themes, each a palette with a role per color and a font pairing. Choose one, apply it everywhere, keep it readable.

## First: is a theme yours to set?

- The project has its own look, or a brand: keep it, unless the task asks for a theme.
- Your instructions have you use the ClawBox app styles (a new app, site, page or dashboard): the app style, named by the task or chosen by you, sets the colors and fonts. A theme from here replaces it only when the task asks for a theme.
- Slides, documents, reports and other files with no look of their own: apply a theme, also when the task does not name one.

## Choosing

The task names a theme: use it. Otherwise pick the one whose "for" fits the subject and audience best. Nobody can answer you during a run, so do not stop to ask: say in the report which theme you chose, why, and name one alternative.

## The themes

| Theme | Colors | Headers / body | For |
|---|---|---|---|
| **Ocean Depths** - professional, calm | Deep Navy `#1a2332` background, Teal `#2d8b8b` accent, Seafoam `#a8dadc` second accent, Cream `#f1faee` text and light background | DejaVu Sans Bold / DejaVu Sans | corporate, financial reports, consulting |
| **Sunset Boulevard** - warm, energetic | Burnt Orange `#e76f51` accent, Coral `#f4a261` second accent, Warm Sand `#e9c46a` highlights, Deep Teal `#264653` dark contrast and text | DejaVu Serif Bold / DejaVu Sans | creative pitches, marketing, events |
| **Forest Canopy** - natural, grounded | Forest Green `#2d4a2b` primary, Sage `#7d8471` muted accent, Olive `#a4ac86` light accent, Ivory `#faf9f6` background and text | FreeSerif Bold / FreeSans | environment, sustainability, wellness |
| **Modern Minimalist** - clean, grayscale | Charcoal `#36454f` primary, Slate Gray `#708090` accent, Light Gray `#d3d3d3` dividers, White `#ffffff` background | DejaVu Sans Bold / DejaVu Sans | tech, architecture, data, proposals |
| **Golden Hour** - rich, autumnal | Mustard `#f4a900` accent, Terracotta `#c1666b` second, Warm Beige `#d4b896` background, Chocolate `#4a403a` text | FreeSans Bold / FreeSans | restaurants, hospitality, artisan products |
| **Arctic Frost** - cool, precise | Ice Blue `#d4e4f7` light background, Steel Blue `#4a6fa5` accent, Silver `#c0c0c0` details, Crisp White `#fafafa` background | DejaVu Sans Bold / DejaVu Sans | healthcare, clean tech, pharma |
| **Desert Rose** - soft, sophisticated | Dusty Rose `#d4a5a5` primary, Clay `#b87d6d` accent, Sand `#e8d5c4` background, Deep Burgundy `#5d2e46` dark contrast | FreeSans Bold / FreeSans | fashion, beauty, interiors |
| **Tech Innovation** - bold, high contrast | Electric Blue `#0066ff` accent, Neon Cyan `#00ffff` highlight, Dark Gray `#1e1e1e` background, White `#ffffff` text | DejaVu Sans Bold / DejaVu Sans | startups, software launches, AI |
| **Botanical Garden** - fresh, organic | Fern Green `#4a7c59` primary, Marigold `#f9a620` accent, Terracotta `#b7472a` warm tone, Cream `#f5f3ed` background | DejaVu Serif Bold / DejaVu Sans | food, gardens, natural products |
| **Midnight Galaxy** - dramatic, deep | Deep Purple `#2b1e3e` base, Cosmic Blue `#4a4e8f` mid-tone, Lavender `#a490c2` accent, Silver `#e6e6fa` text | FreeSans Bold / FreeSans | entertainment, gaming, nightlife |

## Applying it

1. **Put it in one place:** CSS variables, the deck's master, the document's styles. Never scatter hex values.
2. **Give each color its role** from the table: background, text, accent. One accent leads; the others support it.
3. **Check contrast** for every text and background pair you use: at least 4.5:1 for body text, 3:1 for large text. A palette holds light and mid tones that do not work together; the palette's darkest color on its lightest is the safe pair for text. Fails? Use a darker or lighter shade of the same color and say so.
4. **Fonts:** the DejaVu and Free families are usual on Linux, not everywhere. Check with `fc-list`, and always give a fallback (`"DejaVu Sans", Verdana, sans-serif`; `"FreeSans", Arial, sans-serif`; `"DejaVu Serif", "FreeSerif", Georgia, serif`). A file that will travel to another computer needs the fallback most. Install no fonts and load none from a CDN.
5. **Be consistent:** the same heading, body, accent and spacing on every slide or section. No color from outside the theme.

## A theme of your own

None of the ten fits? Make one from the brief in the same shape: a name that describes it, four colors with roles (a dark, a light, an accent, a supporting tone), a header and a body font, and what it is for. Check its contrast, then apply it as above. Put it in the report so the owner can ask for a change.
