import React from "react";
import { LinkGate, renderInline, renderText } from "@/lib/chat-markdown";

/**
 * A run's summary with the HTML in it drawn, the way GitHub draws it (TASK-3661).
 *
 * Runs quote review comments, and a CodeRabbit comment is Markdown full of
 * HTML: `<!-- … -->` markers, `<details>` folds, `<dl><dd>` indents, a
 * severity badge as `<sub><picture><source …><img …></picture></sub>`. The
 * chat's renderer admits only `<details>`, so the summary showed the rest as
 * a wall of angle brackets. Only CodingRunSummary uses this; the chat keeps
 * its renderer as it is.
 *
 * Nothing is ever handed to `innerHTML`. The text is read by a small tokenizer
 * into a tree of known tags, and every element on screen is built here from an
 * allow-list: details/summary, dl/dt/dd, p, h1–h6, ul/ol/li, blockquote, pre,
 * hr, br, b/strong, i/em, code, kbd, sub/sup, a (http/https only, through
 * the Markdown links' https-only gate), and basic tables. An img (a picture
 * too) is drawn as its alt text and never as an image: text a run wrote must
 * not make the owner's browser fetch anything. Only href, alt and open are
 * read from a tag: no src, no event handler, no style, no class. Comments
 * are hidden. script, style, iframe,
 * object, embed (and the like) go with what is inside them; any other HTML
 * tag goes and its text stays — for the rarer ones (`<label>`, `<input>`,
 * `<base>`), when they are written as HTML: with attributes, or closed later,
 * so a `<label>` placeholder in a sentence stays a word. A name that is not an
 * HTML tag (`<serial>`, `<branch>`) is text, as it was. Code — fenced or in
 * backticks — is never read for tags. Like a Markdown paragraph, an inline tag
 * left open ends at the next blank line.
 *
 * The text between tags is still Markdown: each stretch goes through the
 * chat's renderText (or renderInline, inside an inline tag), with every
 * inline element and every code span held as a placeholder, and the
 * placeholders are swapped for their elements in what comes back. Entities
 * (`&nbsp;`, `&amp;`, `&#x2014;`) are decoded in that same pass, outside code.
 */

type HtmlNode = string | HtmlElement;
type HtmlElement = { tag: string; attrs: Record<string, string>; children: HtmlNode[] };
/** What a stretch of children is rendered as: Markdown blocks, Markdown inline, or text as written. */
type Flow = "block" | "inline" | "raw";

/** A code span in the Markdown, held whole so its contents are never read as tags. */
const CODE_SPAN = "#code";
/** A literal `<` held out of the Markdown: chat-markdown would fold a `<details` it sees itself. */
const LITERAL_LT = "#lt";
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const BLOCK_TAGS = new Set([
  "details", "summary", "dl", "dt", "dd", "p", ...HEADINGS, "ul", "ol", "li", "blockquote", "pre", "hr",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  // Not drawn as themselves, but a line break around their text.
  "div", "section", "article", "aside", "header", "footer", "main", "nav", "figure", "figcaption", "center", "address",
  "form", "fieldset", "legend", "dialog", "menu", "hgroup", "search", "caption", "html", "head", "body",
]);
const INLINE_TAGS = new Set([
  "b", "strong", "i", "em", "code", "kbd", "sub", "sup", "br", "a", "img", "picture", "source", "wbr",
  // Not drawn as themselves: their text stays in the line.
  "span", "font", "small", "big", "u", "s", "strike", "del", "ins", "mark", "abbr", "cite", "q", "samp", "var", "tt",
]);
/**
 * HTML tags that also read as placeholders in prose ("--add-label <label>",
 * "cp <source> <dest>", "returns <code> on failure"): taken as tags only when
 * written as HTML, with attributes or closed somewhere in the text. The rarer
 * ones are not drawn as themselves; those also in the lists above are, once
 * taken as tags.
 */
