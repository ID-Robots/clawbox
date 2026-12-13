/**
 * The "Highlights" of a ClawBox release, read out of its release notes
 * (TASK-1205).
 *
 * ONE parser for both places the notes live: `RELEASE-NOTES-<version>.md` in
 * the checkout and the GitHub release body for the tag, which is the same
 * Markdown pasted (v4.0.0, v4.1.0). Client-safe and pure, so the route, the
 * cache and the tests read the same rules.
 *
 * What it reads is the `## Highlights` section's top-level bullets, in the two
 * shapes the releases have used:
 *
 *   - **More of the phone for the chat.** On a phone the chat opens …   (4.0 to 4.5)
 *   - **Hermes edition** — a single-harness SKU locked at install time …  (3.9)
 *
 * A bullet wraps over indented lines; those are joined back into one. Nested
 * bullets are left out — a highlight is a sentence or two, not a tree.
 *
 * What comes out is PLAIN TEXT: bold, code, links and HTML are reduced to their
 * words and each field is capped, because the update screen renders it as text
 * inside a narrow panel and the body came from the network. A release without
 * a Highlights section (the older "What's Changed" PR lists) answers none, and
 * the caller shows its generic line — never a PR list dressed up as highlights.
 *
 * A bullet may carry ONE clip (TASK-3164): a line under it made only of
 * Markdown images, the clip first and its poster after it —
 *
 *   - **Record the screen.** One click records the desktop …
 *     ![Record the screen](https://docs.clawbox.com/whats-new/4.4.3/record-screen.webm) ![](https://docs.clawbox.com/whats-new/4.4.3/record-screen.webp)
 *
 * Only files under `https://docs.clawbox.com/whats-new/<version>/` are taken
 * (`MEDIA_BASE`); any other address on that line is ignored, and the line never
 * reaches the text.
 */

/** A highlight's clip: a video (webm, mp4) or an animated picture (webp, gif). */
export interface ReleaseMedia {
  src: string;
  /** A still `.webp` shown before the clip plays, and instead of it with motion off. */
  poster?: string;
  kind: "video" | "image";
}

export interface ReleaseHighlight {
  /** The bold lead of the bullet, without its closing full stop. May be empty. */
  title: string;
  /** The rest of the bullet. May be empty. */
  body: string;
  /** The clip under the bullet, from `MEDIA_BASE` only, or null. */
  media: ReleaseMedia | null;
}

/** The one place a release's clips are taken from: `<MEDIA_BASE><version>/<file>`. */
export const MEDIA_BASE = "https://docs.clawbox.com/whats-new/";
/** Far longer than `<MEDIA_BASE>4.4.3/<a long slug>.webm`; anything past it is not a clip address. */
export const MAX_MEDIA_URL_CHARS = 200;
/** A media line holds a clip and its poster; past this it is not one. */
const MAX_MEDIA_LINE_CHARS = 4 * MAX_MEDIA_URL_CHARS;
/** A line made only of Markdown images. */
const MEDIA_LINE = /^\s*(?:!\[[^\]]*\]\([^)\s]*\)\s*)+$/;
const MEDIA_FILE = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/([A-Za-z0-9][A-Za-z0-9_-]*)\.(webm|mp4|webp|gif)$/;

/** The file's extension when `url` is a clip file directly under `<base><version>/`, else null. */
function mediaExtension(url: unknown, base: string): string | null {
  if (typeof url !== "string" || url.length > MAX_MEDIA_URL_CHARS || !url.startsWith(base)) return null;
  const match = MEDIA_FILE.exec(url.slice(base.length));
  return match ? match[3] : null;
}

/**
 * A clip off a media line's addresses: the first video, else the first
 * animated picture; its poster is the first `.webp` after it.
 */
