/**
 * The ClawBox app styles (public/fonts/app-styles/): the design kit every app
 * the box's agent builds comes out in, on both runtimes.
 *
 * The list is the kit's styles.json; a style's CSS is its tokens.css (the
 * @font-face rules and the variables) followed by the kit's base.css, read off
 * disk from the install. The kit lives in public/ because a webapp runs with an
 * opaque origin: its font loads are CORS requests with `Origin: null` and no
 * cookie, /fonts/ is served without a session (src/lib/gateway-static.ts) and
 * next.config.ts adds `Access-Control-Allow-Origin: *` for this tree. A Coding
 * Agent run, which may not read the checkout, fetches the kit the same way.
 *
 * Relative imports and node builtins only: the MCP server imports this module
 * for the list and the refusal (mcp/tsconfig.json).
 */
import fs from "fs";
import path from "./runtime-path";
import { resolveConfigRoot } from "./config-store";
import kit from "../../public/fonts/app-styles/styles.json";

export interface AppStyle {
  id: string;
  name: string;
  feel: string;
  fits: string;
}

export const APP_STYLES: readonly AppStyle[] = kit.styles;
export const APP_STYLE_IDS: readonly string[] = APP_STYLES.map((s) => s.id);
export const DEFAULT_APP_STYLE_ID: string = kit.default;

export function appStyleById(id: string): AppStyle | null {
  return APP_STYLES.find((s) => s.id === id) ?? null;
}

/**
 * The style an agent meant: its id, its number ("03"), its name or slug
 * ("Swiss Grid", "swiss-grid"), any case. A refusal costs the agent a resend
 * of the whole page, so the obvious spellings are taken; anything else is null.
 */
export function resolveAppStyleId(input: string): string | null {
  const given = input.trim().toLowerCase().replace(/[\s_]+/g, "-");
  // "3" is style 03, the way a number is written outside the list.
  const key = /^\d$/.test(given) ? `0${given}` : given;
  const hit = APP_STYLES.find((s) =>
    s.id === key || s.id.slice(0, 2) === key || s.id.slice(3) === key || s.name.toLowerCase().replace(/\s+/g, "-") === key,
  );
  return hit?.id ?? null;
}

/** "03 Swiss Grid (03-swiss-grid)" — how an answer names a style. */
export function appStyleLabel(style: AppStyle): string {
  return `${style.id.slice(0, 2)} ${style.name} (${style.id})`;
}

/** The refusal for an id that is not a style, with every id that is. */
export function unknownAppStyleMessage(id: string): string {
  return `"${id}" is not a ClawBox app style. Use one of: ${APP_STYLE_IDS.join(", ")}.`;
}

/** One line per style: id — name: feel Fits: … (the field guide's list). */
export function appStyleList(): string {
  return APP_STYLES.map((s) => `- ${s.id} — ${s.name}: ${s.feel} Fits: ${s.fits}.`).join("\n");
}

function kitDir(): string {
  return path.join(resolveConfigRoot(), "public", "fonts", "app-styles");
}

/** The style's tokens.css + the kit's base.css. Throws for an unknown id. */
export function appStyleCss(id: string): string {
  if (!appStyleById(id)) throw new Error(unknownAppStyleMessage(id));
  const dir = kitDir();
  return `${fs.readFileSync(path.join(dir, appStyleById(id)!.id, "tokens.css"), "utf8").trim()}\n${fs.readFileSync(path.join(dir, "base.css"), "utf8").trim()}\n`;
}

const STYLE_BLOCK_RE = /<style\b[^>]*\bdata-clawbox-style="([a-z0-9-]+)"[^>]*>[\s\S]*?<\/style>\s*/gi;

/** The style id a page already carries from injectAppStyle, or null. */
export function appStyleOf(html: string): string | null {
  STYLE_BLOCK_RE.lastIndex = 0;
  const m = STYLE_BLOCK_RE.exec(html);
  STYLE_BLOCK_RE.lastIndex = 0;
  return m && appStyleById(m[1]) ? m[1] : null;
}

/**
 * The first `<tag …>` the browser reads as a tag: comments and the text of
 * <script> and <style> are skipped, so a "<head>" written inside them is not it.
 */
function openingTag(page: string, tag: "head" | "html"): RegExpExecArray | null {
  // `<!-->` and `<!--->` are whole (empty) comments; `<style-card>` is not <style>.
  const re = new RegExp(`<!--(?:-?>|[\\s\\S]*?(?:-->|$))|<(script|style)(?=[\\s/>])[^>]*>[\\s\\S]*?(?:<\\/\\1\\s*>|$)|<${tag}(?=[\\s/>])[^>]*>`, "gi");
  for (let m = re.exec(page); m; m = re.exec(page)) if (m[0][1] !== "!" && !m[1]) return m;
  return null;
}

/**
 * The page with the style's CSS as the first thing in <head>, so the page's
 * own CSS comes after it and wins. A block from an earlier call is replaced,
 * never doubled — an update sends the whole page again, maybe with it.
 */
export function injectAppStyle(html: string, id: string): string {
  const css = appStyleCss(id); // throws for an id that is not a style
  const block = `<style data-clawbox-style="${appStyleById(id)!.id}">\n${css}</style>\n`;
  // Until nothing changes: a block nested in another must not survive.
  let page = html;
  for (let prev = ""; prev !== page;) {
    prev = page;
    page = page.replace(STYLE_BLOCK_RE, "");
  }
  const head = openingTag(page, "head");
  if (head) return page.slice(0, head.index + head[0].length) + "\n" + block + page.slice(head.index + head[0].length);
  const root = openingTag(page, "html");
  if (root) return page.slice(0, root.index + root[0].length) + `\n<head>\n${block}</head>` + page.slice(root.index + root[0].length);
  // Never before a doctype: the page would render in quirks mode.
  const doctype = /^\s*<!doctype\b[^>]*>/i.exec(page);
  return doctype ? page.slice(0, doctype[0].length) + "\n" + block + page.slice(doctype[0].length) : block + page;
}
