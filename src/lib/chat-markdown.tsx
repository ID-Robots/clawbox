import React, { useEffect, useState } from "react";
import { EMBED_PENDING_RE, EMBED_SHORTCODE_RE, embedAttributes, withoutEmbedShortcodes } from "@/lib/speech-text";
import { copyToClipboard } from "@/lib/clipboard";

function isSafeHref(url: string): boolean {
  try {
    const parsed = new URL(url, "https://localhost");
    return ["http:", "https:", "mailto:"].includes(parsed.protocol);
  } catch {
    return false;
  }
}

/**
 * A bare URL the owner (or the model) typed without markdown around it.
 *
 * `[label](url)` was already a link; a pasted `https://…` was not, and the
 * mascot chat is where the agent hands over tunnel links, PR urls and docs.
 * http/https, `www.`-prefixed hosts, and an address written without a scheme
 * ("create one at myaccount.google.com/apppasswords") when its host ends in
 * one of WEB_ENDINGS. Chat is full of `index.js`, `page.tsx` and
 * `config.json`, so the endings are a short list of web endings that are not
 * file extensions or words (no js, md, py, sh, me, it), and no `info`, which
 * would link `console.info` and `logger.info`: a filename stays text.
 * A host glued to `@`, `/`, `.`, `~` or a letter (any script, so `münchen.de`
 * is not cut to `nchen.de`) is not one: a mail address (also `a.dev+tag@…`), a
 * path, `done.Next`; a quote mark or a dash beside it is not a letter. Endings
 * match lowercase only.
 */
const WEB_ENDINGS = "com|org|net|io|dev|ai|app|co|eu|bg|de|uk|tech|cloud|local";
const WORDISH = "\\p{L}\\p{N}\\p{M}_";
const BARE_HOST_SRC =
  `(?<![${WORDISH}@./~:-])(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\\.)+(?:${WEB_ENDINGS})(?![${WORDISH}@+-]|\\.[${WORDISH}-])` +
  `(?::\\d{1,5})?(?:[/?#][^\\s<>"'\`]*)?`;
const URL_SRC = `https?:\\/\\/[^\\s<>"'\`]+|www\\.[^\\s<>"'\`]+|${BARE_HOST_SRC}`;
const BARE_URL_RE = new RegExp(`(${URL_SRC})`, "gu");
/** A code span holding nothing but one address. */
const WHOLE_URL_RE = new RegExp(`^(?:${URL_SRC})$`, "u");

/**
 * Trailing punctuation belongs to the SENTENCE, not the URL — "see https://x.dev."
 * must not link the full stop. Closing brackets are only trimmed when the URL
 * carries no matching opener, so a real `…/Foo_(bar)` wiki-style path survives.
 */
function trimUrlTail(url: string): string {
  let end = url.length;
  while (end > 0) {
    const ch = url[end - 1];
    if (".,;:!?”’»".includes(ch)) { end--; continue; }
    if (ch === ")" || ch === "]") {
      const open = ch === ")" ? "(" : "[";
      const slice = url.slice(0, end);
      const opens = slice.split(open).length - 1;
      const closes = slice.split(ch).length - 1;
      if (closes > opens) { end--; continue; }
    }
    break;
  }
  return url.slice(0, end);
}

/**
 * Plain text with its bare URLs turned into anchors.
 *
 * The attribute is the parsed URL's own `href`, not the matched text: the
 * parser settles the scheme (only http/https get through), and its output is
 * a fresh string the message text never reaches, which is why neither XSS
 * query (js/xss, js/xss-through-dom) tracks the chat input into the
 * attribute — `isSafeHref` answers the same question, but as a boolean about
 * a COPY, and the value it vouched for would still be the text itself.
 * Parsing normalises a little (a bare host gains its trailing slash,
 * non-ASCII path characters are percent-encoded); the browser does exactly
 * that at navigation anyway, and the visible link stays what was pasted.
 * An address without a scheme gains one before parsing: http:// for a
 * `.local` host (the box on the LAN serves no TLS), https:// otherwise, and
 * always https:// for a `www.` address, as before.
 */