const PROSE_LIKE_TAGS = new Set([
  "button", "label", "input", "select", "option", "optgroup", "datalist", "textarea", "output", "meter", "progress",
  "time", "data", "dfn", "bdi", "bdo", "ruby", "rt", "rp", "video", "audio", "canvas", "track", "map", "area",
  "colgroup", "col", "title", "meta", "link", "base", "param", "slot",
  "form", "fieldset", "legend", "dialog", "menu", "hgroup", "search", "caption", "html", "head", "body",
  "source", "code", "main", "header", "footer", "nav", "section", "summary", "p", "a", "s",
]);
/** Dropped with everything inside them. */
const DROPPED_TAGS = new Set(["script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "math"]);
const VOID_TAGS = new Set(["br", "hr", "img", "source", "wbr", "embed", "input", "track", "area", "col", "meta", "link", "base", "param"]);
/** Ended by a blank line when left open, as a Markdown paragraph is. */
const PARAGRAPH_TAGS = new Set([...INLINE_TAGS, ...[...PROSE_LIKE_TAGS].filter((tag) => !BLOCK_TAGS.has(tag)), "p", "summary", "dt", ...HEADINGS]);
const KEPT_ATTRS = new Set(["href", "alt", "open"]);
/**
 * Opening one of these closes an open one of `closes`, as HTML's implied end
 * tags do: looking past other elements up to the nearest `scope`, through the
 * whole stack when `scope` is empty, or at the innermost element only when null.
 */
const IMPLIED_ENDS: Record<string, { closes: string[]; scope: string[] | null }> = {
  li: { closes: ["li"], scope: ["ul", "ol"] },
  dt: { closes: ["dt", "dd"], scope: ["dl"] },
  dd: { closes: ["dt", "dd"], scope: ["dl"] },
  tr: { closes: ["tr"], scope: ["table", "thead", "tbody", "tfoot"] },
  td: { closes: ["td", "th"], scope: ["tr", "table"] },
  th: { closes: ["td", "th"], scope: ["tr", "table"] },
  p: { closes: ["p"], scope: null },
  a: { closes: ["a"], scope: [] },
  ...Object.fromEntries(HEADINGS.map((heading) => [heading, { closes: HEADINGS, scope: null }])),
};
/** Deeper than this, a tag is dropped and its text kept: the tree is walked recursively. */
const MAX_DEPTH = 40;

/** The renderer's own fence rule (chat-markdown's FENCE_RE and closesFence). */
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
function closesFence(line: string, open: string): boolean {
  const run = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
  return !!run && run[0] === open[0] && run.length >= open.length;
}
/** renderInline's code spans: ```…``` on one line (a `<pre>`), then `…`. */
const CODE_SPAN_AT = /```[^\n]*?```|`[^`\n]+`/y;
const TAG_NAME_AT = /<(\/?)([a-zA-Z][a-zA-Z0-9-]*)(?=[\s/>])/y;
// No `<` in a name or an unquoted value: a scan for the closing `>` stops at
// the next tag, so a long run of unclosed `<b` costs linear time.
const TAG_REST_AT = /((?:\s+[^\s"'<>/=]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*)\s*(\/?)>/y;
const ATTR_RE = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const SPECIAL_RE = /[`<\n]/g;

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: "\u00a0", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
  zwj: "\u200d", zwnj: "\u200c", shy: "\u00ad", copy: "©", reg: "®", trade: "™", hellip: "…", mdash: "—", ndash: "–",
  middot: "·", bull: "•", laquo: "«", raquo: "»", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", times: "×",
  divide: "÷", plusmn: "±", deg: "°", sect: "§", para: "¶", euro: "€", pound: "£", cent: "¢", yen: "¥",
  larr: "←", rarr: "→", uarr: "↑", darr: "↓", harr: "↔", check: "✓", cross: "✗",
};
const ENTITY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/g;

function decodeEntities(text: string): string {
  if (!text.includes("&")) return text;
  return text.replace(ENTITY_RE, (whole, dec: string | undefined, hex: string | undefined, name: string | undefined) => {
    if (name) return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, name) ? NAMED_ENTITIES[name] : whole;
    const code = dec ? Number(dec) : parseInt(hex ?? "", 16);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : "\ufffd";
  });
}

/** An http(s) address as the parser writes it back, or null: no javascript:, data: or relative URL. */
function httpUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

