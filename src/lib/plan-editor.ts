/**
 * The Create planner's text editing, kept PURE so it is testable without a
 * browser (src/components/coding/PlanField.tsx draws it).
 *
 * The planner's text IS Markdown — what the assistant reads, what the run's
 * whole-goal window renders back, and what a paste from anywhere already is —
 * while its field always looks like the finished page. These helpers say what
 * each part of the text is drawn as (`planMarkup`) and give it the keys of a
 * text editor: a list that continues itself on Enter and ends on an empty
 * item, Tab and Shift+Tab to indent a list, bold and italics, bullets.
 *
 * Every edit takes the text and the selection and returns the new text and
 * the new selection; the field applies both. Nothing here touches the DOM.
 */

export interface EditResult {
  value: string;
  selectionStart: number;
  selectionEnd: number;
}

/** A list item's leading part: indent, marker (`-`, `*`, `+`, `1.`, `1)`), an optional checkbox. */
const LIST_LINE = /^(\s*)([-*+]|\d{1,4}[.)])(\s+)(\[[ xX]\]\s+)?/;

const INDENT = "  ";

// ── The text as it is drawn ──────────────────────────────────────────────────

/** A styled run inside a line. `start`..`end` is what is read; the rest are its signs, which are not drawn. */
export interface InlineMark {
  kind: "strong" | "em" | "code" | "link" | "image";
  from: number;
  to: number;
  start: number;
  end: number;
}

export interface LineMark {
  from: number;
  to: number;
  kind: "text" | "heading" | "bullet" | "number" | "check" | "quote" | "code";
  /** A heading's level from 1; a list item's depth from 0. */
  level: number;
  /** Where the line's own text starts: past its `## `, `- `, `1. `, `- [ ] ` or `> `. */
  body: number;
  /** A number as typed ("1."), a box's content (" " or "x"); empty for the rest. */
  sign: string;
  /** Outer runs before the ones inside them. */
  inline: InlineMark[];
}

/**
 * Code, a picture, a link, bold (`**`, `__`) and italics (`*`, `_`). A sign
 * that opens stands before a letter, never after a backslash; a star between
 * two digits is a sum (`5*3*2`), and an underscore inside a word is a name
 * (`snake_case`). A space before the CLOSING sign is allowed, or a bold being
 * typed would fall apart at every space.
 */