export function mediaFromUrls(urls: readonly string[], base: string = MEDIA_BASE): ReleaseMedia | null {
  const allowed = urls.map((src) => ({ src, ext: mediaExtension(src, base) })).filter((item) => item.ext);
  const video = allowed.findIndex((item) => item.ext === "webm" || item.ext === "mp4");
  if (video >= 0) {
    const poster = allowed.slice(video + 1).find((item) => item.ext === "webp");
    return poster ? { src: allowed[video].src, poster: poster.src, kind: "video" } : { src: allowed[video].src, kind: "video" };
  }
  const picture = allowed.findIndex((item) => item.ext === "webp" || item.ext === "gif");
  if (picture < 0) return null;
  const still = allowed.slice(picture + 1).find((item) => item.ext === "webp");
  return still ? { src: allowed[picture].src, poster: still.src, kind: "image" } : { src: allowed[picture].src, kind: "image" };
}

/**
 * A stored or wired clip, checked again against `base` — null for anything
 * else, so a clip cached under another base never comes back.
 */
export function checkReleaseMedia(value: unknown, base: string = MEDIA_BASE): ReleaseMedia | null {
  if (typeof value !== "object" || value === null) return null;
  const media = value as Partial<ReleaseMedia>;
  if (typeof media.src !== "string" || (media.poster !== undefined && typeof media.poster !== "string")) return null;
  const checked = mediaFromUrls(media.poster ? [media.src, media.poster] : [media.src], base);
  return checked && checked.src === media.src && checked.kind === media.kind && checked.poster === media.poster ? checked : null;
}

/** The addresses of a media line's images. */
function mediaLineUrls(line: string): string[] {
  return [...line.slice(0, MAX_MEDIA_LINE_CHARS).matchAll(/!\[[^\]]*\]\(([^)\s]*)\)/g)].map((match) => match[1]);
}

/**
 * A panel shows a handful and links to the rest: the update screen's step list
 * stays the thing to read. The 4.5 notes list three, the 4.4 notes five, the
 * 4.3 notes eleven (the first seven are the headline features), the 4.2 notes
 * seven, the 4.1 notes four, the 4.0 notes eight.
 */
export const MAX_HIGHLIGHTS = 7;
/** Longer than any title the notes have used, short enough for one line or two. */
export const MAX_TITLE_CHARS = 120;
/** Two or three sentences — the longest 4.1 to 4.3 highlights are about 200. */
export const MAX_BODY_CHARS = 360;
/**
 * How much of one bullet's Markdown is read at all. Well past what the capped
 * title and body can show, and a bound on the inline regexes (a lazy match
 * against a back-reference is quadratic in the worst case) for a body that
 * came off the network.
 */
export const MAX_ITEM_SOURCE_CHARS = 4 * (MAX_TITLE_CHARS + MAX_BODY_CHARS);

/** `## Highlights`, `### Highlights`, `## Highlights of 4.1` — any level below the title. */
const HIGHLIGHTS_HEADING = /^#{2,6}\s+highlights\b/i;
const ANY_HEADING = /^#{1,6}\s/;
/** A top-level bullet: `- `, `* ` or `+ ` at column 0 (up to one stray space). */
const TOP_BULLET = /^ ?[-*+]\s+(.*)$/;
/** A bullet nested under another one. */
const NESTED_BULLET = /^\s{2,}[-*+]\s+/;