/** The tag that starts at `at`, when it is one of the known tags. */
function readTag(text: string, at: number) {
  TAG_NAME_AT.lastIndex = at;
  const head = TAG_NAME_AT.exec(text);
  if (!head) return null;
  const name = head[2].toLowerCase();
  if (!BLOCK_TAGS.has(name) && !INLINE_TAGS.has(name) && !PROSE_LIKE_TAGS.has(name) && !DROPPED_TAGS.has(name)) return null;
  TAG_REST_AT.lastIndex = TAG_NAME_AT.lastIndex;
  const rest = TAG_REST_AT.exec(text);
  if (!rest) return null;
  const attrs: Record<string, string> = {};
  for (const attr of rest[1].matchAll(ATTR_RE)) {
    const key = attr[1].toLowerCase();
    if (KEPT_ATTRS.has(key) && !(key in attrs)) attrs[key] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? "");
  }
  return { name, closing: head[1] === "/", selfClosing: rest[2] === "/", hasAttrs: rest[1].trim() !== "", attrs, end: TAG_REST_AT.lastIndex };
}

/** Dropped elements that may hold one of their own kind: skipped to the close that balances them. */
const NESTING_DROPPED_TAGS = new Set(["template", "object", "svg", "math"]);

/**
 * The text as a tree of known tags; everything else is text. `closedLater`
 * names the tags the text closes somewhere — `closings` of a first pass, so
 * that only a closing tag this tokenizer reads as a tag counts: never one in a
 * comment, a fenced block or a code span, whichever of them opens first.
 */