const INLINE = new RegExp([
  /`([^`\n]+)`/u,
  /\[image \d+\]/u,
  /\[[^\]\n]+\]\([^)\s]+\)/u,
  /(?<!\\)(?<!\p{N}(?=\*\*\p{N}))\*\*(?=\S)(?!\*\*)(.+?)\*\*(?!\*)/u,
  /(?<![\\\p{L}\p{N}_])__(?=[^\s_])(.+?)__(?![\p{L}\p{N}_])/u,
  /(?<![\\*])(?<!\p{N}(?=\*\p{N}))\*(?=[^\s*])([^*]+)\*(?!\*)/u,
  /(?<![\\\p{L}\p{N}_])_(?=[^\s_])(.+?)_(?![\p{L}\p{N}_])/u,
].map((r) => r.source).join("|"), "gu");
/** A line longer than this is no sentence anyone styles: only its pictures are read. */
const INLINE_MAX = 5_000;

function inlineMarks(text: string, at: number, out: InlineMark[], picturesOnly = false): void {
  for (const m of text.matchAll(picturesOnly || text.length > INLINE_MAX ? /\[image \d+\]/g : INLINE)) {
    const from = at + m.index;
    const to = from + m[0].length;
    const [, code, stars, lines, star, line] = m;
    if (code !== undefined) out.push({ kind: "code", from, to, start: from + 1, end: to - 1 });
    else if (stars ?? lines) {
      out.push({ kind: "strong", from, to, start: from + 2, end: to - 2 });
      inlineMarks(stars ?? lines, from + 2, out);
    } else if (star ?? line) {
      out.push({ kind: "em", from, to, start: from + 1, end: to - 1 });
      inlineMarks(star ?? line, from + 1, out);
    } else if (m[0].startsWith("[image ")) out.push({ kind: "image", from, to, start: from, end: to });
    else out.push({ kind: "link", from, to, start: from + 1, end: from + m[0].indexOf("](") });
  }
}

/** What every line of the plan is drawn as. */
export function planMarkup(text: string): LineMark[] {
  let from = 0;
  let fence = "";
  return text.split("\n").map((line) => {
    const mark: LineMark = { from, to: from + line.length, kind: "text", level: 0, body: from, sign: "", inline: [] };
    from += line.length + 1;
    const edge = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence || edge) {
      mark.kind = "code";
      if (!fence) fence = edge ?? "";
      else if (edge?.startsWith(fence)) fence = "";
      inlineMarks(line, mark.from, mark.inline, true);
      return mark;
    }
    const list = LIST_LINE.exec(line);
    const heading = list ? null : /^\s{0,3}(#{1,6})\s+/.exec(line);
    const quote = list || heading ? null : /^\s{0,3}>(?:\s|$)/.exec(line);
    if (list) {
      const [, indent, marker, , box] = list;
      mark.level = Math.min(6, Math.floor(indent.replace(/\t/g, INDENT).length / INDENT.length));
      mark.kind = box ? "check" : /^\d/.test(marker) ? "number" : "bullet";
      mark.sign = box ? box[1].toLowerCase() : /^\d/.test(marker) ? marker : "";
    } else if (heading) {
      mark.kind = "heading";
      mark.level = heading[1].length;
    } else if (quote) mark.kind = "quote";
    mark.body += (list ?? heading ?? quote)?.[0].length ?? 0;
    inlineMarks(text.slice(mark.body, mark.to), mark.body, mark.inline);
    return mark;
  });
}

// ── The keys ─────────────────────────────────────────────────────────────────

function lineStartOf(value: string, pos: number): number {
  return value.lastIndexOf("\n", pos - 1) + 1;
}

function lineEndOf(value: string, pos: number): number {
  const end = value.indexOf("\n", pos);
  return end === -1 ? value.length : end;
}

/**
 * Enter inside a list item: continue the list on the next line (the next
 * number, an unchecked box for a checklist), or — on an item with nothing
 * after its marker — end the list by clearing that marker. Null when the
 * caret is not on a list line, or a selection spans text: a plain new line.
 */
export function continueList(value: string, selectionStart: number, selectionEnd: number): EditResult | null {
  if (selectionStart !== selectionEnd) return null;
  const start = lineStartOf(value, selectionStart);
  const line = value.slice(start, lineEndOf(value, selectionStart));
  const m = LIST_LINE.exec(line);
  if (!m) return null;
  // The caret must be past the marker: Enter in front of it is a plain line.
  if (selectionStart - start < m[0].length) return null;
  const [whole, indent, marker, gap, box] = m;
  if (line.slice(whole.length).trim() === "") {
    // An empty item ends the list: the marker goes, the line stays.
    const next = value.slice(0, start) + value.slice(start + whole.length);
    return { value: next, selectionStart: start, selectionEnd: start };
  }
  const num = /^(\d+)([.)])$/.exec(marker);
  const nextMarker = num ? `${Number(num[1]) + 1}${num[2]}` : marker;
  const insert = `\n${indent}${nextMarker}${gap}${box ? "[ ] " : ""}`;
  const next = value.slice(0, selectionStart) + insert + value.slice(selectionEnd);
  const caret = selectionStart + insert.length;
  return { value: next, selectionStart: caret, selectionEnd: caret };
}

/**
 * Tab / Shift+Tab: indent or outdent every line the selection touches by two
 * spaces. Null when the caret sits on a line that is not a list item and
 * nothing is selected — Tab then leaves the editor, as it should.
 */
export function indentLines(value: string, selectionStart: number, selectionEnd: number, outdent: boolean): EditResult | null {
  const start = lineStartOf(value, selectionStart);
  const end = lineEndOf(value, selectionEnd);
  const block = value.slice(start, end);
  if (selectionStart === selectionEnd && !LIST_LINE.test(block)) return null;
  const lines = block.split("\n");
  let firstDelta = 0;
  let total = 0;
  const changed = lines.map((l, i) => {
    let out: string;
    if (outdent) {
      const cut = l.startsWith(INDENT) ? INDENT.length : l.startsWith(" ") || l.startsWith("\t") ? 1 : 0;
      out = l.slice(cut);
      if (i === 0) firstDelta = -cut;
      total -= cut;
    } else {
      out = INDENT + l;
      if (i === 0) firstDelta = INDENT.length;
      total += INDENT.length;
    }
    return out;
  });
  const next = value.slice(0, start) + changed.join("\n") + value.slice(end);
  return {
    value: next,
    selectionStart: Math.max(start, selectionStart + firstDelta),
    selectionEnd: Math.max(start, selectionEnd + total),
  };
}

/**
 * Ctrl+B and Ctrl+I: `sign` round every line's part of the selection, or off
 * again when all of it already has it. With nothing selected the placeholder
 * is inserted and selected, so typing replaces it; at the end of a styled run
 * the caret steps out of it, so what is typed next is plain.
 */
export function toggleInline(value: string, selectionStart: number, selectionEnd: number, sign: "**" | "_", placeholder: string): EditResult {
  const kind = sign === "**" ? "strong" : "em";
  const lines = planMarkup(value);
  // Inside a word an underscore is only an underscore; a star is italics there.
  const signFor = (from: number, to: number) => (sign === "_" && (/[\p{L}\p{N}_]$/u.test(value.slice(0, from)) || /^[\p{L}\p{N}_]/u.test(value.slice(to))) ? "*" : sign);
  // Bold and italics nest in each other; a picture, a link or code is styled whole or not at all.
  const whole = (m: InlineMark) => m.kind !== "strong" && m.kind !== "em";
  const edits: { from: number; to: number; insert: string }[] = [];
  const off = (m: InlineMark) => edits.push({ from: m.from, to: m.start, insert: "" }, { from: m.end, to: m.to, insert: "" });

  if (selectionStart === selectionEnd) {
    const inside = lines.flatMap((l) => l.inline).find((m) => m.kind === kind && m.start <= selectionStart && selectionStart <= m.end);
    const closed = lines.some((l) => (l.kind === "code" && l.from <= selectionStart && selectionStart <= l.to) || l.inline.some((m) => whole(m) && m.from < selectionStart && selectionStart < m.to));
    if (closed) return { value, selectionStart, selectionEnd };
    if (inside && selectionStart === inside.end) return { value, selectionStart: inside.to, selectionEnd: inside.to };
    if (inside) off(inside);
    else {
      const s = signFor(selectionStart, selectionStart);
      const at = selectionStart + s.length;
      return { value: value.slice(0, selectionStart) + s + placeholder + s + value.slice(selectionStart), selectionStart: at, selectionEnd: at + placeholder.length };
    }
  } else {
    const parts = lines.flatMap((l) => {
      let from = Math.max(selectionStart, l.body);
      let to = Math.min(selectionEnd, l.to);
      while (from < to && /\s/.test(value[from])) from += 1;
      while (to > from && /\s/.test(value[to - 1])) to -= 1;
      if (from >= to || l.kind === "code") return [];
      // A run half inside the selection is taken whole: its signs and the new ones must not cross.
      for (const m of l.inline) {
        if (m.from < to && m.to > from && (whole(m) || from < m.start || to > m.end)) { from = Math.min(from, m.from); to = Math.max(to, m.to); }
      }
      const own = l.inline.filter((m) => m.kind === kind && m.from < to && m.to > from);
      return [{ from, to, own, done: own.some((m) => m.from <= from && m.to >= to) }];
    });
    const all = parts.every((p) => p.done);
    for (const p of parts) {
      if (all) p.own.forEach(off);
      else if (!p.done) {
        const s = signFor(p.from, p.to);
        edits.push({ from: p.from, to: p.from, insert: s });
        p.own.forEach(off);
        edits.push({ from: p.to, to: p.to, insert: s });
      }
    }
  }
  let next = "";
  let at = 0;
  let start = selectionStart;
  let end = selectionEnd;
  // A run inside another of its kind: its signs were queued after the outer closing one.
  edits.sort((a, b) => a.from - b.from);
  for (const e of edits) {
    next += value.slice(at, e.from) + e.insert;
    at = e.to;
    const delta = e.insert.length - (e.to - e.from);
    if (e.from <= selectionStart) start += e.insert ? delta : -Math.min(e.to, selectionStart) + e.from;
    if (e.from < selectionEnd) end += e.insert ? delta : -Math.min(e.to, selectionEnd) + e.from;
  }
  return { value: next + value.slice(at), selectionStart: start, selectionEnd: Math.max(start, end) };
}

/** What a line already starts with: a heading, a quote, a list item of any kind. */
const ANY_PREFIX = /^(\s*)(?:#{1,6}\s+|>\s?|(?:[-*+]|\d{1,4}[.)])\s+(?:\[[ xX]\]\s+)?)/;

/**
 * Turn every line the selection touches into a bulleted item — or, when every
 * one of them already is one, take the bullets off again (a toolbar button
 * toggles). A line in another style is converted rather than given a second
 * marker.
 */
export function toggleBullets(value: string, selectionStart: number, selectionEnd: number): EditResult {
  const start = lineStartOf(value, selectionStart);
  const end = lineEndOf(value, selectionEnd);
  const lines = value.slice(start, end).split("\n");
  const content = lines.filter((l) => l.trim() !== "");
  const remove = content.length > 0 && content.every((l) => /^\s*[-*+]\s+(?!\[[ xX]\])/.test(l));
  const changed = lines.map((l) => {
    if (l.trim() === "" && lines.length > 1) return l;
    const m = ANY_PREFIX.exec(l);
    const indent = m ? m[1] : (/^\s*/.exec(l)?.[0] ?? "");
    const body = m ? l.slice(m[0].length) : l.slice(indent.length);
    return indent + (remove ? "" : "- ") + body;
  });
  const joined = changed.join("\n");
  const next = value.slice(0, start) + joined + value.slice(end);
  // One line, nothing selected: the caret stays on its letter, or after the marker.
  if (selectionStart === selectionEnd && lines.length === 1) {
    const caret = start + Math.max(joined.length - (end - selectionStart), LIST_LINE.exec(joined)?.[0].length ?? 0);
    return { value: next, selectionStart: caret, selectionEnd: caret };
  }
  return { value: next, selectionStart: start, selectionEnd: start + joined.length };
}

/** Insert inline text at the caret, replacing any selection. */
export function insertText(value: string, selectionStart: number, selectionEnd: number, text: string): EditResult {
  const next = value.slice(0, selectionStart) + text + value.slice(selectionEnd);
  const caret = selectionStart + text.length;
  return { value: next, selectionStart: caret, selectionEnd: caret };
}

// ── Reference pictures ───────────────────────────────────────────────────────

/** The token a picture is referred to by in the brief: `[image 2]`. */
export function imageToken(n: number): string {
  return `[image ${n}]`;
}

/** Every picture the text names, as the field draws them: a token inside `code` is only words. */
function pictureTokens(text: string): { from: number; to: number; n: number }[] {
  return planMarkup(text).flatMap((l) => l.inline).filter((m) => m.kind === "image").map(({ from, to }) => ({ from, to, n: Number(text.slice(from + 7, to - 1)) }));
}

/**
 * Pictures added where the caret is. One inside `code` puts them after it, and
 * one between two loose backticks at the end of its line: there their tokens
 * would be words, and the pictures would be neither drawn nor sent.
 */
export function insertPictures(value: string, selectionStart: number, selectionEnd: number, tokens: string): EditResult {
  const put = (from: number, to: number) => insertText(value, from, to, (from > 0 && !/\s$/.test(value.slice(0, from)) ? " " : "") + tokens + " ");
  const code = planMarkup(value).flatMap((l) => l.inline).find((m) => m.kind === "code" && m.from < selectionStart && selectionStart < m.to);
  const next = code ? put(code.to, code.to) : put(selectionStart, selectionEnd);
  const last = next.selectionStart - 1;
  if (pictureTokens(next.value).some((p) => p.to === last)) return next;
  const end = lineEndOf(value, selectionEnd);
  return put(end, end);
}

/** The numbers of the pictures the text names. */
export function namedPictures(text: string): Set<number> {
  return new Set(pictureTokens(text).map((p) => p.n));
}

/**
 * The text and its pictures as they leave the field — for the draft and for
 * the message. In the field a picture keeps the number it was added with, so
 * an undo brings it back; here only the ones the text names and the box has
 * staged are left, numbered from 1 in the order they were added. A token of a
 * picture the box does not have goes, with ONE space beside it; words that
 * only look like a picture (`[image 7]` of two) stay as typed.
 */
export function settlePictures<P extends { path: string }>(text: string, pictures: readonly P[]): { text: string; pictures: P[] } {
  const tokens = pictureTokens(text);
  const named = new Set(tokens.map((p) => p.n));
  const kept = pictures.filter((p, i) => p.path && named.has(i + 1));
  let out = "";
  let at = 0;
  for (const { from, to, n } of tokens) {
    const picture = pictures[n - 1];
    if (!picture) continue;
    const before = text.slice(at, from);
    at = to;
    if (picture.path) out += before + imageToken(kept.indexOf(picture) + 1);
    else if (before.endsWith(" ")) out += before.slice(0, -1);
    else {
      out += before;
      if (text[to] === " ") at += 1;
    }
  }
  return { text: out + text.slice(at), pictures: kept };
}

/** A saved plan's text with every picture in it: one the text does not name is put at its end. */
export function placePictures(text: string, count: number): string {
  const named = namedPictures(text);
  const loose = Array.from({ length: count }, (_, i) => i + 1).filter((n) => !named.has(n)).map(imageToken);
  return loose.length === 0 ? text : `${text}${text && !text.endsWith("\n") ? "\n" : ""}${loose.join(" ")} `;
}

/** A clipboard's HTML as plain words: a line per block, and nothing of its looks, scripts or handlers. */
export function htmlToText(html: string): string {
  // Parsed into a document of its own: nothing in it runs or loads.
  const doc = new DOMParser().parseFromString(html, "text/html");
  doc.querySelectorAll("script, style, template, noscript, head").forEach((el) => el.remove());
  const words = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  while (words.nextNode()) {
    const node = words.currentNode as Text;
    // White space in the source is one space, but for a listing's own.
    node.data = node.parentElement?.closest("pre") ? node.data.replace(/ /g, "\u00a0") : node.data.replace(/\s+/g, " ");
  }
  doc.querySelectorAll("br").forEach((el) => el.replaceWith("\n"));
  doc.querySelectorAll("td, th").forEach((el) => el.append(" "));
  doc.querySelectorAll("p, div, li, tr, pre, blockquote, h1, h2, h3, h4, h5, h6").forEach((el) => el.append("\n"));
  return (doc.body.textContent ?? "").replace(/ *\n */g, "\n").replace(/\n{3,}/g, "\n\n").trim().replace(/\u00a0/g, " ");
}