/** `text` cut to `max` characters at a word boundary where one is near, with an ellipsis. */
export function capText(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.—–-]+$/, "")}…`;
}

/**
 * Every HTML tag removed, repeated until a pass removes nothing — so no
 * removal can leave a tag spliced together from the text around the one it
 * took out (`<scr<b>ipt>`). The input is bounded by `MAX_ITEM_SOURCE_CHARS`
 * and every pass that changes it shortens it, so the loop ends.
 */
export function stripTags(text: string): string {
  let previous: string;
  do {
    previous = text;
    text = text.replace(/<[^>]*>/g, "");
  } while (text !== previous);
  return text;
}

/**
 * Markdown inline syntax reduced to the words it wraps.
 *
 * Not a Markdown renderer: it removes what the release notes actually use —
 * bold, italics, code spans, links, images, HTML tags and a few entities — so
 * the panel never shows a literal `**` or a raw URL, and nothing in the body
 * can become markup. A code span's content is kept VERBATIM: the 4.0 notes
 * name `<boxHandle>.clawbox.tech`, which is not an HTML tag. Entities are
 * decoded last, after the tags are gone, to the characters they name — the
 * result is text for a text node (`&lt;ok&gt;` reads `<ok>`), never HTML.
 */
export function plainInline(markdown: string): string {
  const spans: string[] = [];
  const stashed = markdown
    .replace(/\u0000/g, "")
    .replace(/`([^`]*)`/g, (_match, code: string) => `\u0000${spans.push(code) - 1}\u0000`);
  const linked = stashed
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  return stripTags(linked)
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])[*_]([^*_\s][^*_]*?)[*_](?=[\s).,;:!?]|$)/g, "$1$2")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\u0000(\d+)\u0000/g, (_match, index: string) => spans[Number(index)] ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * One bullet's text split into its bold lead and the rest.
 *
 * `**Title.** body`, `**Title** — body` and `**Title**: body` give a title and a
 * body; a bullet with no bold lead is all body.
 */
export function splitHighlight(text: string): Omit<ReleaseHighlight, "media"> {
  const lead = /^\s*(\*\*|__)([\s\S]+?)\1\s*([\s\S]*)$/.exec(text);
  if (!lead) return { title: "", body: capText(plainInline(text), MAX_BODY_CHARS) };
  const title = plainInline(lead[2]).replace(/[.:]\s*$/, "").trim();
  const body = plainInline(lead[3].replace(/^[\s—–:-]+/, ""));
  return { title: capText(title, MAX_TITLE_CHARS), body: capText(body, MAX_BODY_CHARS) };
}

/**
 * The Highlights of a release, from its notes, in the order they are listed.
 *
 * Never throws; anything that is not a string, or notes without a Highlights
 * section, answer an empty list. `mediaBase` is `MEDIA_BASE` but in a test.
 */
export function parseReleaseHighlights(
  markdown: unknown,
  max: number = MAX_HIGHLIGHTS,
  mediaBase: string = MEDIA_BASE,
): ReleaseHighlight[] {
  if (typeof markdown !== "string" || !markdown) return [];
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const start = lines.findIndex((line) => HIGHLIGHTS_HEADING.test(line.trim()));
  if (start < 0) return [];

  const items: Array<{ text: string; urls: string[] | null }> = [];
  let current: string[] | null = null;
  let urls: string[] | null = null;
  let skippingNested = false;
  const flush = () => {
    if (current) items.push({ text: current.join(" "), urls });
    current = null;
    urls = null;
  };

  for (const line of lines.slice(start + 1)) {
    if (ANY_HEADING.test(line)) break;
    if (!line.trim()) {
      skippingNested = false;
      continue;
    }
    const bullet = TOP_BULLET.exec(line);
    if (bullet) {
      flush();
      skippingNested = false;
      current = [bullet[1]];
      continue;
    }
    // The bullet's media line: its first one only, and never part of the text.
    if (current && !skippingNested && line.length <= MAX_MEDIA_LINE_CHARS && MEDIA_LINE.test(line)) {
      urls ??= mediaLineUrls(line);
      continue;
    }
    if (NESTED_BULLET.test(line)) {
      skippingNested = true;
      continue;
    }
    // An indented continuation of the bullet above (or of a nested one, which
    // is skipped with it). A paragraph after the list ends the section's list.
    if (/^\s/.test(line)) {
      if (current && !skippingNested) current.push(line.trim());
      continue;
    }
    if (current) flush();
    if (items.length) break;
  }
  flush();

  return items
    .slice(0, Math.max(0, max) * 4)
    .map(({ text, urls: found }) => ({
      ...splitHighlight(text.slice(0, MAX_ITEM_SOURCE_CHARS)),
      media: found ? mediaFromUrls(found, mediaBase) : null,
    }))
    .filter((item) => item.title || item.body)
    .slice(0, Math.max(0, max));
}
