import React, { useState } from "react";
import { renderInline, renderText } from "@/lib/chat-markdown";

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
 * hr, br, b/strong, i/em, code, kbd, sub/sup, a (http/https only) and img
 * (http/https only; a picture is drawn as its img), and basic tables. Only
 * href, src, alt, width, height and open are read from a tag: no event
 * handler, no style, no class. Comments are hidden. script, style, iframe,
 * object, embed (and the like) go with what is inside them; any other HTML
 * tag goes and its text stays. A name that is not an HTML tag (`<serial>`,
 * `<branch>`) is text, as it was. Code — fenced or in backticks — is never
 * read for tags.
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
const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"];
const BLOCK_TAGS = new Set([
  "details", "summary", "dl", "dt", "dd", "p", ...HEADINGS, "ul", "ol", "li", "blockquote", "pre", "hr",
  "table", "thead", "tbody", "tfoot", "tr", "td", "th",
  // Not drawn as themselves, but a line break around their text.
  "div", "section", "article", "aside", "header", "footer", "main", "nav", "figure", "figcaption", "center", "address",
]);
const INLINE_TAGS = new Set([
  "b", "strong", "i", "em", "code", "kbd", "sub", "sup", "br", "a", "img", "picture", "source", "wbr",
  // Not drawn as themselves: their text stays in the line.
  "span", "font", "small", "big", "u", "s", "strike", "del", "ins", "mark", "abbr", "cite", "q", "samp", "var", "tt",
]);
/** Dropped with everything inside them. */
const DROPPED_TAGS = new Set(["script", "style", "iframe", "object", "embed", "noscript", "template", "svg", "math"]);
const VOID_TAGS = new Set(["br", "hr", "img", "source", "wbr"]);
const KEPT_ATTRS = new Set(["href", "src", "alt", "width", "height", "open"]);
/** Opening one of these closes an open one of `closes` above the nearest `scope`, as HTML's implied end tags do. */
const IMPLIED_ENDS: Record<string, { closes: string[]; scope: string[] }> = {
  li: { closes: ["li"], scope: ["ul", "ol"] },
  dt: { closes: ["dt", "dd"], scope: ["dl"] },
  dd: { closes: ["dt", "dd"], scope: ["dl"] },
  tr: { closes: ["tr"], scope: ["table", "thead", "tbody", "tfoot"] },
  td: { closes: ["td", "th"], scope: ["tr", "table"] },
  th: { closes: ["td", "th"], scope: ["tr", "table"] },
  p: { closes: ["p"], scope: [] },
};
/** Deeper than this, a tag is dropped and its text kept: the tree is walked recursively. */
const MAX_DEPTH = 40;

