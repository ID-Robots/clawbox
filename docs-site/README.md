# ClawBox Docs

Public documentation site for ClawBox, built with [Mintlify](https://mintlify.com) —
the same docs engine used by [docs.openclaw.ai](https://docs.openclaw.ai).

Content is authored in MDX. Changes merge to `beta` first for review and validation;
the published stable docs follow the normal ClawBox promotion to `main`.

## Structure

```
docs-site/
├── docs.json              # site config: nav, theme, colors, logo
├── llms.txt               # agent-facing index, one line per page
├── index.mdx              # landing page
├── quickstart.mdx
├── whats-new.mdx          # every public release, newest first
├── setup/                 # first boot, network, AI provider, OpenClaw setup
├── editions/              # OpenClaw, Hermes and dual editions, switching
├── hardware/              # ClawBox, ClawBox Workstation, requirements
├── guides/                # chat, ClawBox AI, channels, subscriptions and more
├── technical/             # architecture, networking, security, updates, agent interface
├── support/               # updating, troubleshooting, recovery, FAQ
├── logo/                  # light/dark icons and wordmarks
├── images/
└── favicon.png
```

Navigation is controlled by `docs.json` → `navigation.tabs[].groups[].pages`.
Each page is referenced by its path without the `.mdx` extension.

## Run locally

```bash
# one-time: install the Mintlify CLI
npm i -g mint

# from the docs-site/ directory
cd docs-site
mint dev
```

Opens a live-reloading preview at `http://localhost:3000`.

To validate links before publishing:

```bash
mint broken-links
```

## Publishing

The public site is **https://docs.clawbox.com**. Documentation changes follow the same
beta-first release flow as the rest of ClawBox: feature branch → pull request to `beta`
→ validation → promotion to `main`. Never push documentation directly to `main`.

## Adding a page

1. Create `section/your-page.mdx` with frontmatter (`title`, `summary`).
2. Add `"section/your-page"` to the right group in `docs.json`.
3. `mint dev` to preview, then push.

## Release clips for the update screen

While a box updates, its "What's new" slideshow plays a short clip for each
highlight of the release it is installing, read from that release's notes.
The clips live on this site, one folder per release:

```
docs-site/whats-new/<version>/<slug>.webm   # or .mp4: the clip
docs-site/whats-new/<version>/<slug>.webp   # its poster: the clip's first frame, a still
docs-site/whats-new/<version>/<slug>.vtt    # its English captions, when it has a voice
```

served as `https://docs.clawbox.com/whats-new/<version>/<slug>.webm`.

- `<version>` is the release's full version (`4.4.3`, `4.5.0-beta.1`), never `4.4` or `latest`.
- `<slug>` is lowercase letters, digits, `-` and `_` only (`record-screen`).
- The clip: 5–13 s, at most 1.5 MB, 16:10 at 1280x800. It plays muted; from 4.6 on a
  speaker button plays it with its sound, so a clip has a voice (AAC in MP4, Opus in WebM).
  WebM (VP9) or MP4 (H.264).
- The poster: the same 1280x800 frame as a `.webp`. It is what a viewer with reduced
  motion sees, and what shows while the clip loads.
- An animated `.webp` or `.gif` also works in place of a video, with a still `.webp`
  poster after it the same way. Without a poster, a viewer with reduced motion sees the
  box's own screenshot or the text instead.

In the release notes (`RELEASE-NOTES-<version>.md` and the GitHub release body), put the
media line under the highlight's bullet, indented: the clip first, then its poster.

```markdown
## Highlights

- **Record the screen.** One click records the desktop, and the clip lands in Files.
  ![Record the screen](https://docs.clawbox.com/whats-new/4.4.3/record-screen.webm) ![](https://docs.clawbox.com/whats-new/4.4.3/record-screen.webp)
```

The box takes only addresses of exactly this shape on docs.clawbox.com. Anything else on
that line is ignored, and the line never shows up in the highlight's text. A highlight
without a media line, or whose clip cannot be played, falls back to the box's own
screenshot of the same feature if it has one, then to the clip's poster, and otherwise to
its text as bullet points.
Publish the files before the release notes name them.

## Brand

- Primary documentation color: `#C44F00` (accessible ClawBox orange on white)
- Accent orange: `#F26B21`
- Logo + favicon copied from the device app's `public/` assets.