function parseHtml(text: string, closedLater = new Set<string>()): { nodes: HtmlNode[]; closings: Set<string> } {
  const root: HtmlElement = { tag: "", attrs: {}, children: [] };
  const stack = [root];
  const top = () => stack[stack.length - 1];
  let buffer = "";
  const flush = () => {
    if (buffer) top().children.push(buffer);
    buffer = "";
  };
  // Searches that may find nothing are not repeated from every later start:
  // a run of unclosed `<!--` or `<script>` costs linear time.
  const searches = new Map<string, { pattern: RegExp; from: number; match: { index: number; end: number } | null }>();
  const search = (pattern: RegExp, from: number) => {
    const last = searches.get(pattern.source);
    if (last && last.from <= from && (last.match === null || last.match.index >= from)) return last.match;
    pattern.lastIndex = from;
    const found = pattern.exec(text);
    const match = found ? { index: found.index, end: found.index + found[0].length } : null;
    searches.set(pattern.source, { pattern, from, match });
    return match;
  };
  const closings = new Set<string>();
  // Where each nesting dropped element ends, by where it starts: one pass per tag name.
  const balancedEnds = new Map<string, Map<number, number>>();
  const balancedEnd = (name: string, start: number) => {
    let ends = balancedEnds.get(name);
    if (!ends) {
      ends = new Map();
      const open: number[] = [];
      const pattern = new RegExp(`<!--|<(/?)${name}(?=[\\s/>])[^<>]*>`, "gi");
      let commentsClose = true;
      for (let m: RegExpExecArray | null; (m = pattern.exec(text)) !== null;) {
        if (m[0] === "<!--") {
          // What a comment holds does not count; one that never closes is text.
          if (!commentsClose) continue;
          const end = /--!?>/g;
          end.lastIndex = m.index + 2;
          const found = end.exec(text);
          if (found) pattern.lastIndex = found.index + found[0].length;
          else commentsClose = false;
          continue;
        }
        if (m[1]) {
          const from = open.pop();
          if (from !== undefined) ends.set(from, (m.index ?? 0) + m[0].length);
        } else if (!m[0].endsWith("/>")) {
          open.push(m.index ?? 0);
        }
      }
      balancedEnds.set(name, ends);
    }
    return ends.get(start);
  };
  let i = 0;
  // Whether the line holds anything yet, as the Markdown renderer will see it:
  // a tag that ends a block, or a comment that goes, can leave a fence at the
  // start of a line there.
  let lineHasContent = false;
  while (i < text.length) {
    if (!lineHasContent) {
      const lineEnd = text.indexOf("\n", i);
      const fence = FENCE_RE.exec(text.slice(i, lineEnd === -1 ? text.length : lineEnd))?.[1];
      if (fence) {
        // A fenced block is text up to its closing line, whatever it holds.
        let end = lineEnd === -1 ? text.length : lineEnd + 1;
        while (end < text.length) {
          const next = text.indexOf("\n", end);
          const line = text.slice(end, next === -1 ? text.length : next);
          end = next === -1 ? text.length : next + 1;
          if (closesFence(line, fence)) break;
        }
        buffer += text.slice(i, end);
        i = end;
        continue;
      }
    }
    SPECIAL_RE.lastIndex = i;
    const special = SPECIAL_RE.exec(text);
    const at = special ? special.index : text.length;
    const plain = text.slice(i, at);
    buffer += plain;
    if (/\S/.test(plain)) lineHasContent = true;
    i = at;
    if (!special) break;
    const ch = text[at];
    if (ch === "\n") {
      buffer += ch;
      i++;
      lineHasContent = false;
      // A blank line ends what a paragraph holds: an inline tag left open
      // must not swallow the headings and lists after it.
      if (PARAGRAPH_TAGS.has(top().tag)) {
        const next = text.indexOf("\n", i);
        if (!text.slice(i, next === -1 ? text.length : next).trim()) {
          flush();
          while (stack.length > 1 && PARAGRAPH_TAGS.has(top().tag)) stack.pop();
        }
      }
      continue;
    }
    // A comment or a dropped tag adds nothing to the line; anything else does.
    const hadContent: boolean = lineHasContent;
    lineHasContent = true;
    if (ch === "`") {
      CODE_SPAN_AT.lastIndex = at;
      const span = CODE_SPAN_AT.exec(text);
      if (span) {
        flush();
        top().children.push({ tag: CODE_SPAN, attrs: {}, children: [span[0]] });
        i = CODE_SPAN_AT.lastIndex;
      } else {
        buffer += ch;
        i++;
      }
      continue;
    }
    if (text.startsWith("<!--", at)) {
      // A comment is hidden; one that never closes is text.
      // HTML ends one at `-->` or `--!>`; `<!-->` and `<!--->` are empty ones.
      const close = search(/--!?>/g, at + 2);
      if (close) {
        i = close.end;
        lineHasContent = hadContent;
        continue;
      }
    }
    const tag = readTag(text, at);
    if (tag?.closing) closings.add(tag.name);
    const written = tag && PROSE_LIKE_TAGS.has(tag.name)
      ? (tag.closing ? stack.some((element) => element.tag === tag.name) : tag.hasAttrs || (!VOID_TAGS.has(tag.name) && closedLater.has(tag.name)))
      : Boolean(tag);
    if (!tag || !written) {
      if (/^<details/i.test(text.slice(at, at + 8))) {
        flush();
        top().children.push({ tag: LITERAL_LT, attrs: {}, children: [] });
      } else {
        buffer += ch;
      }
      i++;
      continue;
    }
    flush();
    i = tag.end;
    if (tag.closing) {
      // One that closes nothing changes nothing, the line's state included.
      lineHasContent = hadContent;
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth].tag === tag.name) {
          stack.length = depth;
          lineHasContent = !BLOCK_TAGS.has(tag.name);
          break;
        }
      }
      continue;
    }
    if (BLOCK_TAGS.has(tag.name)) lineHasContent = false;
    if (DROPPED_TAGS.has(tag.name)) {
      lineHasContent = hadContent;
      if (!tag.selfClosing && !VOID_TAGS.has(tag.name)) {
        // Ended the way HTML ends it: `</script>`, `</script >`, `</script foo>`;
        // a <template> in a <template> at the close that balances the outer one.
        const balanced = NESTING_DROPPED_TAGS.has(tag.name) ? balancedEnd(tag.name, at) : undefined;
        const close = balanced ?? search(new RegExp(`</${tag.name}(?:[\\s/][^>]*)?>`, "ig"), i)?.end;
        if (close) i = close;
      }
      continue;
    }
    if (tag.name === "thead" || tag.name === "tbody" || tag.name === "tfoot") {
      // A new section ends the open cell, row and section: it belongs to the table.
      const table = stack.map((element) => element.tag).lastIndexOf("table");
      if (table > 0) stack.length = table + 1;
    }
    const element: HtmlElement = { tag: tag.name, attrs: tag.attrs, children: [] };
    const implied = IMPLIED_ENDS[tag.name];
    if (implied) {
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (implied.closes.includes(stack[depth].tag)) {
          stack.length = depth;
          break;
        }
        if (implied.scope === null || implied.scope.includes(stack[depth].tag)) break;
      }
    }
    if (VOID_TAGS.has(tag.name) || tag.selfClosing) {
      top().children.push(element);
    } else if (stack.length <= MAX_DEPTH) {
      top().children.push(element);
      stack.push(element);
    }
  }
  flush();
  return { nodes: root.children, closings };
}