/** The renderer's own fence rule (chat-markdown's FENCE_RE and closesFence). */
const FENCE_RE = /^\s*(`{3,}|~{3,})/;
function closesFence(line: string, open: string): boolean {
  const run = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
  return !!run && run[0] === open[0] && run.length >= open.length;
}
/** renderInline's code span. */
const CODE_SPAN_AT = /`[^`\n]+`/y;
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
  if (!BLOCK_TAGS.has(name) && !INLINE_TAGS.has(name) && !DROPPED_TAGS.has(name)) return null;
  TAG_REST_AT.lastIndex = TAG_NAME_AT.lastIndex;
  const rest = TAG_REST_AT.exec(text);
  if (!rest) return null;
  const attrs: Record<string, string> = {};
  for (const attr of rest[1].matchAll(ATTR_RE)) {
    const key = attr[1].toLowerCase();
    if (KEPT_ATTRS.has(key) && !(key in attrs)) attrs[key] = decodeEntities(attr[2] ?? attr[3] ?? attr[4] ?? "");
  }
  return { name, closing: head[1] === "/", selfClosing: rest[2] === "/", attrs, end: TAG_REST_AT.lastIndex };
}

/** The text as a tree of known tags; everything else is text. */
function parseHtml(text: string): HtmlNode[] {
  const root: HtmlElement = { tag: "", attrs: {}, children: [] };
  const stack = [root];
  let buffer = "";
  const flush = () => {
    if (buffer) stack[stack.length - 1].children.push(buffer);
    buffer = "";
  };
  let i = 0;
  let lineStart = true;
  while (i < text.length) {
    if (lineStart) {
      lineStart = false;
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
        lineStart = true;
        continue;
      }
    }
    SPECIAL_RE.lastIndex = i;
    const special = SPECIAL_RE.exec(text);
    const at = special ? special.index : text.length;
    buffer += text.slice(i, at);
    i = at;
    if (!special) break;
    const ch = text[at];
    if (ch === "\n") {
      buffer += ch;
      i++;
      lineStart = true;
      continue;
    }
    if (ch === "`") {
      CODE_SPAN_AT.lastIndex = at;
      const span = CODE_SPAN_AT.exec(text);
      if (span) {
        flush();
        stack[stack.length - 1].children.push({ tag: CODE_SPAN, attrs: {}, children: [span[0]] });
        i = CODE_SPAN_AT.lastIndex;
      } else {
        buffer += ch;
        i++;
      }
      continue;
    }
    if (text.startsWith("<!--", at)) {
      // A comment is hidden; one that never closes is text.
      const close = text.indexOf("-->", at + 4);
      if (close !== -1) {
        i = close + 3;
        continue;
      }
    }
    const tag = readTag(text, at);
    if (!tag) {
      buffer += ch;
      i++;
      continue;
    }
    flush();
    i = tag.end;
    if (tag.closing) {
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (stack[depth].tag === tag.name) {
          stack.length = depth;
          break;
        }
      }
      continue;
    }
    if (DROPPED_TAGS.has(tag.name)) {
      if (!tag.selfClosing) {
        const close = new RegExp(`</${tag.name}\\s*>`, "ig");
        close.lastIndex = i;
        const found = close.exec(text);
        if (found) i = found.index + found[0].length;
      }
      continue;
    }
    const element: HtmlElement = { tag: tag.name, attrs: tag.attrs, children: [] };
    const implied = IMPLIED_ENDS[tag.name];
    if (implied) {
      for (let depth = stack.length - 1; depth > 0; depth--) {
        if (implied.closes.includes(stack[depth].tag)) {
          stack.length = depth;
          break;
        }
        if (implied.scope.includes(stack[depth].tag) || !implied.scope.length) break;
      }
    }
    if (VOID_TAGS.has(tag.name) || tag.selfClosing) {
      stack[stack.length - 1].children.push(element);
    } else if (stack.length <= MAX_DEPTH) {
      stack[stack.length - 1].children.push(element);
      stack.push(element);
    }
  }
  flush();
  return root.children;
}

/** `<\ue000n\ue001>`: an inline element held in a stretch of Markdown. The `<` ends a bare URL before it. */
const PLACEHOLDER_SPLIT_RE = /<\ue000(\d+)\ue001>/;
const placeholder = (n: number) => `<\ue000${n}\ue001>`;

/**
 * What the Markdown renderer drew, with the held elements put back and the
 * entities decoded — not in code, which keeps its text as written.
 */
function fill(node: React.ReactNode, held: React.ReactNode[], decode = true): React.ReactNode {
  if (typeof node === "string") {
    if (!node.includes("\ue000")) return decode ? decodeEntities(node) : node;
    return node.split(PLACEHOLDER_SPLIT_RE).map((part, i) => (i % 2 ? held[Number(part)] : decode ? decodeEntities(part) : part));
  }
  if (Array.isArray(node)) return node.map((child) => fill(child, held, decode));
  if (!React.isValidElement(node)) return node;
  const props = node.props as Record<string, unknown>;
  const inCode = !decode || node.type === "code" || node.type === "pre";
  const changed: Record<string, unknown> = {};
  // `text` and `link`: chat-markdown's LinkGate carries a link's words there.
  for (const name of ["text", "link"]) {
    if (name in props) changed[name] = fill(props[name] as React.ReactNode, held, !inCode);
  }
  if (!("children" in props)) return Object.keys(changed).length ? React.cloneElement(node, changed) : node;
  // Handed back as arguments, the way JSX passes several children: a list
  // item's marker and text carry no keys, and need none there.
  const children = fill(props.children as React.ReactNode, held, !inCode);
  return Array.isArray(children) ? React.cloneElement(node, changed, ...children) : React.cloneElement(node, changed, children);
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
 * An image from the text. The box's content policy allows few image hosts, so
 * one that does not load leaves its alt text in its place (a severity badge
 * still reads "Minor"), never a broken-image box.
 */
function HtmlImage({ src, alt, width, height }: { src: string; alt: string; width?: number; height?: number }) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return alt ? <span className="inline-block rounded border border-white/15 px-1 align-middle text-[0.85em] leading-tight">{alt}</span> : null;
  }
  return (
    // eslint-disable-next-line @next/next/no-img-element -- a third-party image named by the text, no next/image loader on the box
    <img
      src={src}
      alt={alt}
      width={width}
      height={height}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="inline-block max-w-full align-middle"
      onError={() => setFailed(true)}
    />
  );
}

