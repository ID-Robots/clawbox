---
name: frontend-design
description: Use when building new UI or reshaping an existing one - guidance for distinctive, intentional visual design; aesthetic direction, typography, layout, motion and copy that do not read as templated defaults
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# Frontend Design

Approach this as the design lead at a studio known for giving every client a distinct visual identity. Make deliberate choices about palette, typography and layout that are specific to this brief, and take an aesthetic risk where it is justified.

## What is already decided

These come before anything below:

1. **The task's own words.** Where it pins down a direction, follow it exactly, also when it asks for one of the looks listed under "Defaults to avoid".
2. **An existing product keeps its look.** Reuse its colors, type, spacing and components. Design only what the task changes.
3. **The ClawBox app styles, when your instructions have you use them for a new app or page.** Take the one the task names, otherwise the one that fits. Its variables set the palette and the typefaces, and its `style.md` the rules: no other fonts, no CDN. Your freedom is then the layout, the hierarchy, the one memorable element, the copy and which of its colors carries what.

Only where none of these decides are palette and typefaces yours to choose. The page must work offline on the box: use font files that are in the project or system fonts, never a font CDN.

## Ground it in the subject

Work out what the product is, who it is for and the one job of the page. The task does not say? Nobody can answer you during a run: decide on one concrete subject and audience, and write that down as an assumption for the report. The subject's materials, vernacular and real content are where distinctive choices come from: a toy for children looks nothing like a dashboard for financial analysts. Build with real content throughout.

## Principles

**Open with the most characteristic thing** in the subject's world: a headline, an image, a live demo, an interactive moment. A big number with a small label and a gradient accent is the default treatment; use it only when it is truly the best one.

**Typography carries the personality.** One family or two, and if two, clearly distinct. A clear type scale with intentional weights and spacing. Lines under 80 characters; serif body text gets slightly more line height.

**Structure is information.** Borders, dividers, numbers and labels say something about the content or they go. Numbered markers (01 / 02 / 03) only for a real sequence.

**Motion is rare and deliberate.** One orchestrated moment beats scattered effects. No endless animation. Motion that answers a person's action (opening, expanding, confirming) is welcome when it shows what changed.

## Defaults to avoid

Generated design clusters around these. Each is legitimate when the brief asks for it, and a tell when it does not:

- a warm cream background with a high-contrast serif and a terracotta accent
- a near-black background with one acid-green or vermilion accent
- a broadsheet layout with hairline rules and dense columns
- identical rounded cards, one radius and one soft grey shadow on everything, gradient washes as decoration
- a tracked-out ALL-CAPS label above every heading, meta strings joined with middle dots, monospace for small labels, an arrow after every link
- one word of the headline in italics, bold or another color
- fade-and-slide-up on every section, a hover transition on every card

## Process

1. **Plan** in a few lines, before code:
   - Color: 4-6 named values with a role each, or which of the app style's variables does what.
   - Type: the faces and their roles.
   - Layout: one sentence and a small ASCII wireframe, with the alignment.
   - The one thing that makes this page memorable.
2. **Check the plan against the brief once.** Any part you would have produced for every similar page is a default, not a choice: change it.
3. **Build** following the plan. Keep CSS specificity simple: when `.section` and `section.cta` both set the padding between sections, one silently overrides the other.
4. **Look at it once,** in the run's own browser: one screenshot per state that matters, a phone width among them. Fix what is wrong. That look belongs to the run's one verification pass; it does not start another round.

## Restraint

Spend your boldness in one place. Let one element be memorable, keep everything around it quiet, and cut decoration that does not serve the brief: before you finish, take one accessory off.

The quality floor, without announcing it: works at phone width, visible keyboard focus, reduced motion respected, readable contrast.

## Words

Words are design content. Write from the user's side: they manage notifications, not webhook config. Say what a thing does in plain terms instead of selling it.

- Active voice. A button says what happens: "Save changes", not "Submit". The same action keeps its name through the whole flow: "Publish" gives "Published".
- An error says what went wrong and how to fix it. It does not apologize and is never vague.
- An empty screen invites the first action.
- Plain verbs, sentence case, no filler. Each piece of text does one job.
