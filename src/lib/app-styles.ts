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

/**
 * A page's markup piece by piece, the way HTML reads it: a comment, a <!…>,
 * <?…> or </ that is not a tag (a comment to HTML), an element whose content
 * is text (script, style, textarea, title, xmp, iframe, noembed, noframes,
 * noscript) together with that text, or any other tag with its attributes;
 * text between them is passed over. A piece left open runs to the end of the
 * page, as in a browser. Space is HTML's ([\t\n\f\r ]), not JavaScript's \s.
 * Groups: 1 a text element's start tag, 2 its name, 3 its end tag.
 */
const MARKUP_RE = /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(?:[!?]|\/(?![a-z]))[^>]*(?:>|$)|(<(script|style|textarea|title|xmp|iframe|noembed|noframes|noscript)(?=[\t\n\f\r />])(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">])*(?:>|$))[\s\S]*?(?:(<\/\2(?=[\t\n\f\r />])[^>]*(?:>|$))|$)|<\/?[a-z][^\t\n\f\r />]*(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^'">])*(?:>|$)/gi;
/** The style id in a <style> start tag's own data-clawbox-style attribute (never in another attribute's value). */
const MARKER_RE = /^<style(?:[\t\n\f\r ]+[^\t\n\f\r "'>/=]+(?:[\t\n\f\r ]*=[\t\n\f\r ]*(?:"[^"]*"|'[^']*'|[^\t\n\f\r "'>]+))?)*?[\t\n\f\r ]+data-clawbox-style[\t\n\f\r ]*=[\t\n\f\r ]*"([a-z0-9-]+)"/i;
const SPACE_RE = /[\t\n\f\r ]*/y;

/**
 * The style blocks injectAppStyle put in a page, with the space after each:
 * closed <style> elements with the marker attribute, where HTML takes them as
 * elements. Text that looks like one in a comment, a script or other element
 * text, an attribute value or a <template> is the app's own, never a block.
 */
function styleBlocks(html: string): { at: number; end: number; id: string }[] {
  const blocks: { at: number; end: number; id: string }[] = [];
  let template = 0; // <template> depth: what it holds is inert
  for (const m of html.matchAll(MARKUP_RE)) {
    const [piece, start, name, close] = m;
    if (start === undefined) {
      if (/^<template(?=[\s/>])/i.test(piece)) template++;
      else if (template && /^<\/template(?=[\s/>])/i.test(piece)) template--;
      continue;
    }
    const id = !template && close && name.toLowerCase() === "style" ? MARKER_RE.exec(start)?.[1] : undefined;
    if (!id) continue;
    SPACE_RE.lastIndex = m.index + piece.length;
    SPACE_RE.exec(html);
    blocks.push({ at: m.index, end: SPACE_RE.lastIndex, id });
  }
  return blocks;
}

/** The style id a page already carries from injectAppStyle, or null. */
export function appStyleOf(html: string): string | null {
  const id = styleBlocks(html)[0]?.id;
  return id && appStyleById(id) ? id : null;
}

/**
 * A page's own <html> and <head> tags, read where HTML reads them: before
 * <html> only space, comments (`<!-->` is a whole one), the doctype or another
 * <!…> / <?…?>; between it and <head> only space and comments. A "<head>"
 * after any content (script or style text, an attribute, <xmp>) is not the
 * head, and a browser ignores it, so it is never looked for.
 * Groups: 1 <html …>, 2 what follows it before <head>, 3 <head …>; a quoted
 * attribute value of either tag may hold a ">".
 */
const PROLOGUE_RE = /^(?:\s|<!--(?:-?>|[\s\S]*?-->)|<!(?!--)[^>]*>|<\?[^>]*>)*(?:(<html(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>)((?:\s|<!--(?:-?>|[\s\S]*?-->))*))?(<head(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'">])*>)?/i;

/**
 * The page with the style's CSS as the first thing in <head>, so the page's
 * own CSS comes after it and wins. A block from an earlier call is replaced,
 * never doubled — an update sends the whole page again, maybe with it.
 */
export function injectAppStyle(html: string, id: string): string {
  const css = appStyleCss(id); // throws for an id that is not a style
  const block = `<style data-clawbox-style="${appStyleById(id)!.id}">\n${css}</style>\n`;
  // Until none is left: taking one out must not leave another behind.
  let page = html;
  for (let blocks = styleBlocks(page); blocks.length; blocks = styleBlocks(page)) {
    let kept = "";
    let from = 0;
    for (const b of blocks) {
      kept += page.slice(from, b.at);
      from = b.end;
    }
    page = kept + page.slice(from);
  }
  const [prologue, root, gap, head] = PROLOGUE_RE.exec(page)!;
  if (head) return page.slice(0, prologue.length) + "\n" + block + page.slice(prologue.length);
  if (root) {
    const at = prologue.length - (gap ?? "").length;
    return page.slice(0, at) + `\n<head>\n${block}</head>` + page.slice(at);
  }
  // After the doctype and whatever leads, never before a doctype: the page would render in quirks mode.
  return prologue ? page.slice(0, prologue.length) + "\n" + block + page.slice(prologue.length) : block + page;
}