function urlHref(raw: string): string | null {
  let candidate = raw;
  if (!/^https?:\/\//.test(raw)) {
    const host = raw.split(/[:/?#]/)[0];
    candidate = `${host.endsWith(".local") && !raw.startsWith("www.") ? "http" : "https"}://${raw}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return parsed.href;
  } catch {
    // `https://` with nothing behind it, or a host the parser refuses: not
    // a link. The text stays in the sentence as it was.
    return null;
  }
}

/**
 * A page that shows third-party text (a skill's documentation) allows https
 * links only. The rule is applied here, where a link is drawn, so it holds
 * however the address was written: a markdown link, an address in the text or
 * one in a code span.
 */
export const HttpsLinksOnly = React.createContext(false);

/** Draws `link`, or only its `text` when the page allows https links only and `href` is not one. */
export function LinkGate({ href, link, text }: { href: string; link: React.ReactNode; text: React.ReactNode }) {
  return <>{React.useContext(HttpsLinksOnly) && !/^https:\/\//i.test(href.trim()) ? text : link}</>;
}

/** First path segments of github.com that are its own pages, not an owner (`github.com/login/device`). */
const GITHUB_PAGES = new Set([
  "about", "account", "advisories", "apps", "codespaces", "collections", "customer-stories", "enterprise", "features",
  "issues", "login", "marketplace", "notifications", "organizations", "orgs", "pulls", "resources", "search", "security",
  "sessions", "settings", "site", "solutions", "sponsors", "stars", "topics", "trending", "users",
]);

/**
 * What a link's chip shows (TASK-1614), read from the address alone — no
 * request leaves for it, not even for a favicon: a GitHub pull request or issue
 * is its number, a commit its short sha, a repository its name, any other https
 * page its host. Null (http, mailto, a relative address): the link keeps its
 * plain look.
 */
function linkChip(href: string): { kind: "pull" | "issue" | "commit" | "repo" | "web"; label: string } | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.host === "github.com" || url.host === "www.github.com") {
    const [owner = "", repo = "", page, id = ""] = url.pathname.replace(/\/$/, "").split("/").slice(1);
    if (owner && repo && !GITHUB_PAGES.has(owner.toLowerCase())) {
      if (page === undefined) return { kind: "repo", label: repo.replace(/\.git$/, "") };
      if (page === "pull" && /^\d+$/.test(id)) return { kind: "pull", label: `#${id}` };
      if (page === "issues" && /^\d+$/.test(id)) return { kind: "issue", label: `#${id}` };
      if (page === "commit" && /^[0-9a-f]{7,40}$/i.test(id)) return { kind: "commit", label: id.slice(0, 7) };
    }
  }
  return { kind: "web", label: url.host };
}

/**
 * One link. The chip is a look chat.css puts on it, inside a chat only: the
 * icon and `data-chip`'s label are drawn by the stylesheet over an address that
 * stays the link's text, so a copied line and a screen reader get the address
 * itself. A markdown link keeps its own words beside the icon, and its address
 * joins them in the accessible name.
 */
function chatLink(href: string, words: string, key?: string): React.ReactElement {
  const chip = linkChip(href);
  const address = chip !== null && WHOLE_URL_RE.test(words) && urlHref(words) === new URL(href).href;
  return (
    <a
      key={key}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="chat-md-link"
      title={chip ? href : undefined}
      data-chip-kind={chip?.kind}
      data-chip={address ? chip.label : undefined}
      aria-label={chip && !address ? `${words} ${href}` : undefined}
    >
      {address ? <span className="chat-md-link-address">{words}</span> : words}
    </a>
  );
}

function linkifyPlain(text: string, keyPrefix: string): React.ReactNode {
  if (!text) return text;
  BARE_URL_RE.lastIndex = 0;
  if (!BARE_URL_RE.test(text)) return text;
  BARE_URL_RE.lastIndex = 0;
  const out: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = BARE_URL_RE.exec(text)) !== null) {
    const raw = trimUrlTail(m[0]);
    if (!raw) continue;
    const href = urlHref(raw);
    if (!href) continue;
    if (m.index > last) out.push(text.slice(last, m.index));
    out.push(
      <LinkGate
        key={`${keyPrefix}-url-${m.index}`}
        href={href}
        text={raw}
        link={chatLink(href, raw)}
      />,
    );
    last = m.index + raw.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

export function renderInline(text: string, keyPrefix: string) {
  const parts = text.split(/(```[\s\S]*?```|`[^`\n]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[[^\]]+\]\([^)]+\))/g);
  const drawn = parts.map((seg, j) => {
    if (seg.startsWith('```') && seg.endsWith('```')) {
      const code = seg.slice(3, -3).replace(/^\w*\n/, '');
      return <pre key={`${keyPrefix}-${j}`} className="chat-md-pre">{code}</pre>;
    }
    if (seg.startsWith('`') && seg.endsWith('`')) {
      const inner = seg.slice(1, -1);
      const code = <code key={`${keyPrefix}-${j}`} className="chat-md-code">{inner}</code>;
      // A span that is one address and nothing else is a link that keeps the
      // code look; a command or a path around it (`curl https://x`) is not.
      const href = WHOLE_URL_RE.test(inner) && trimUrlTail(inner) === inner ? urlHref(inner) : null;
      if (!href) return code;
      return <a key={`${keyPrefix}-${j}`} href={href} target="_blank" rel="noopener noreferrer" className="chat-md-link">{code}</a>;
    }
    // Emphasis renders its own contents: `**Gravity `-11`**` reached the bubble
    // with its backticks intact — the one code span on the page drawn as
    // literal text — because the inner string was handed over raw. The
    // recursion is bounded by construction: the split's emphasis patterns are
    // `[^*]+`, so nothing inside one can be emphasis again.
    if (seg.startsWith('**') && seg.endsWith('**')) return <strong key={`${keyPrefix}-${j}`}>{renderInline(seg.slice(2, -2), `${keyPrefix}-${j}`)}</strong>;
    if (seg.startsWith('*') && seg.endsWith('*')) return <em key={`${keyPrefix}-${j}`}>{renderInline(seg.slice(1, -1), `${keyPrefix}-${j}`)}</em>;
    const linkMatch = seg.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (linkMatch) {
      const href = isSafeHref(linkMatch[2]) ? linkMatch[2] : "#";
      return chatLink(href, linkMatch[1], `${keyPrefix}-${j}`);
    }
    return <span key={`${keyPrefix}-${j}`}>{linkifyPlain(seg, `${keyPrefix}-${j}`)}</span>;
  });
  // A link drawn above (a markdown link, a code span that is one address)
  // goes through the https-only gate, like the addresses linkifyPlain links.
  return drawn.map((node) =>
    React.isValidElement<{ href: string; children: React.ReactNode }>(node) && node.type === "a"
      ? <LinkGate key={node.key} href={node.props.href} text={node.props.children} link={node} />
      : node,
  );
}

/**
 * The user's code and markdown links. A fence is one the way `closesFence`
 * reads it, and an open one runs to the end. A code span on one line closes at
 * a run of exactly as many backticks as opened it.
 */
