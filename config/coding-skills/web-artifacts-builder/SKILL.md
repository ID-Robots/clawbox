---
name: web-artifacts-builder
description: Use when building a web page with real state, routing or many components that must be delivered as ONE self-contained HTML file - React, TypeScript, Tailwind CSS and shadcn/ui, bundled; not for a simple page that plain HTML does well
---

<!-- Adapted for ClawBox coding runs from Anthropic's skill of the same name. Source, licence and changes: NOTICE. -->

# Web Artifacts Builder

One HTML file with everything inside: it opens on any computer, offline, with no server.

**Stack:** React + TypeScript + Vite + Tailwind CSS 4 + shadcn/ui, inlined by `vite-plugin-singlefile`.

**When not to:** a page without real state is quicker, smaller and easier to keep as plain HTML, CSS and JavaScript in one file. A task that says "no build step" or names another stack decides that for you, and so does an existing project: use its own tools.

## 1. Set up

The source goes in a folder of its own, `web/`, so that the delivered file and the source do not mix. Uses only `npm`; nothing is installed on the system.

```bash
npm create -y vite@9.4.2 web -- --template react-ts --no-interactive
cd web
npm install --silent
npm install --silent tailwindcss @tailwindcss/vite
npm install --silent -D vite-plugin-singlefile @types/node
```

`web/vite.config.ts`:

```typescript
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
});
```

Then:

1. In `tsconfig.json` AND `tsconfig.app.json`, add `"paths": { "@/*": ["./src/*"] }` to `compilerOptions` (`tsconfig.json` has none yet: add it).
2. Replace all of `src/index.css` with `@import "tailwindcss";`.
3. Delete the template's demo: `src/App.css`, the files in `src/assets/` and `public/`, and the `favicon.svg` line in `index.html`. Set the `<title>`, and keep the viewport line.

shadcn/ui, only the components you use:

```bash
npx -y shadcn@4.24.1 init -y -d
npx -y shadcn@4.24.1 add -y button dialog
```

It writes them into `src/components/ui/`, where they are yours to change: `import { Button } from "@/components/ui/button"`.

The two versions above are the ones these steps were checked with: keep them. `package-lock.json` holds the rest, so it stays with the source.

## 2. Build it

- State in React; a hash (`#/settings`) for routing, since a file has no server to answer other paths.
- Everything must be inside the file: import images and fonts from `src/` so they are inlined. No CDN, no remote font, no call to a server that will not be there.
- `localStorage` works for small data. It can be blocked: catch the error and go on without it.
- **Look:** your instructions have you use the ClawBox app styles? Take the one the task names, otherwise the one that fits. Its variables and rules decide colors and type: map them onto shadcn's variables in `src/index.css`, remove the font that `shadcn init` added, and import the style's own font files from `src/` so that they are inlined too. No such instruction: avoid what generated pages all share, which is everything centered, purple gradients, one corner radius everywhere and the Inter font.

## 3. Bundle

```bash
npm run build
```

`dist/index.html` is the whole page. Copy it to the file the task names; it names none: `index.html` in the project's folder. Check that nothing points outside it:

```bash
# files the page would need beside it: prints nothing
find dist -type f ! -name index.html
# addresses in your own source: only links a person clicks and `xmlns` names may be left
grep -rnE "https?://|[\"'(][[:space:]]*//" src index.html
# hosts named anywhere in the built page, packages included: a link, an `xmlns` name or a text such as react.dev, never something it loads
grep -oE "https?://[^]/\"'\`<>)[:space:]]+|[\"'\`(][[:space:]]*//[a-zA-Z0-9-]+\.[a-zA-Z0-9.-]+" dist/index.html | sort | uniq -c
# each screen in Chrome with everything outside the file refused: prints `clean` for each
CHROME=$(command -v google-chrome-stable || command -v google-chrome); T=$(mktemp -d)
{ echo "<meta http-equiv='Content-Security-Policy' content=\"default-src data: blob: 'unsafe-inline' 'unsafe-eval'\">"; cat dist/index.html; } > $T/page.html
for SCREEN in "#/"; do   # add every other hash the page has: "#/" "#/settings"
  timeout 60 "$CHROME" --headless=new --user-data-dir=$T/profile --virtual-time-budget=5000 --enable-logging=stderr --v=0 \
    --dump-dom "file://$T/page.html$SCREEN" > $T/dom 2> $T/log
  # the rendered page is the proof that it opened, not the exit code: Chrome can crash while it closes
  if grep -qE 'id="root">([^<]|<[^/])' $T/dom; then grep 'Content Security Policy' $T/log || echo "clean: $SCREEN"
  else echo "NOT CHECKED: $SCREEN did not open"; tail -n 5 $T/log; fi
done
rm -rf "$T"
```

A host you cannot place: `grep -oE '.{0,80}HOST.{0,80}' dist/index.html` shows what uses it. A screen without its own hash is not opened here, so for that one the list of hosts is the check. `NOT CHECKED` is not a pass: find out why, or say in the report that it was not checked. Never install another browser for it and never launch Playwright's Chromium.

## 4. Check it, once

Open the DELIVERED file, not the dev server, with the run's own browser tools: `browser_view_local` on the file. Use the one or two things the page is for, look at a phone width, and fix what is wrong. No browser tools in this run: say the page was built but not looked at. That is the run's one verification pass: once it passes, report and stop.

## What stays

- The delivered HTML file, and `web/` with its source, so that the page can be changed later. Only when the task allows no other file: delete `web/node_modules`, move `web/` to `$CLAWBOX_RUN_ARTIFACTS_DIR` and say so.
- Never commit `node_modules/` or `dist/`; the template's `.gitignore` covers both.

## In the report

Where the file is and its size, how to build it again (`cd web && npm install && npm run build`), and what it needs from outside, which should be nothing.