const CELL = "px-2 py-1 border border-white/10 text-left align-top";

function renderElement(element: HtmlElement, key: string, tableLabel: string, raw: boolean): React.ReactNode {
  const kids = (flow: Flow) => renderNodes(element.children, raw ? "raw" : flow, key, tableLabel);
  const only = (tags: string[]) => element.children.filter((child): child is HtmlElement => typeof child !== "string" && tags.includes(child.tag));
  const tag = element.tag;
  if (HEADINGS.includes(tag)) {
    return React.createElement(tag, { key, className: "font-semibold text-[var(--text-primary)] mt-2 mb-0.5" }, kids("inline"));
  }
  switch (tag) {
    case CODE_SPAN: {
      const span = element.children[0] as string;
      return <React.Fragment key={key}>{raw ? span : renderInline(span, key)}</React.Fragment>;
    }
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
    case "table": {
      // Rows written straight into the table go into a body of their own.
      const sections: React.ReactNode[] = [];
      let loose: HtmlElement[] = [];
      const flushLoose = () => {
        if (loose.length) sections.push(<tbody key={`${key}-t${sections.length}`}>{loose.map((row, i) => renderElement(row, `${key}-t${sections.length}-${i}`, tableLabel, raw))}</tbody>);
        loose = [];
      };
      for (const child of only(["thead", "tbody", "tfoot", "tr"])) {
        if (child.tag === "tr") {
          loose.push(child);
        } else {
          flushLoose();
          sections.push(renderElement(child, `${key}-t${sections.length}`, tableLabel, raw));
        }
      }
      flushLoose();
      return (
        <div key={key} role="region" aria-label={tableLabel} tabIndex={0} className="my-1 max-w-full overflow-x-auto">
          <table className="text-xs border-collapse">{sections}</table>
        </div>
      );
    }
    case "thead":
    case "tbody":
    case "tfoot":
      return React.createElement(tag, { key }, only(["tr"]).map((row, i) => renderElement(row, `${key}-${i}`, tableLabel, raw)));
    case "tr":
      return <tr key={key}>{only(["td", "th"]).map((cell, i) => renderElement(cell, `${key}-${i}`, tableLabel, raw))}</tr>;
    case "td":
      return <td key={key} className={CELL}>{kids("block")}</td>;
    case "th":
      return <th key={key} className={`${CELL} font-semibold`}>{kids("block")}</th>;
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
      return <kbd key={key} className="rounded border border-white/20 px-1 font-mono text-[0.9em]">{kids("raw")}</kbd>;
    case "a": {
      // The words of a link are drawn as written: Markdown would link a URL in them again.
      const href = httpUrl(element.attrs.href);
      return href
        ? <a key={key} href={href} target="_blank" rel="noopener noreferrer" className="text-[#f97316] underline">{kids("raw")}</a>
        : <span key={key}>{kids("raw")}</span>;
    }
    case "img": {
      const src = httpUrl(element.attrs.src);
      const alt = element.attrs.alt ?? "";
      const size = (value: string | undefined) => (value && /^\d{1,4}$/.test(value) ? Number(value) : undefined);
      if (!src) return alt ? <span key={key}>{alt}</span> : null;
      return <HtmlImage key={key} src={src} alt={alt} width={size(element.attrs.width)} height={size(element.attrs.height)} />;
    }
    case "picture": {
      const image = firstImage(element);
      return image ? renderElement(image, key, tableLabel, raw) : null;
    }
    case "source":
    case "wbr":
      return null;
    default:
      // An HTML tag outside the allow-list: the tag goes, its text stays.
      return BLOCK_TAGS.has(tag) ? <div key={key}>{kids("block")}</div> : <React.Fragment key={key}>{kids("inline")}</React.Fragment>;
  }
}

/** renderText for a run's summary, with the HTML in it drawn (see the top of this file). */
export function renderSummaryText(text: string, tableLabel = "Table"): React.ReactNode {
  // The placeholder characters are this renderer's own: never taken from the text.
  return renderNodes(parseHtml(text.replace(/[\ue000\ue001]/g, "\ufffd")), "block", "html", tableLabel);
}
