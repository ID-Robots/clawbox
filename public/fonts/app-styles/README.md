# ClawBox app styles

The design kit every app the box's agent builds uses, on OpenClaw and on Hermes. Every app comes out in one of these 20 styles: the one the owner names, otherwise the one that fits (the default is `01-clawbox-signature`), and the agent says which style it used.

The box serves this folder at `/fonts/app-styles/` without a sign-in and with `Access-Control-Allow-Origin: *`: a webapp runs in a sandboxed frame (opaque origin), so its font loads are CORS requests with no cookie. Everything here is public: the styles and fonts under their licences.

- `styles.json`: the list — id, name, one-line feel, what it fits — and the default.
- `<id>/tokens.css`: the style's `@font-face` rules and CSS variables. Every style defines at least `--bg --surface --text --muted --accent --on-accent --success --warning --danger`, the type shorthands `--t-display --t-h1 --t-h2 --t-body --t-small` (use as `font: var(--t-body)`) with their `--ls-*` letter spacing, `--s-1` … `--s-8`, `--r-sm --r-md --r-lg`, `--dur-fast --dur-base --dur-slow --ease`; a style may define more.
- `<id>/style.md`: the style's rules — type scale, palette with checked contrast, radius, spacing, elevation, motion, components, do and don't.
- `base.css`: page defaults shared by all styles, at zero specificity.
- `<family>/`: the fonts the styles use (WOFF2, SIL Open Font License 1.1, `OFL.txt` beside each); sources in `SOURCES.md`.

Where it is enforced: `webapp_create` / `webapp_update` and `code_project_init` take a `style` id and the box puts that style's `tokens.css` + `base.css` into the page (src/lib/app-styles.ts); the Coding Agent's run prompt points app-building runs here; the apps rule (`config/clawbox-apps-rule.json`) and the field guide (`clawbox_context`) tell the chat agent.

Apps stay light on the Jetson: no WebGL, at most one `backdrop-filter` layer, no endless animation, `prefers-reduced-motion` respected, no CDN.