/** `<NNN>`: an inline element held in a stretch of Markdown. The `<` ends a bare URL before it. */
const PLACEHOLDER_SPLIT_RE = /<\ue000(\d+)\ue001>/;
const placeholder = (n: number) => `<\ue000${n}\ue001>`;

/**
 * What the Markdown renderer drew, with the held elements put back and the
 * entities decoded — not in code, which keeps its text as written.
 */
function fill(node: React.ReactNode, held: React.ReactNode[], decode = true, inLink = false): React.ReactNode {
  if (typeof node === "string") {
    if (!node.includes("\ue000")) return decode ? decodeEntities(node) : node;
    return node.split(PLACEHOLDER_SPLIT_RE).map((part, i) => (i % 2 ? (inLink ? unlinked(held[Number(part)]) : held[Number(part)]) : decode ? decodeEntities(part) : part));
  }
  if (Array.isArray(node)) return node.map((child) => fill(child, held, decode, inLink));
  if (!React.isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  const inCode = !decode || node.type === "code" || node.type === "pre";
  // A link's label holds no link of its own: [`https://x`](https://y) is one link.
  const label = inLink || node.type === "a" || node.type === LinkGate;
  const changed: Record<string, unknown> = {};
  // `text` and `link`: chat-markdown's LinkGate carries a link's words there.
  for (const name of ["text", "link"]) {
    if (name in props) changed[name] = fill(props[name] as React.ReactNode, held, !inCode, label);
  }
  // A chat link's spoken name is made of its label as typed, placeholders and all: the filled words name it here.
  if (node.type === "a") changed["aria-label"] = undefined;
  if (!("children" in props)) return Object.keys(changed).length ? React.cloneElement(node, changed) : node;
  // Handed back as arguments, the way JSX passes several children: a list
  // item's marker and text carry no keys, and need none there.
  const children = fill(props.children as React.ReactNode, held, !inCode, label);
  return Array.isArray(children) ? React.cloneElement(node, changed, ...children) : React.cloneElement(node, changed, children);
}

/** `node` with every link in it reduced to its words: what a link's own label may hold. */
function unlinked(node: React.ReactNode): React.ReactNode {
  if (Array.isArray(node)) return node.map(unlinked);
  if (!React.isValidElement(node)) return node;
  const props = node.props as { children?: React.ReactNode; text?: React.ReactNode };
  if (node.type === LinkGate) return unlinked(props.text);
  if (node.type === "a") return unlinked(props.children);
  if (!("children" in props)) return node;
  const children = unlinked(props.children);
  return Array.isArray(children) ? React.cloneElement(node, {}, ...children) : React.cloneElement(node, {}, children);
}

function renderNodes(nodes: HtmlNode[], flow: Flow, key: string, tableLabel: string): React.ReactNode[] {
  if (flow === "raw") {
    return nodes.map((node, i) => (typeof node === "string" ? decodeEntities(node) : renderElement(node, `${key}-${i}`, tableLabel, true)));
  }
  const out: React.ReactNode[] = [];
  let run = "";
  let held: React.ReactNode[] = [];
  const flushRun = () => {
    if (run && (flow === "inline" || run.trim())) {
      const runKey = `${key}-r${out.length}`;
      const drawn = flow === "block" ? renderText(run, tableLabel) : renderInline(run, runKey);
      out.push(<React.Fragment key={runKey}>{fill(drawn, held)}</React.Fragment>);
    }
    run = "";
    held = [];
  };
  nodes.forEach((node, i) => {
    if (typeof node === "string") {
      run += node;
    } else if (BLOCK_TAGS.has(node.tag)) {
      flushRun();
      out.push(renderElement(node, `${key}-${i}`, tableLabel, false));
    } else {
      run += placeholder(held.length);
      held.push(renderElement(node, `${key}-${i}`, tableLabel, false));
    }
  });
  flushRun();
  return out;
}

function firstImage(element: HtmlElement): HtmlElement | null {
  for (const child of element.children) {
    if (typeof child === "string") continue;
    if (child.tag === "img") return child;
    const inner = firstImage(child);
    if (inner) return inner;
  }
  return null;
}

/**
 * `children` split into elements of `kept` tags and, between them, runs of
 * anything else wrapped into a `wrap` element — how HTML puts a stray cell
 * into a row and a stray row into a table body, so nothing in a table is lost
 * and the rows and cells nest as the DOM needs them to.
 */
function groupInto(children: HtmlNode[], kept: string[], wrap: string): HtmlElement[] {
  const out: HtmlElement[] = [];
  let loose: HtmlNode[] = [];
  const flushLoose = () => {
    if (loose.some((child) => typeof child !== "string" || child.trim())) out.push({ tag: wrap, attrs: {}, children: loose });
    loose = [];
  };
  for (const child of children) {
    if (typeof child !== "string" && kept.includes(child.tag)) {
      flushLoose();
      out.push(child);
    } else {
      loose.push(child);
    }
  }
  flushLoose();
  return out;
}

const CELL = "px-2 py-1 border border-white/10 text-left align-top";

function renderTable(table: HtmlElement, key: string, tableLabel: string, raw: boolean): React.ReactNode {
  const flow: Flow = raw ? "raw" : "block";
  const sections = groupInto(table.children, ["thead", "tbody", "tfoot"], "tbody").map((section, si) =>
    React.createElement(
      section.tag,
      { key: `${key}-${si}` },
      groupInto(section.children, ["tr"], "tr").map((row, ri) => (
        <tr key={ri}>
          {groupInto(row.children, ["td", "th"], "td").map((cell, ci) =>
            React.createElement(
              cell.tag,
              { key: ci, className: cell.tag === "th" ? `${CELL} font-semibold` : CELL },
              renderNodes(cell.children, flow, `${key}-${si}-${ri}-${ci}`, tableLabel),
            ))}
        </tr>
      )),
    ));
  return (
    <div key={key} role="region" aria-label={tableLabel} tabIndex={0} className="my-1 max-w-full overflow-x-auto">
      <table className="text-xs border-collapse">{sections}</table>
    </div>
  );
}

function renderElement(element: HtmlElement, key: string, tableLabel: string, raw: boolean): React.ReactNode {
  const kids = (flow: Flow) => renderNodes(element.children, raw ? "raw" : flow, key, tableLabel);
  const tag = element.tag;
  if (HEADINGS.includes(tag)) {
    return React.createElement(tag, { key, className: "font-semibold text-[var(--text-primary)] mt-2 mb-0.5" }, kids("inline"));
  }
  switch (tag) {
    case CODE_SPAN: {
      const span = element.children[0] as string;
      // In text drawn as written (a link's words, `<code>`) a code span is still code.
      return raw
        ? <code key={key} className="bg-white/[0.08] rounded px-1.5 py-px text-[0.9em]">{span.replace(/^`+|`+$/g, "")}</code>
        : <React.Fragment key={key}>{renderInline(span, key)}</React.Fragment>;
    }
    case LITERAL_LT:
      return "<";
    case "details": {
      const summaryAt = element.children.findIndex((child) => typeof child !== "string" && child.tag === "summary");
      const summary = summaryAt === -1 ? null : (element.children[summaryAt] as HtmlElement);
      const body = element.children.filter((_, i) => i !== summaryAt);
      return (
        <details key={key} open={"open" in element.attrs} className="my-1">
          <summary className="cursor-pointer font-medium text-[var(--text-primary)]">
            {summary ? renderNodes(summary.children, raw ? "raw" : "inline", `${key}-s`, tableLabel) : "Details"}
          </summary>
          <div className="mt-1 pl-3 border-l border-white/10">{renderNodes(body, raw ? "raw" : "block", `${key}-b`, tableLabel)}</div>
        </details>
      );
    }
    case "summary":
      return <div key={key} className="font-medium">{kids("inline")}</div>;
    case "dl":
      return <dl key={key} className="my-1">{kids("block")}</dl>;
    case "dt":
      return <dt key={key} className="font-semibold">{kids("inline")}</dt>;
    case "dd":
      return <dd key={key} className="pl-4">{kids("block")}</dd>;
    case "p":
      return <div key={key} className="my-1">{kids("inline")}</div>;
    case "ul":
      return <ul key={key} className="list-disc pl-4 my-1">{kids("block")}</ul>;
    case "ol":
      return <ol key={key} className="list-decimal pl-4 my-1">{kids("block")}</ol>;
    case "li":
      return <li key={key}>{kids("block")}</li>;
    case "blockquote":
      return <blockquote key={key} className="my-1 pl-3 border-l-2 border-white/15">{kids("block")}</blockquote>;
    case "pre": {
      const [first, ...rest] = element.children;
      const children = typeof first === "string" ? [first.replace(/^\r?\n/, ""), ...rest] : element.children;
      return (
        <pre key={key} className="my-1.5 overflow-x-auto whitespace-pre-wrap break-words rounded-md bg-black/30 p-2 text-xs">
          {renderNodes(children, "raw", key, tableLabel)}
        </pre>
      );
    }
    case "hr":
      return <hr key={key} className="my-2 border-white/10" />;
    case "br":
      return <br key={key} />;
    case "table":
      return renderTable(element, key, tableLabel, raw);
    case "b":
    case "strong":
      return <strong key={key}>{kids("inline")}</strong>;
    case "i":
    case "em":
      return <em key={key}>{kids("inline")}</em>;
    case "sub":
      return <sub key={key}>{kids("inline")}</sub>;
    case "sup":
      return <sup key={key}>{kids("inline")}</sup>;
    case "code":
      return <code key={key} className="bg-white/[0.08] rounded px-1.5 py-px text-[0.9em]">{kids("raw")}</code>;
    case "kbd":
      return <kbd key={key} className="rounded border border-white/20 px-1 font-mono text-[0.9em]">{kids("inline")}</kbd>;
    case "a": {
      // A link's words keep their Markdown (**Setup**), but hold no link of their own.
      const href = httpUrl(element.attrs.href);
      const words = unlinked(kids("inline"));
      if (!href) return <span key={key}>{words}</span>;
      // Through the Markdown links' own gate: on a page that allows https links only, an http one is its words.
      return (
        <LinkGate
          key={key}
          href={href}
          text={words}
          link={<a href={href} target="_blank" rel="noopener noreferrer" className="text-[#f97316] underline">{words}</a>}
        />
      );
    }
    case "img": {
      // Text a run wrote never makes the owner's browser fetch anything: an
      // image is its alt text (a severity badge reads "Minor"), whatever its host.
      const alt = element.attrs.alt ?? "";
      return alt ? <span key={key} className="inline-block rounded border border-white/15 px-1 align-middle text-[0.85em] leading-tight">{alt}</span> : null;
    }
    case "picture": {
      const image = firstImage(element);
      return image ? renderElement(image, key, tableLabel, raw) : null;
    }
    case "source":
    case "wbr":
      return null;
    default:
      // An HTML tag outside the allow-list — a table part outside a table
      // too: the tag goes, its text stays.
      return BLOCK_TAGS.has(tag) ? <div key={key}>{kids("block")}</div> : <React.Fragment key={key}>{kids("inline")}</React.Fragment>;
  }
}

/** renderText for a run's summary, with the HTML in it drawn (see the top of this file). */
export function renderSummaryText(text: string, tableLabel = "Table"): React.ReactNode {
  // The placeholder characters are this renderer's own: never taken from the text.
  const clean = text.replace(/[\ue000\ue001]/g, "\ufffd");
  // Read twice: the first pass finds the tags the text closes, for the prose-like ones.
  return renderNodes(parseHtml(clean, parseHtml(clean).closings).nodes, "block", "html", tableLabel);
}
