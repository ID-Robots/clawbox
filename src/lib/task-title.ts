/**
 * The first line of a task, as a title: what a commit subject, a pull
 * request, a run's row and the MCP status all show for it.
 *
 * Tasks arrive as Markdown more often than not, and the first line is a
 * heading — bench cycle 1 (2026-09-05) committed "Coding agent: # Paginate
 * the inventory API", and the same `#` reached the PR title, the run's row
 * and the assistant's status text, each from its own copy of this function.
 * One helper, imported by every surface: the leading heading marks come
 * off, so do closing ones and the emphasis a heading often wears, the first
 * NON-empty line is the title (a task that opens with a blank line has one
 * too), and a line past `max` is cut with an ellipsis. Empty in, empty out —
 * each caller keeps its own fallback word.
 *
 * Kept free of imports: the MCP server (a separate stdio process) reads it
 * beside the browser bundle.
 */
export function taskTitle(text: string, max: number): string {
  const first = (text ?? "").split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
  // Closing marks come off a HEADING only: "Deploy #" is a title with a hash
  // in it, "## Deploy ##" is a heading.
  const heading = /^#{1,6}(?:\s+|$)(.*)$/.exec(first);
  const line = (heading ? heading[1].replace(/\s+#+\s*$/, "") : first)
    .replace(/^(\*\*|__)(.+)\1$/, "$2")
    .trim();
  if (max < 1) return "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

// ── What a run or a team is called where a person reads it (TASK-4089) ──
//
// A run and a team carry a TITLE and a SUBTITLE of their own: written by the
// assistant that asked for the work, else by the run in its first words. Both
// are model text: one line, bounded, quoted wherever a sentence of the box's
// holds one. Commit subjects and pull request titles stay `taskTitle`.

/** Asked for "about 60" and "about 120"; what is a little longer is kept, past these it is cut. */
export const MAX_TITLE_CHARS = 80;
export const MAX_SUBTITLE_CHARS = 160;

export interface WorkName { title?: string; subtitle?: string }

const cut = (line: string, max: number): string =>
  max < 1 ? "" : line.length > max ? `${line.slice(0, max - 1).replace(/[\ud800-\udbff]$/, "").trimEnd()}…` : line;

const CARD = "(?:TASK|CARD|TICKET|ISSUE|BUG|STORY|EPIC|task|card|ticket|issue|bug|story|epic)-\\d+";
const JOINED = "\\s*(?:,|/|&|\\+|\\band\\b)\\s*";
/** A branch by its look: a remote's or a kind's prefix, and for a kind a tail a branch has and a word does not ("fix/improve the page" is a sentence). */
const BRANCH = "(?:(?:origin|upstream)/(?:main|master|beta|dev|develop|development|(?=[\\w./-]*[\\d_/-])[\\w./-]+)|(?:feat|feature|fix|bugfix|hotfix|chore)/(?=[\\w./-]*[\\d_-])[\\w./-]+)(?![\\w/-])";
/**
 * Card numbers, links to a page, and repository, branch and commit names. A
 * title somebody wrote is read by these too, so each asks for more than a
 * slash: `report/invoice`, `UTF-8`, `src/lib` and `and/or` are words.
 */
const REFS = [
  `(?:\\b(?:[Cc]ard|[Tt]ask|[Tt]icket|[Ii]ssue)\\s+)?\\b${CARD}(?:${JOINED}${CARD})*\\b`,
  "https?://[^\\s/]+/\\S+",
  "\\b(?:in|on|of|for|from)?\\s*\\b(?:[Tt]he\\s+)?[Rr]epo(?:sitory)?\\b\\s*[:=]?\\s*[\\w.-]+/[\\w.-]+",
  `\\b(?:(?:[Bb]ase|[Tt]arget)\\s+branch|[Bb]ase|[Bb]ranch)\\b\\s*[:=]?\\s*(?:${BRANCH}|[\\w.-]+/(?=[\\w./-]*[\\d_-])[\\w./-]*[\\w-]|(?:main|master|beta|develop)(?=\\s*(?:[,;.()]|$)))`,
  `\\b${BRANCH}`,
  "\\b(?:[Tt]ip(?=\\s+(?:[0-9]*[a-f]|[0-9]+\\s+or\\s+newer))|[Cc]ommit|[Ss]ha|SHA)\\s+[0-9a-f]{7,40}\\b(?:\\s+or\\s+newer)?",
  "(?<![\\w#-])(?=[0-9]*[a-f])(?=[a-f]*[0-9])[0-9a-f]{7,40}(?![\\w-])",
].join("|");
const ONE_REF = new RegExp(REFS), EVERY_REF = new RegExp(REFS, "g");
/** The word that led to a reference (held by \ufffc) which closed the line. */
const LED_TO_LAST = /\s(?:on|in|for|of|to|from|at|with|and|by|onto|into|against)[\s"'“„([#]*\ufffc[^\p{L}\p{N}]*$/iu;
/** Another tracker's key (`ABC-123: …`), only where it opens a BRIEF's line: anywhere else it may be `UTF-16`, and in a title somebody wrote `GPT-5: …` is a word of it. */
const OPENING_KEY = /^[[(]?(?!(?:UTF|ISO|SHA|RFC)-)[A-Z][A-Z0-9]{1,9}-\d+[\])]?\s*(?:[:,–—|]|-\s)\s*/;

/** A line without what only a tracker or git reads, and without the crumbs taking it out leaves. */
function withoutRefs(line: string, brief = false): string {
  const opened = brief ? line.replace(OPENING_KEY, "") : line;
  if (opened === line && !ONE_REF.test(line)) return line;
  const bare = opened
    // A bracket holding one goes whole: "(tip a03209764 or newer, after …". Unless the line says nothing outside it: then its words are the task.
    .replace(/\s*[([][^()[\]]*(?:[)\]]|$)/g, (group) => (ONE_REF.test(group) ? (/\p{L}/u.test(opened.replace(group, "").replace(LABEL, "")) ? "" : group.replace(/[()[\]]/g, "")) : /^\s*\((?:public|private)\)$/i.test(group) ? "" : group));
  const kept = bare
    .replace(EVERY_REF, "")
    // "…, owner Sam" of a brief's first line; "Owner dashboard" is words.
    .replace(/(^(?=\s*[Oo]wner:)|[,;])\s*[Oo]wner:?\s+\p{Lu}[\p{L}.-]*\s*(?=[,;.]|$)/gu, (named, before) => (brief ? before : named))
    .replace(/\s+/g, " ")
    .replace(/\s+([,;:.!?])/g, "$1")
    .replace(/[,;:](?=[,;:.])|(?<!\.)\.(?=\.(?!\.))/g, "")
    .replace(/^[\s,;:.|/&+–—-]+|[\s,;:|/&+–—-]+$/g, "");
  // That word goes too, and only it: "Let people sign in; TASK-12" keeps its own.
  return (LED_TO_LAST.test(bare.replace(EVERY_REF, "\ufffc")) ? kept.replace(/ (?:on|in|for|of|to|from|at|with|and|by|onto|into|against)\.?$/i, "") : kept).trim();
}

/** Text without the marks that turn its direction, which would show it reordered. */
const noMarks = (text: string): string => text.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");

/** `*sign in*` and `_sign in_`, as whole words: `snake_case`, `5*3*2` and `*.ts` keep theirs. */
const EMPHASIS = /(^|[\s("'“„[])([*_])(?=[\p{L}\p{N}])([^*_]*[^\s*_])\2(?![\p{L}\p{N}*_])/gu;

/** One line of any text without its Markdown, the quotes round it and the braces a translated sentence's slots are written in. A line is read only so far: a brief may be one of thousands of characters. */
const plainLine = (raw: string): string =>
  taskTitle(noMarks(raw.slice(0, 2_000)).replace(/[\p{Cc}\s]+/gu, " ").replace(/^ ?(?:[-*+•>]|\d+[.)]) /, ""), 2_000).replace(/\*\*|[`{}]/g, "").replace(EMPHASIS, "$1$3");
const unquoted = (line: string): string => line.replace(/^["“„«]([^"“”„«»]*)["”“»]$/, "$1").trim();

/** Two words, or a few characters of a script that writes none apart. */
const saysSomething = (line: string): boolean =>
  (line.match(/\p{L}{2,}/gu) ?? []).length > 1 || /[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}]{4}/u.test(line);

/** A brief's own label for the line: "GOAL (owner): …". */
const LABEL = /^(?:goal|task|title|цел|задача)(?:\s*\([^)]*\))?(?:\s*[:：]\s*|\s+[–—-]\s+|$)/i;

/**
 * A title read out of a brief nobody named: its first line that says
 * something once card numbers, repository, branch and commit names are off.
 * "" when no line has a word left, and the caller has its own word for that.
 */
export function readableTitle(text: string, max: number): string {
  let spare = "";
  for (const raw of (text ?? "").split("\n")) {
    const line = unquoted(withoutRefs(withoutRefs(plainLine(raw), true).replace(LABEL, ""), true));
    if (saysSomething(line)) return cut(line, max);
    if (!spare && /[\p{L}\p{N}]/u.test(line)) spare = line;
  }
  return cut(spare, max);
}

/** What a run or a team is called: its own title, else one read out of its brief; "" when neither has a word. */
export function workTitle(work: { title?: string | null; task?: string | null; goal?: string | null }, max: number): string {
  return work.title ? cut(work.title, max) : readableTitle(work.task ?? work.goal ?? "", max);
}

interface AboutRun { title?: string | null; task?: string | null; subtitle?: string; reviewOf?: string | null; acceptanceOf?: string | null; reviewLoopOf?: string | null }

/**
 * What a run goes by: itself, or, for one the box started about another (its
 * second look, its checks, an answer to a review), that other: its own task is
 * the box's instructions, nobody's words. Where that one is gone, only a title.
 */
export function namedRun(run: AboutRun, find: (id: string) => AboutRun | null | undefined): AboutRun {
  const about = run.reviewOf ?? run.acceptanceOf ?? run.reviewLoopOf;
  return about ? find(about) ?? { title: run.title, subtitle: run.subtitle } : run;
}

/** One line of model text as a title: no control or direction marks, no markup, no refs; "" for none. */
function nameLine(raw: unknown, max: number, redact: (text: string) => string): string {
  if (typeof raw !== "string") return "";
  // The marks go before the redaction: one inside a key would hide it. And once more before the cut, which would leave the front of one: taking the markup off can uncover it.
  return cut(redact(withoutRefs(unquoted(plainLine(redact(noMarks(raw)))))), max);
}

/**
 * A title and a subtitle as they are kept: from a caller, a plan or the disk.
 * Never a reason to refuse the work: what is not text, or says nothing once
 * cleaned, is left out. A subtitle alone is kept; the title then comes from the brief.
 */
export function readWorkName(raw: { title?: unknown; subtitle?: unknown } | null | undefined, redact: (text: string) => string = (text) => text): WorkName {
  const title = nameLine(raw?.title, MAX_TITLE_CHARS, redact), subtitle = nameLine(raw?.subtitle, MAX_SUBTITLE_CHARS, redact);
  return { ...(title ? { title } : {}), ...(subtitle && subtitle !== title ? { subtitle } : {}) };
}

/** The two lines a run names itself with (coding-work-name.ts asks for them), at the start of what it says, and the rest of it; null when it does not. */
export function readOwnName(text: string, redact?: (text: string) => string): { name: WorkName; rest: string } | null {
  const said = /^\s*(?:\*\*|#+ )?Title(?:\*\*)?:(?:\*\*)?[ \t]*(\S[^\n]*)(?:\n\s*(?:\*\*|#+ )?Subtitle(?:\*\*)?:(?:\*\*)?[ \t]*([^\n]*))?/i.exec(text);
  const name = said ? readWorkName({ title: said[1], subtitle: said[2] }, redact) : {};
  return said && name.title ? { name, rest: text.slice(said[0].length).trim() } : null;
}

/** What a chat app makes a link, a mention or a command of. File names with an ending no address has are not. */
const TAPPABLE = /:\/\/|[\p{L}\p{N}_-]\.(?!(?:js|jsx|tsx|html|css|json|txt|pdf|csv|png|jpg|yml|yaml)(?![\p{L}\p{N}_-]))\p{L}{2,}|(?:^|[^\p{L}\p{N}_])@\w|(?:^|[^\p{L}\p{N}_/])\/\w/iu;

/** An id as a fixed sentence of the box's names it: with the work's own title before it, in quotes, where it has one. A title is model text and the sentence goes out as the box's, to Telegram too: one with anything to tap in it stays out. */
export function namedId(id: string, title: string | null | undefined): string {
  return title && !TAPPABLE.test(title) ? `"${title.replace(/"/g, "'")}" (${id})` : id;
}