const USER_CODE_OR_LINK_RE = /(^[^\S\n]*(`{3,}(?![^\n]*`)|~{3,})[\s\S]*?(?:^[^\S\n]*(?![`~]*(?:`~|~`))\2[`~]*[^\S\n]*$|(?![\s\S]))|(?<!`)(`+)(?!`)[^\n]*?(?<!`)\3(?!`)|```[\s\S]*?(?:```|(?![\s\S]))|\[[^[\]\n]+\]\(https:\/\/(?:[^()\s]|\([^()\s]*\))+\))/gm;

/**
 * The first `end` characters of the user's own message: the text as typed, with
 * its https links drawn. No other markdown is read in it, code keeps its
 * addresses as text, and so does an http address. Code is found in the whole
 * text: the clamp may cut its close off.
 */
export function renderUserText(text: string, end = text.length): React.ReactNode {
  let at = 0;
  return (
    <HttpsLinksOnly.Provider value={true}>
      {text.split(USER_CODE_OR_LINK_RE).map((seg, i) => {
        if (i % 4 > 1) return null; // the code's own marks, already in the segment before
        const shown = seg.slice(0, Math.max(0, end - at));
        at += seg.length;
        if (i % 4 === 0) return <React.Fragment key={i}>{linkifyPlain(shown, `u-${i}`)}</React.Fragment>;
        const link = shown.match(/^\[(.+)\]\((https:.+)\)$/);
        return link && linkChip(link[2]) ? chatLink(link[2], link[1], `u-${i}`) : shown;
      })}
    </HttpsLinksOnly.Provider>
  );
}

/**
 * One markdown block. `renderText` walks LINES to build these, rather than
 * regex-matching whole paragraphs.
 *
 * The paragraph-matching version dropped content. It split the reply on blank
 * lines and, when a chunk started with `##`, returned ONLY the heading —
 * `/^##\s+(.+)/` stops at the first newline because `.` does not match one.
 * A block shaped like
 *
 *     ## Hardware
 *     | **CPU** | 6x Cortex-A78AE |
 *
 * — a heading and its body separated by a SINGLE newline, which is the normal
 * shape models emit — therefore rendered as the word "Hardware" and nothing
 * else. Observed live: a stored 1429-character reply reached the bubble as
 * five headings, with every table, list and sentence under them discarded.
 * The streaming and storage sides were correct; only this file lost the text.
 *
 * Walking lines fixes that by construction: a heading block ENDS at its line,
 * so whatever follows becomes its own block instead of being swallowed.
 */
type MdBlock =
  | { kind: "code"; code: string; lang: string }
  | { kind: "details"; summary: string; body: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "table"; header: string[] | null; rows: string[][] }
  | { kind: "list"; items: { marker: string; text: string }[] }
  | { kind: "embed"; attrs: EmbedAttrs | null }
  | { kind: "quote"; body: string }
  | { kind: "para"; lines: string[] };

type EmbedAttrs = ReturnType<typeof embedAttributes>;

/** A ``` or ~~~ fence: group 1 is its run of fence characters. */
const FENCE_RE = /^\s*(`{3,}|~{3,})/;

/** Whether `line` closes the fence opened by `open`: the same character, at least as many, and nothing after them. */
function closesFence(line: string, open: string): boolean {
  const run = /^\s*(`{3,}|~{3,})\s*$/.exec(line)?.[1];
  return !!run && run[0] === open[0] && run.length >= open.length;
}

/**
 * Shell commands as cards (TASK-3218). A code block is a command when its
 * fence is tagged bash, sh or shell, or when every line of it starts with
 * `sudo ` or `$ ` (with cards on, a `sudo ` line on its own outside a fence is
 * a block too; a `$ ` line there is prose — "$ 20 per month"). The command is
 * its text as written and without the line ending at its end; a block whose
 * every line starts with `$ ` is a transcript, and loses those prompt markers.
 * Null for anything else.
 */
const SHELL_LANGS = new Set(["bash", "sh", "shell"]);
const COMMAND_LINE_RE = /^\s*(?:sudo|\$) /;
const SUDO_LINE_RE = /^\s*sudo /;
const PROMPT_LINE_RE = /^\s*\$ /;
function commandText(code: string, lang: string): string | null {
  const lines = code.split("\n");
  const shaped = lines.some((line) => line.trim()) && lines.every((line) => !line.trim() || COMMAND_LINE_RE.test(line));
  if (!SHELL_LANGS.has(lang.toLowerCase()) && !shaped) return null;
  const transcript = lines.every((line) => !line.trim() || PROMPT_LINE_RE.test(line));
  const command = (transcript ? lines.map((line) => line.replace(/^(\s*)\$ /, "$1")) : lines).join("\n").replace(/\n+$/, "");
  return command.trim() ? command : null;
}

/**
 * Whether a command may be offered Run (typed and run at once): only when what
 * runs is the text as written. Not when it names a way to raise privileges
 * (sudo, su, doas, pkexec, runuser, run0, dzdo — on any line, after `&&`, `|`
 * or `;`, also split by quotes: `su""do`; sudoedit), nor when the shell can rewrite it into
 * another command: any `$` (variables `$a$b`, `$(`, `${`), a backtick, a
 * backslash escape (`\x73udo`), a glob or brace expansion (`* ? [ ] { }`:
 * `/usr/bin/sud?`, `/usr/bin/{sudo,x}`), history expansion (`!`, a leading
 * `^`), eval, exec, nor when it hands text to a shell or interpreter to run (sh,
 * bash, zsh, dash, ash, ksh, csh, tcsh, fish, python, perl, ruby, node, awk,
 * php, lua, tclsh, expect, busybox, xargs, source, fc — also with a version:
 * lua5.4; `.` as a command; `env -S`) — as any word of it, by name or by path,
 * so `… | base64 -d | sh` and `nohup bash -c …` are caught too.
 * Such a command still gets Copy and Open in Terminal, where the owner reads it
 * before pressing Enter.
 */
const RUN_INTERPRETER_RE = /^(?:sh|bash|zsh|dash|ash|ksh|csh|tcsh|fish|python|pypy|perl|ruby|node|nodejs|awk|gawk|mawk|nawk|php|lua|tclsh|expect|busybox|xargs|source|fc)[\d.]*$/i;
// A `.` word where a command goes: after a line start, `|;&(` or a keyword, and then only
// assignments (`A=b`, `A+=b`, `A=(b c)`), wrappers, options (`-p`, `--`), redirections (`2>/dev/null`,
// `> out`) and a number (`timeout 5`).
// No item runs over a separator `|;&()<>`: a long `|-|-…` line would make every separator restart the scan.
// A redirection takes all the space and the target after it, never part (`(?=(x))\1` cannot backtrack), so
// `<\t-\t<…` splits one way: no exponential backtracking.
// Every `&` is a separator, also in `>&` (the item stops before it): a quoted `'>'&` cannot hide one, and
// a `1>&2 1>&2 …` chain stays linear, each scan ends at the next `&`. A real `>& . f` loses Run: harmless.
const DOT_COMMAND_RE = /(?:^|[|;&(]|\b(?:if|then|do|else|elif|while|until|time|builtin|command)\s)\s*(?:(?:[A-Za-z_]\w*\+?=(?:\([^()]*\)|[^\s|;&()<>])*|(?:env|nohup|nice|timeout|setsid|stdbuf|command|builtin|time)|-[^\s|;&()<>]*|\d*[<>]+(?=(\s*))\1(?=([^\s|;&()<>]*))\2|\d[^\s|;&()<>]*)\s+)*\.\s/m;
export function commandRunnable(command: string): boolean {
  // Over 4 KB: no Run. Nobody reads that much before a click, and it bounds the checks below on a crafted line.
  if (command.length > 4096) return false;
  // A `$ ` line left in it is a transcript's prompt beside its output: Run would run the output.
  if (/[`\\$*?[\]{}!]|^\s*\^/m.test(command)) return false;
  const words = command.replace(/["']/g, "");
  if (/\b(?:sudo\w*|su|doas|pkexec|runuser|run0|dzdo|eval|exec)\b/i.test(words)) return false;
  if (words.split(/[\s|;&()<>=]+/).some((word) => RUN_INTERPRETER_RE.test(word.replace(/^.*\//, "")))) return false;
  // `. file` runs the file in this shell (also after a keyword, assignments or a wrapper and its
  // options: `then . file`, `A=b . file`, `command -- . file`); `env -S` (or any prefix of
  // --split-string) splits its text into a command line. `kept` holds a quoted span in one
  // piece (one line, or any number: a stray quote in a comment pairs differently), so the
  // space in `A="b c" . file` ends no word.
  const kept = (spans: RegExp) => command.replace(spans, (span) => span.slice(1, -1).replace(/[\s|;&()<>]/g, "_")).replace(/["']/g, "");
  return !DOT_COMMAND_RE.test(words) && !DOT_COMMAND_RE.test(kept(/"[^"\n]*"|'[^'\n]*'/g)) && !DOT_COMMAND_RE.test(kept(/"[^"]*"|'[^']*'/g))
    && !/\benv\b[^|;&\n]*\s(?:-[a-zA-Z]*S|--s)/m.test(words);
}

/**
 * What a command card says, handed in like `embedLabels`. Given, shell blocks
 * are drawn as cards with Copy; `openInTerminal` and `run` add those buttons,
 * so a page with no desktop to open a Terminal on (`/app/<id>`) leaves them out.
 */
export type CommandLabels = { card: string; copy: string; copied: string; openInTerminal?: string; run?: string };


/**
 * One command: Copy; Open in Terminal — a NEW Terminal window with the
 * command at its prompt, unsent, for the owner to read, run with Enter and
 * give a sudo password to; and Run — pasted and run ONCE in a new Terminal,
 * in sight — only for a command `commandRunnable` allows. Both go through the desktop's
 * `clawbox:open-terminal` (page.tsx). A reply still streaming gets no
 * buttons: half a command must not be runnable.
 */
function CommandCard({ command, labels, streaming }: { command: string; labels: CommandLabels; streaming: boolean }) {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const openTerminal = (detail: { paste: string } | { run: string }) => {
    window.dispatchEvent(new CustomEvent("clawbox:open-terminal", { detail }));
  };
  return (
    <div role="group" aria-label={labels.card} data-testid="chat-command-card" className="chat-command">
      <pre data-testid="chat-command-text" className="chat-md-pre" style={{ margin: 0, border: 0, borderRadius: 0 }}>{command}</pre>
      {!streaming && (
        <div className="chat-command-actions">
          <button
            type="button"
            data-testid="chat-command-copy"
            className="chat-fold" style={{ marginLeft: 0 }}
            onClick={() => { void copyToClipboard(command).then((ok) => { if (ok) setCopied(true); }); }}
          >
            <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 14 }}>{copied ? "check" : "content_copy"}</span>
            {copied ? labels.copied : labels.copy}
          </button>
          {labels.openInTerminal && (
            <button
              type="button"
              data-testid="chat-command-open"
              className="chat-fold" style={{ marginLeft: 0 }}
              onClick={() => openTerminal({ paste: command })}
            >
              <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 14 }}>terminal</span>
              {labels.openInTerminal}
            </button>
          )}
          {labels.run && commandRunnable(command) && (
            <button
              type="button"
              data-testid="chat-command-run"
              className="chat-fold" style={{ marginLeft: 0, color: "var(--chat-accent-ink)" }}
              onClick={() => openTerminal({ run: command })}
            >
              <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 14 }}>play_arrow</span>
              {labels.run}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

/**
 * Where an `[embed … /]` (speech-text.ts) starts on this line, and what it is:
 * whole, or — while the reply is still `streaming` — its half-written tail
 * (`attrs: null`, drawn as nothing so it never flashes; a settled reply is
 * never cut). The match may run on over the following lines. An opener inside
 * a closed inline code span is skipped, like a fenced one.
 */
const EMBED_OPENER_RE = /\[embed\s/i;
const EMBED_OPENER_TAIL_RE = /\[(?:e|em|emb|embe|embed)$/i;
const hasEmbedOpener = (line: string) => EMBED_OPENER_RE.test(line) || EMBED_OPENER_TAIL_RE.test(line);
const EMBED_AT_RE = new RegExp(EMBED_SHORTCODE_RE.source, "iy");
const EMBED_PENDING_AT_RE = new RegExp(`^${EMBED_PENDING_RE.source}`, "i");
function findEmbed(lines: string[], i: number, streaming: boolean): { at: number; length: number; attrs: EmbedAttrs | null } | null {
  const line = lines[i];
  if (!hasEmbedOpener(line)) return null;
  const rest = lines.slice(i).join("\n");
  const opener = /\[e/gi;
  let m: RegExpExecArray | null;
  while ((m = opener.exec(line)) !== null) {
    const ticks = line.slice(0, m.index).split("`").length - 1;
    if (ticks % 2 === 1 && line.indexOf("`", m.index) !== -1) continue;
    const tail = rest.slice(m.index);
    EMBED_AT_RE.lastIndex = 0;
    const whole = EMBED_AT_RE.exec(tail);
    if (whole) return { at: m.index, length: whole[0].length, attrs: embedAttributes(whole[1] ?? whole[2] ?? "") };
    if (streaming && EMBED_PENDING_AT_RE.test(tail)) return { at: m.index, length: tail.length, attrs: null };
  }
  return null;
}

/** The labels an embed card shows; the caller translates them, like `tableLabel`. */
export type EmbedLabels = { play: string; openOnYouTube: string; untitled: string };

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;

/** `90`, `90s`, `1m30s`, `1h2m3s` as whole seconds; anything else is no start. */
function youTubeStart(value: string | null): number | null {
  const m = value?.match(/^(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?$/);
  if (!m || !value) return null;
  const seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  return seconds > 0 ? seconds : null;
}

/**
 * The video an https YouTube link points at, and its start time. Every other
 * parameter is dropped: the card's URLs are rebuilt from the checked id, never
 * copied from the reply.
 */
function youTubeVideo(url: string): { id: string; start: number | null } | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" || parsed.port || parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.split("/").filter(Boolean);
  let id: string | undefined;
  if (host === "youtu.be") {
    if (path.length === 1) id = path[0];
  } else if (["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host)) {
    if (path.length === 1 && path[0] === "watch") id = parsed.searchParams.get("v") ?? undefined;
    else if (path.length === 2 && ["shorts", "live", "embed"].includes(path[0])) id = path[1];
  } else if (["youtube-nocookie.com", "www.youtube-nocookie.com"].includes(host)) {
    if (path.length === 2 && path[0] === "embed") id = path[1];
  }
  if (!id || !YOUTUBE_ID_RE.test(id)) return null;
  const hashT = new URLSearchParams(parsed.hash.slice(1)).get("t");
  const start = youTubeStart(parsed.searchParams.get("start") ?? parsed.searchParams.get("t") ?? hashT);
  return { id, start };
}

/**
 * A YouTube card: thumbnail, title, Play. The player frame is not in the page
 * until Play is pressed (OpenClaw's Control UI does the same), and the watch
 * link is always there for a video that will not play inline.
 */
function YouTubeEmbed(
  { id, start, title, labels, spaced }: { id: string; start: number | null; title: string; labels: EmbedLabels; spaced: boolean },
) {
  const [playing, setPlaying] = useState(false);
  const watch = `https://www.youtube.com/watch?v=${id}${start ? `&t=${start}s` : ""}`;
  return (
    <div data-testid="chat-embed-youtube" className={`${spaced ? "mt-2" : ""} w-full max-w-[420px]`}>
      <div className="relative w-full overflow-hidden rounded-lg bg-black" style={{ aspectRatio: "16 / 9" }}>
        {playing ? (
          <iframe
            src={`https://www.youtube-nocookie.com/embed/${id}?autoplay=1${start ? `&start=${start}` : ""}`}
            title={title || "YouTube"}
            allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
            allowFullScreen
            referrerPolicy="strict-origin-when-cross-origin"
            sandbox="allow-scripts allow-same-origin allow-presentation allow-popups allow-popups-to-escape-sandbox"
            className="absolute inset-0 h-full w-full border-0"
          />
        ) : (
          <button
            type="button"
            data-testid="chat-embed-youtube-play"
            onClick={() => setPlaying(true)}
            aria-label={title ? `${labels.play}: ${title}` : labels.play}
            className="absolute inset-0 h-full w-full cursor-pointer border-0 bg-transparent p-0"
          >
            <img src={`https://i.ytimg.com/vi/${id}/hqdefault.jpg`} alt="" loading="lazy" className="h-full w-full object-cover" />
            <span
              aria-hidden="true"
              className="absolute left-1/2 top-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-1 rounded-full bg-black/70 py-1.5 pl-2.5 pr-3.5 text-[13px] font-semibold text-white"
            >
              <span className="material-symbols-rounded" style={{ fontSize: 22 }}>play_arrow</span>
              {labels.play}
            </span>
          </button>
        )}
      </div>
      {title && <div className="mt-1 text-[13px] font-medium">{title}</div>}
      <a href={watch} target="_blank" rel="noopener noreferrer" className="chat-md-link text-xs">
        {labels.openOnYouTube}
      </a>
    </div>
  );
}

/**
 * One `[embed … /]`, by what it points at. The reply is untrusted text, so the
 * URL decides only WHICH of these is drawn and never reaches markup as typed:
 *   - an https YouTube video: the card above;
 *   - a hosted Canvas document (`ref=`, or a `/__openclaw__/canvas/…` URL): a
 *     titled card. OpenClaw's Control UI fetches those over its authenticated
 *     gateway socket; this chat has no such channel, and framing the path
 *     here would be answered by the gateway catch-all with the Control UI
 *     shell (token and all), or by nothing on Hermes;
 *   - any other https page: its title as an ordinary link, no frame;
 *   - anything else (javascript:, data:, http:, garbage): the title as text.
 */
function EmbedBlock({ attrs, labels, spaced }: { attrs: EmbedAttrs; labels: EmbedLabels; spaced: boolean }) {
  const title = attrs.title ?? "";
  const className = spaced ? "mt-2" : "";
  const video = attrs.url ? youTubeVideo(attrs.url) : null;
  if (video) return <YouTubeEmbed id={video.id} start={video.start} title={title} labels={labels} spaced={spaced} />;
  let href: string | null = null;
  let hosted = Boolean(attrs.ref);
  if (attrs.url) {
    try {
      const parsed = new URL(attrs.url, "https://localhost");
      if (parsed.pathname.startsWith("/__openclaw__/canvas/")) hosted = true;
      const absolute = new URL(attrs.url);
      if (absolute.protocol === "https:" && !absolute.username && !absolute.password) href = absolute.href;
    } catch {
      // Not an absolute URL: at most a hosted document, never a link.
    }
  }
  if (hosted) {
    return (
      <div
        data-testid="chat-embed-hosted"
        className={`${className} inline-flex max-w-full items-center gap-2 rounded-lg px-3 py-2 text-[13px]`}
        style={{ border: "1px solid var(--chat-line)", background: "var(--chat-fill-1)" }}
      >
        <span aria-hidden="true" className="material-symbols-rounded" style={{ fontSize: 18, color: "var(--chat-ink-3)" }}>widgets</span>
        <span className="font-medium">{title || labels.untitled}</span>
      </div>
    );
  }
  if (href) {
    return (
      <div className={className}>
        <a href={href} target="_blank" rel="noopener noreferrer" className="chat-md-link">{title || attrs.url}</a>
      </div>
    );
  }
  return title ? <div className={className}>{title}</div> : null;
}
/**
 * `<details>`, the ONE piece of HTML this renderer admits.
 *
 * OpenClaw agents fold asides — corrections, long tool output, a second
 * opinion — into `<details><summary>…</summary>…</details>`, and OpenClaw's own
 * UI draws them as a disclosure. This renderer printed the tags, so a reply
 * whose interesting half was inside one arrived as a wall of angle brackets.
 *
 * Nothing else is admitted, and nothing is ever handed to `innerHTML`: the tags
 * are CONSUMED here into a block, and the summary and the body go back through
 * this same renderer as text. A `<script>` in the body stays exactly as
 * harmless as it has always been — React prints it.
 */
const DETAILS_OPEN_RE = /<details(?:\s[^>]*)?>/i;
const SUMMARY_RE = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>/i;

/** How many `<details>` open and close on one line. */
function detailsDelta(line: string): { opens: number; closes: number } {
  return {
    opens: (line.match(/<details(?:\s[^>]*)?>/gi) ?? []).length,
    closes: (line.match(/<\/details\s*>/gi) ?? []).length,
  };
}

/**
 * Where this block's OWN `</details>` sits, or null while it is still streaming.
 *
 * Depth-aware, not "the last close in the run": `detailsDelta` can return to
 * zero inside the first collected line, so the run may hold a complete block
 * AND later markup — `<details>a</details> tail <details>b</details>` on one
 * line. Taking the last close there would cut the body at the SECOND block's
 * end and print the first block's literal `</details>` in the bubble.
 */
function matchingDetailsClose(inner: string): { index: number; length: number } | null {
  const pattern = /<details(?:\s[^>]*)?>|<\/details\s*>/gi;
  let depth = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(inner)) !== null) {
    if (match[0][1] === "/") {
      if (depth === 0) return { index: match.index, length: match[0].length };
      depth--;
    } else {
      depth++;
    }
  }
  return null;
}

/**
 * Split `<details>…</details>` innards into its summary and its body.
 *
 * A body with no `<summary>` is not a mistake worth dropping the content over —
 * it is what a half-streamed reply looks like — so it keeps the caller's
 * fallback word as its toggle.
 */
function splitDetails(inner: string, fallbackSummary: string): { summary: string; body: string } {
  const match = inner.match(SUMMARY_RE);
  if (!match) return { summary: fallbackSummary, body: inner.trim() };
  return {
    summary: match[1].trim() || fallbackSummary,
    body: inner.slice(match[0].length).trim(),
  };
}
/** A quoted line. The marker needs a space or nothing after it, so `>5 kB` and `>>> code` stay as written. */
const QUOTE_RE = /^\s{0,3}>(?:\s(.*))?$/;
/** Each level is drawn by another `renderText`, so a line of thousands of markers would overflow the stack: past eight, further ones are dropped. */
const QUOTE_EXCESS_RE = /^((?:\s{0,3}>\s){8})(?:\s{0,3}>\s)+/;
const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*)$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
// A divider needs at least one dash, so a real row of short cells such as
// `| : | : |` is not mistaken for one.
const TABLE_DIVIDER_RE = /^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/;
// Both bullet forms require the space, so `*emphasis*` is never a list item.
const BULLET_RE = /^\s*[-*+]\s+(.*)$/;
const ORDERED_RE = /^\s*(\d{1,9})[.)]\s+(.*)$/;

/**
 * An indented line that continues the list item above it.
 *
 * Deliberately narrower than CommonMark's lazy continuation, which lets an
 * unindented line carry on too: a paragraph that simply follows a list at
 * column 0 is far commoner in what models write than a lazy one, and
 * swallowing it would be the worse mistake. A line that starts a block of its
 * own — a fence, a heading, a table row — ends the list as it always did.
 */
function isListContinuation(line: string): boolean {
  if (!line.trim() || !/^\s/.test(line)) return false;
  return !FENCE_RE.test(line) && !HEADING_RE.test(line) && !TABLE_ROW_RE.test(line);
}

/**
 * Cells of one table row, without the outer pipes.
 *
 * Splitting on a bare `|` would cut inside `` `a | b` `` and on an escaped
 * `\|`, both of which models do emit inside cells.
 */
function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

/** A line that is nothing but a list, heading or quote marker. */
const LONE_MARKER_RE = /^\s*(?:[-*+]|\d{1,9}[.)]|#{1,6}|>)?\s*$/;

function parseBlocks(text: string, detailsLabel: string, embeds: boolean, streaming: boolean, commands = false): MdBlock[] {
  const lines = text.split("\n");
  const blocks: MdBlock[] = [];
  let para: string[] = [];
  const flushPara = () => {
    if (para.length) {
      blocks.push({ kind: "para", lines: para });
      para = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // Fences are consumed at BLOCK level so a blank line inside one survives.
    // Splitting on blank lines first tore such a block in two and rendered the
    // halves as prose with stray backticks.
    const fence = FENCE_RE.exec(line)?.[1];
    if (fence) {
      flushPara();
      const lang = line.replace(/^\s*(?:`+|~+)/, "").trim().split(/\s+/)[0];
      const body: string[] = [];
      i++;
      while (i < lines.length && !closesFence(lines[i], fence)) {
        body.push(lines[i]);
        i++;
      }
      // `i` rests on the closing fence (or past the end); the loop steps over it.
      blocks.push({ kind: "code", code: body.join("\n"), lang });
      continue;
    }

    // Before the embed and the disclosure: a quoted `<details>` is folded
    // inside the quote, by the parse of its body.
    if (QUOTE_RE.test(line)) {
      flushPara();
      const body: string[] = [];
      // The depth limit is for quotes only: a quoted code block keeps every
      // `> ` of its lines, which are code, not further quotes.
      let fenced: string | undefined;
      while (i < lines.length && QUOTE_RE.test(lines[i])) {
        const inner = QUOTE_RE.exec(lines[i++])?.[1] ?? "";
        if (fenced) {
          body.push(inner);
          if (closesFence(inner, fenced)) fenced = undefined;
          continue;
        }
        fenced = FENCE_RE.exec(inner)?.[1];
        body.push(fenced ? inner : inner.replace(QUOTE_EXCESS_RE, "$1"));
      }
      i--;
      blocks.push({ kind: "quote", body: body.join("\n") });
      continue;
    }

    // `[embed … /]` is its own block, wherever on the line it starts and
    // however many lines its attributes run over. A `<details>` that opens
    // earlier on the line keeps it: its body comes back through here.
    const detailsStart = line.search(DETAILS_OPEN_RE);
    const embed = embeds ? findEmbed(lines, i, streaming) : null;
    if (embed && (detailsStart === -1 || embed.at < detailsStart)) {
      const before = line.slice(0, embed.at);
      if (before.trim()) {
        // The prose before it is scanned as a line of its own, so a bullet or
        // a heading stays one; a bare marker ("- ") was the card's own and goes.
        lines.splice(i, 1, ...(LONE_MARKER_RE.test(before) ? [] : [before.trimEnd()]), line.slice(embed.at));
        i--;
        continue;
      }
      flushPara();
      blocks.push({ kind: "embed", attrs: embed.attrs });
      const consumed = lines.slice(i).join("\n").slice(0, embed.at + embed.length);
      i += consumed.split("\n").length - 1;
      const after = lines[i].slice(consumed.length - consumed.lastIndexOf("\n") - 1).trimStart();
      if (embed.attrs && after) lines.splice(i + 1, 0, after);
      continue;
    }

    // `<details>` is consumed at BLOCK level, like a fence, and for the same
    // reason: its body holds blank lines, lists and code, and splitting on
    // paragraphs first would tear it into pieces with the tags left in them.
    if (detailsStart !== -1) {
      // Prose can share the line with the tag: keep it in the paragraph it
      // belongs to rather than swallowing it into the disclosure.
      const before = line.slice(0, detailsStart);
      if (before.trim()) para.push(before);
      flushPara();
      const collected: string[] = [line.slice(detailsStart)];
      let depth = 0;
      {
        const { opens, closes } = detailsDelta(collected[0]);
        depth = opens - closes;
      }
      while (depth > 0 && i + 1 < lines.length) {
        i++;
        collected.push(lines[i]);
        const { opens, closes } = detailsDelta(lines[i]);
        depth += opens - closes;
      }
      const joined = collected.join("\n");
      const openMatch = joined.match(DETAILS_OPEN_RE);
      const openEnd = (openMatch?.index ?? 0) + (openMatch?.[0].length ?? 0);
      let inner = joined.slice(openEnd);
      // The close that BALANCES the opening tag is this block's own; an inner
      // `<details>` inside it keeps its tags and folds again on the way back
      // through this renderer.
      const close = matchingDetailsClose(inner);
      // An unterminated block is the normal STREAMING shape — the closing tag
      // has not arrived yet — and must fold rather than flash its tags.
      let after = "";
      if (close) {
        after = inner.slice(close.index + close.length);
        inner = inner.slice(0, close.index);
      }
      blocks.push({ kind: "details", ...splitDetails(inner, detailsLabel) });
      // Whatever followed `</details>` on the same line is ordinary text
      // again — unless it opens another block, in which case it is scanned as
      // a line of its own so that one folds too instead of printing its tags.
      if (after.trim()) {
        if (DETAILS_OPEN_RE.test(after) || (embeds && hasEmbedOpener(after))) lines.splice(i + 1, 0, after);
        else para.push(after);
      }
      continue;
    }

    if (!line.trim()) {
      flushPara();
      continue;
    }

    const heading = line.match(HEADING_RE);
    if (heading) {
      flushPara();
      blocks.push({ kind: "heading", level: heading[1].length, text: heading[2].trim() });
      continue;
    }

    if (TABLE_ROW_RE.test(line)) {
      const rowLines: string[] = [];
      // A row holding an `[embed … /]` ends the table and is scanned again.
      while (i < lines.length && TABLE_ROW_RE.test(lines[i]) && !(rowLines.length && embeds && findEmbed(lines, i, streaming))) {
        rowLines.push(lines[i]);
        i++;
      }
      i--; // the loop's own step lands on the first line after the table
      let header: string[] | null = null;
      let bodyLines = rowLines;
      if (rowLines.length > 1 && TABLE_DIVIDER_RE.test(rowLines[1])) {
        header = splitTableRow(rowLines[0]);
        bodyLines = rowLines.slice(2);
      }
      bodyLines = bodyLines.filter((l) => !TABLE_DIVIDER_RE.test(l));
      if (header || bodyLines.length) {
        flushPara();
        blocks.push({ kind: "table", header, rows: bodyLines.map(splitTableRow) });
      } else {
        // Nothing but dividers — not a table anyone meant. Keep the text.
        para.push(...rowLines);
      }
      continue;
    }

    if (BULLET_RE.test(line) || ORDERED_RE.test(line)) {
      flushPara();
      const items: { marker: string; text: string }[] = [];
      while (i < lines.length) {
        // An item holding an `[embed … /]` ends the list and is scanned again.
        if (items.length && embeds && findEmbed(lines, i, streaming)) break;
        const bullet = lines[i].match(BULLET_RE);
        const ordered = bullet ? null : lines[i].match(ORDERED_RE);
        if (bullet) items.push({ marker: "•", text: bullet[1] });
        else if (ordered) items.push({ marker: `${ordered[1]}.`, text: ordered[2] });
        else if (items.length && isListContinuation(lines[i])) {
          // A hard-wrapped item: the indented rest of the sentence belongs to
          // the bullet (CommonMark). It used to END the list, so "Only a
          // benign" stayed in the bullet and " chunk-size warning (…)" was
          // drawn as its own left-aligned paragraph, leading spaces and all.
          items[items.length - 1].text += ` ${lines[i].trim()}`;
        } else break;
        i++;
      }
      i--;
      blocks.push({ kind: "list", items });
      continue;
    }

    // With command cards on, `sudo …` lines on their own are a block of their
    // own, the way a fence holding them would be. A `$ …` line outside a fence
    // stays prose: "$ 20 per month" is a price, not a prompt.
    if (commands && SUDO_LINE_RE.test(line)) {
      flushPara();
      const run: string[] = [];
      while (i < lines.length && SUDO_LINE_RE.test(lines[i])) run.push(lines[i++]);
      i--;
      blocks.push({ kind: "code", code: run.join("\n"), lang: "" });
      continue;
    }

    para.push(line);
  }
  flushPara();
  return blocks;
}

/**
 * One `<details>`, as a disclosure.
 *
 * Closed by default and the summary as the toggle, which is what `<details>`
 * means — the aside is an aside. A button with `aria-expanded` rather than the
 * native element, because that is the pattern this chat already uses for the
 * tool record and the reasoning disclosure, and three collapsibles in one
 * bubble should open the same way.
 *
 * `open` lives here, per block, for the reason ReasoningDisclosure keeps its
 * own: which aside is unfolded belongs to the bubble it is in, and lifting it
 * would make appending a turn reshuffle what is open.
 */
function DetailsBlock(
  { summary, body, tableLabel, detailsLabel, embedLabels, streaming, spaced, commandLabels }: {
    summary: string;
    body: string;
    tableLabel: string;
    detailsLabel: string;
    embedLabels: EmbedLabels | undefined;
    streaming: boolean;
    commandLabels: CommandLabels | undefined;
    spaced: boolean;
  },
) {
  const [open, setOpen] = useState(false);
  return (
    <div data-testid="chat-markdown-details" className={spaced ? "mt-2" : ""}>
      <button
        type="button"
        data-testid="chat-markdown-details-toggle"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
        className="inline-flex items-center gap-1 border-0 bg-transparent p-0 text-left font-medium cursor-pointer"
        style={{ font: "inherit", fontWeight: 500, color: "var(--chat-ink-2)" }}
      >
        <span
          aria-hidden="true"
          className="material-symbols-rounded"
          style={{
            fontSize: 16,
            transform: open ? "rotate(90deg)" : "none",
            transition: "transform 120ms ease",
          }}
        >
          chevron_right
        </span>
        <span>{renderInline(summary, "details-summary")}</span>
      </button>
      {open && body && (
        <div data-testid="chat-markdown-details-body" className="mt-1 pl-4" style={{ borderLeft: "1px solid var(--chat-line-2)" }}>
          {renderText(body, tableLabel, detailsLabel, embedLabels, streaming, commandLabels)}
        </div>
      )}
    </div>
  );
}

/** So many quotes inside one another are drawn as quotes: people quote three or four deep, a row of ">" has no end. */
const MAX_QUOTES_DEEP = 12;

/**
 * `tableLabel` names the scroll container a wide table sits in. It arrives from
 * the caller because this module is a pure renderer with no access to `t` —
 * the same way `audioLabel` is handed `t("chat.audioReply")`.
 *
 * `embedLabels` turns on OpenClaw's `[embed … /]` (EmbedBlock): only the
 * assistant's chat bubbles pass them, the surface the shortcode is for.
 * `streaming` says the text is a reply still arriving, so a half-written
 * shortcode at its end is held back instead of flashing.
 *
 * `commandLabels` turns on command cards (CommandCard): only the two chats
 * pass them, for an assistant's text.
 */
export function renderText(
  text: string,
  tableLabel = "Table",
  detailsLabel = "Details",
  embedLabels?: EmbedLabels,
  streaming = false,
  commandLabels?: CommandLabels,
  /** How many quotes this text is inside of. */
  quoted = 0,
): React.ReactNode[] {
  return parseBlocks(text, detailsLabel, Boolean(embedLabels), streaming, Boolean(commandLabels)).map((block, i) => {
    // The first block sits flush against the top of the bubble; every later
    // one keeps the spacing its kind had before.
    const spaced = i > 0;
    switch (block.kind) {
      case "code": {
        const command = commandLabels ? commandText(block.code, block.lang) : null;
        if (command !== null) return <CommandCard key={i} command={command} labels={commandLabels!} streaming={streaming} />;
        return (
          <pre key={i} className="chat-md-pre">{block.code}</pre>
        );
      }
      case "details":
        return (
          <DetailsBlock
            key={i}
            summary={block.summary}
            body={block.body}
            tableLabel={tableLabel}
            detailsLabel={detailsLabel}
            embedLabels={embedLabels}
            streaming={streaming}
            spaced={spaced}
            commandLabels={commandLabels}
          />
        );
      case "quote":
        return (
          <blockquote key={i} className={`chat-md-quote ${spaced ? "mt-2" : ""}`}>
            {/* Each quote in a quote is a call inside this one: past what anybody quotes, the rest is said as it was written. */}
            {quoted < MAX_QUOTES_DEEP ? renderText(block.body, tableLabel, detailsLabel, embedLabels, streaming, commandLabels, quoted + 1) : block.body}
          </blockquote>
        );
      case "embed":
        // A half-streamed shortcode draws nothing until it is whole.
        return block.attrs && embedLabels ? <EmbedBlock key={i} attrs={block.attrs} labels={embedLabels} spaced={spaced} /> : null;
      case "heading":
        return block.level <= 2 ? (
          <h2 key={i} className={`chat-md-h2 ${spaced ? "mt-2.5" : ""}`}>{renderInline(block.text, `h-${i}`)}</h2>
        ) : (
          <h3 key={i} className={`chat-md-h3 ${spaced ? "mt-2" : ""}`}>{renderInline(block.text, `h-${i}`)}</h3>
        );
      case "table":
        return (
          // The bubble is narrow and capped at 85% of the thread, so a wide
          // table has to scroll INSIDE itself; letting it set the bubble's
          // width would push the whole popup out of shape.
          // A region that scrolls needs its own tab stop, or a keyboard-only
          // reader cannot reach the columns past the right edge (WCAG 2.1.1).
          // Focusable means it also needs a name, hence the label.
          <div
            key={i}
            role="region"
            aria-label={tableLabel}
            tabIndex={0}
            className={`${spaced ? "mt-2" : ""} max-w-full overflow-x-auto`}
          >
            <table className="chat-md-table">
              {block.header && (
                <thead>
                  <tr>
                    {block.header.map((cell, ci) => (
                      <th key={ci}>{renderInline(cell, `t-${i}-h-${ci}`)}</th>
                    ))}
                  </tr>
                </thead>
              )}
              <tbody>
                {block.rows.map((row, ri) => (
                  <tr key={ri}>
                    {row.map((cell, ci) => (
                      <td key={ci}>{renderInline(cell, `t-${i}-${ri}-${ci}`)}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case "list":
        return (
          <div key={i} className="my-1.5">
            {block.items.map((item, li) => (
              <div key={li} className="flex gap-2 mb-1">
                <span className="chat-md-marker">{item.marker}</span>
                <span className="min-w-0">{renderInline(item.text, `${i}-${li}`)}</span>
              </div>
            ))}
          </div>
        );
      default:
        return (
          <div key={i} className={spaced ? "mt-2" : ""}>
            {block.lines.map((line, li) => (
              <span key={li}>
                {li > 0 && <br />}
                {renderInline(line, `${i}-${li}`)}
              </span>
            ))}
          </div>
        );
    }
  });
}

/**
 * The same message as plain speech, for an accessible name.
 *
 * A control's accessible name is read aloud verbatim, so the markdown source
 * cannot go in it: `*"seventeen copper bells"*` is announced as "asterisk
 * quote seventeen copper bells quote asterisk", and a fenced block reads its
 * backticks out one by one. The audio player's label was the raw `msg.text`,
 * so every emphasis mark, link URL and heading hash in a spoken reply landed
 * in the screen reader.
 *
 * Deliberately in this file and not next to the player: it strips the same
 * markers `renderInline`/`renderText` consume, so the two cannot drift into
 * disagreeing about what counts as markup. Where it differs it strips MORE,
 * never less: `renderText` only promotes `##`/`###` to headings and only
 * bullets a paragraph made entirely of them, while this drops any leading
 * `#`s and any leading bullet. That asymmetry is the safe one — a stray `#`
 * that stays on screen costs nothing, but spoken aloud it is just noise.
 *
 * `max` is a budget for the SPOKEN name, so it cuts on a word boundary — the
 * previous `slice(0, 100)` could stop mid-word, and mid-token, which is worse
 * out loud than it looks on screen.
 */
export function plainTextForLabel(text: string, max = 100): string {
  // An `[embed … /]` is drawn, not read: its title at most.
  const flat = withoutEmbedShortcodes(text)
    // The one HTML the renderer consumes (see DETAILS_OPEN_RE): the tags are
    // layout, never words, and read out they are "less than details greater
    // than". The summary and the body stay — they are the aside's own text.
    .replace(/<\/?details(?:\s[^>]*)?>/gi, " ")
    .replace(/<\/?summary(?:\s[^>]*)?>/gi, " ")
    // Fenced blocks first: their content may contain any other marker.
    .replace(/```[\s\S]*?```/g, (seg) => seg.slice(3, -3).replace(/^\w*\n/, ""))
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    // Headings and list bullets are line-leading, so anchor them per line.
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*]\s+/gm, "")
    // Tables, since renderText draws them as real tables. A `|---|---|` divider
    // is pure layout and says nothing out loud, so it goes entirely; the cell
    // walls of a real row become spaces, or the label is read as "pipe CPU
    // pipe 6x Cortex-A78AE pipe".
    .replace(/^\s*\|[\s:|-]*-[\s:|-]*\|\s*$/gm, " ")
    // Reusing splitTableRow is what keeps the walls in step with the table on
    // screen: it knows `\|` is an escaped pipe and belongs in the cell, where
    // splitting on a bare `|` left the backslash behind to be read out loud.
    // Inline code is already unwrapped by the time we reach here, so a pipe
    // that was inside `` ` `` does separate cells in the label — which is the
    // quieter reading anyway, and the pipe itself is never spoken either way.
    .replace(/^\s*\|.*\|\s*$/gm, (row) => ` ${splitTableRow(row).join(" ")} `)
    .replace(/\s+/g, " ")
    .trim();
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  // Only honour the word boundary if one exists late enough to leave a useful
  // label; a single very long token still gets truncated rather than dropped.
  return `${(lastSpace > max * 0.5 ? cut.slice(0, lastSpace) : cut).trimEnd()}…`;
}

/**
 * Accessible name for a spoken reply's player.
 *
 * The message body is already on screen and already read by the message
 * itself, so this is a short identifying fragment, not a second copy — but it
 * has to be there: a transcript can hold several players, and "audio" three
 * times over tells a screen-reader user nothing about which is which.
 *
 * Hand it the text as the BUBBLE shows it, never the stored text: directives
 * are lifted at render on both chat surfaces, so the raw string still carries
 * the `EMAIL:` ids and the absolute `MEDIA:` paths a player must not announce.
 *
 * Shared rather than defined beside each player: the mascot chat and the
 * full-screen chat both draw one, and every previous label rule had to be
 * fixed twice.
 */
export function audioLabel(text: string | undefined, prefix: string): string {
  const spoken = text ? plainTextForLabel(text, 100) : "";
  return spoken ? `${prefix}: ${spoken}` : prefix;
}
