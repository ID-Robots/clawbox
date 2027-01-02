import fs from "fs";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { randomInt, randomUUID } from "crypto";
import { DATA_DIR, get, getKnownSync, set } from "@/lib/config-store";
import { pushPendingAction } from "@/lib/pending-actions";
import { appProxyPath, isProxyablePort } from "@/lib/clawbox-manifest";
import { MAX_ICON_PROMPT_CHARS } from "@/lib/desktop-apps";
import { glyphColorFor, ICON_COLOR_SETS, isIconColor } from "@/lib/icon-colors";
import { kvGet, kvSet } from "@/lib/kv-store";
import { createSerialLock } from "@/lib/serial-lock";
import { processStore } from "@/lib/process-store";
import { cloudAiLockOn } from "@/lib/feature-engine";
import { hasClawaiToken } from "@/lib/harness/credentials";
import { generateClawaiImage } from "@/lib/harness/clawai-images";

/**
 * A desktop icon for a web app that was created without one. SERVER ONLY.
 *
 * `webapp_create` and `code_project_build` put an app on the desktop with a
 * colour tile and a generic "extension" glyph, because the agent has no way to
 * draw. The box does: the same ClawBox AI credential the chat spends on
 * pictures serves an image model, and one 1024×1024 picture is exactly an icon.
 * So when an app lands with `meta.icon` empty, the box asks for one itself and
 * drops it where the icon route already looks —
 * `data/icons/<appId>.png`, the file `/setup-api/apps/icon/[appId]` serves
 * before it ever proxies the store.
 *
 * THE RULES, all of which exist because this runs behind a tool reply that has
 * already been sent:
 *
 *   - NEVER OVERWRITES. An icon that exists is either the store's cached one
 *     or an earlier generation, and both are worth more than a fresh roll of
 *     the dice. The final step is a `link`, which fails rather than clobbers.
 *   - NEVER THROWS, and never makes the caller wait. Generation takes 5–15 s
 *     against production; the route and the MCP tool answer first and this
 *     runs after (`void ensureWebappIcon(...)`). Every failure is one warn line
 *     and 'skipped' — a missing icon is cosmetic, a failed create is not.
 *   - SILENT WITHOUT A CREDENTIAL. An unlinked box is the normal case, not an
 *     error, so it costs one config read and no log line.
 *   - PNG OR NOTHING. The icon route answers `image/png` unconditionally, so
 *     bytes in any other format would be served under a lying Content-Type.
 *     The magic bytes decide, not the proxy's `output_format`.
 *   - THE PROMPT IS NEVER LOGGED. It carries the app's name and description,
 *     which the agent wrote from the customer's own words.
 *   - ONE PICTURE PER APP, ONE AT A TIME. Every picture is paid for out of the
 *     plan's daily allowance and buffers tens of megabytes on a Jetson while
 *     it downloads, and `code_project_build` fires this on EVERY rebuild of an
 *     app that has no icon yet. So a second call for an app whose picture is
 *     already being drawn joins that call instead of paying again, all
 *     generations go through one slot so a loop that creates N apps opens one
 *     upstream request rather than N, and an app whose generation failed is
 *     not retried for a while — a rebuild ten seconds later would only fail
 *     the same way. A refused credential or a spent allowance is box-wide, so
 *     that pause covers every app, not just the one that hit it.
 *   - THREE TRIES, THEN THE BUILT-IN PICTURE. What has no icon yet waits in
 *     the config store and is asked for again by itself after the pause, also
 *     after a restart. Waiting for a ClawBox AI token, or for the local-only
 *     AI lock to go off, uses no try.
 *   - ONLY FOR AN APP THAT STILL EXISTS. `app_uninstall` can run inside the
 *     generation window, and it removes the app's directory, its icon and its
 *     desktop entry. An icon written after that is an orphan nothing cleans
 *     up, and the desktop nudge below would put the uninstalled app BACK on
 *     the desktop (the handler is add-if-missing). So the app's `meta.json` is
 *     checked right before the write and again right before the nudge.
 *
 * The picture is generated INTO the chat media tree (that is the only place
 * `generateClawaiImage` writes) and moved out of it here: an icon is not a
 * chat picture, must not appear in a transcript, and must not be swept by the
 * 30-day retention that tree runs under.
 */

/** Where the icon route reads from. Same constant, same directory. */
export const ICONS_DIR = path.join(DATA_DIR, "icons");

/**
 * Where deployed apps live. Spelled out rather than imported from
 * code-projects.ts, which imports THIS module — the same constant, the same
 * directory, and no import cycle. `deployWebapp` writes the app's meta.json;
 * the uninstall route removes the whole directory.
 */
const WEBAPPS_DIR = path.join(DATA_DIR, "webapps");

/**
 * The icon route's own whitelist (`/setup-api/apps/icon/[appId]`, the same
 * rule as `APP_ID_RE` in code-projects.ts), repeated rather than imported so
 * this module cannot pull a Next.js route handler into a library: one to
 * sixty-four of these characters and nothing else. An id the route would
 * refuse is an icon nothing could ever fetch, so it is not worth generating.
 */
const APP_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
/**
 * The length every surface that has to NAME an app stops at — the icon route,
 * `apps/skill-info`, the webapps route, `zInstalledAppId` (mcp/lib/schema.ts).
 * A door that decides what may ARRIVE applies it; a door that removes what is
 * already here must not, which is why `safeAppId` takes it as an argument.
 */
export const MAX_APP_ID_CHARS = 64;

/**
 * The app id this module builds paths from, or null for anything else.
 *
 * Every path here — the icon, its temp file, the app's meta.json — is
 * `<dir>/<appId>…`, and the id arrives from a tool argument or a request
 * body. Rather than testing the id and then joining the ORIGINAL string, the
 * value that reaches `path.join` is assembled here, one character at a time,
 * out of the alphabet: whatever the caller sent, what is used downstream is
 * made of these characters and no more than this many of them. The rule is
 * exactly a regex test; it is written this way so the data flow itself shows
 * the cut — a `.test()` guard leaves the caller's string in play, and a
 * static analyser rightly keeps flagging every path built from it.
 */
export function safeAppId(appId: unknown, maxChars: number = MAX_APP_ID_CHARS): string | null {
  if (typeof appId !== "string" || appId.length < 1 || appId.length > maxChars) return null;
  let safe = "";
  for (const ch of appId) {
    const at = APP_ID_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    safe += APP_ID_ALPHABET[at];
  }
  return safe;
}

/** The 8-byte PNG signature; the icon route serves `image/png` and nothing else. */
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

/** The largest icon fetched from a store: a desktop tile, never a body of any size. */
export const ICON_MAX_BYTES = 1024 * 1024;

/** The tile of every app, and the background of its icon, before TASK-4313: what an icon with no recorded colour was drawn on. */
const OLD_DEFAULT_COLOR = "#f97316";

/** Which colour each app's icon has, oldest first, in kv.json: a JSON array of `{ id, color }`. */
const ICON_COLORS_KEY = "icons:colors";
/** Plenty for a desktop, and a bound on the file. */
const MAX_ICON_COLORS = 500;
/** How many of the last Vivid colours a pick avoids: any six picks in a row are then six different ones. */
const AVOID_LAST_COLORS = 5;

/**
 * How much of the name and description reach the prompt. Both are agent-written
 * text; the name is already bounded at 60 by `assertProjectName`, and a
 * description longer than a sentence or two does not make a better glyph.
 */
const MAX_NAME_CHARS = 60;
const MAX_DESCRIPTION_CHARS = 200;

/** Icons are public assets served to every browser; 0644 is the right mode. */
const ICON_FILE_MODE = 0o644;

/**
 * How long a failure is remembered. Long enough that an agent iterating on an
 * app (build, look, build again) does not pay for the same failure on every
 * pass; short enough that a transient proxy fault is retried within the
 * session. The box-wide pause is for the two answers that cannot change in
 * minutes — a refused credential and a spent daily allowance — and is longer
 * for that reason.
 */
const APP_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;
const BOX_FAILURE_COOLDOWN_MS = 15 * 60 * 1000;

/** How many pictures are asked for, in all, for one app that gets none. */
const MAX_TRIES = 3;
/** The apps still without their icon, and the box-wide pause, in the config store (`WaitingIcons`). */
const WAITING_ICONS_KEY = "icons_waiting";

/**
 * The statuses `ClawaiImageError` carries for "the box, not the picture":
 * 503 is the credential (upstream 401/403), 429 is the allowance. Matched on
 * the status rather than `instanceof` because the number is the contract the
 * image module documents, and a mocked module has no class to match against.
 */
const BOX_WIDE_STATUSES = new Set([429, 503]);

export type WebappIconOutcome = "generated" | "kept" | "skipped";

export interface WebappIconHints {
  /** The name under the desktop icon. */
  name: string;
  /** The tile colour as `#rrggbb`; without one the box picks it (`iconColorFor`). */
  color?: string;
  /** What the app does, when known: a project description or an HTML title. */
  description?: string;
  /** The owner's own words for what the icon shows ("Change icon"), bounded by the route that took them. */
  subject?: string;
}

/** One caller at a time up to the generation queue, so pictures are drawn in the order they were asked for. */
const inAskedOrder = createSerialLock();

/** Generations in progress, by app id: a repeat caller joins, never re-posts. */
const inFlight = new Map<string, Promise<WebappIconOutcome>>();

/** The one drawing slot. Per process: the boot hook has its own copy of this
 *  module, and the icons it draws after a restart queue with everybody's. */
const slot = processStore("webapp-icon.slot", () => ({
  /** Is a generation drawing right now? Handed straight from one to the next,
   *  so it is never false while anything is queued. */
  running: false,
  /** Who waits for the slot, by class, each in arrival order. A request is
   *  always served before any background job that is still waiting. */
  waiting: { request: [], background: [] } as Record<GenerationPriority, Array<() => void>>,
}));

/** An app or project whose icon is not drawn yet. */
interface WaitingIcon {
  id: string;
  name: string;
  color?: string;
  description?: string;
  /** The project's folder; a web app that is no project has none. */
  directory?: string;
  /** Pictures asked for so far. At MAX_TRIES it stays listed, so a rebuild does not ask either. */
  tries: number;
  /** Not before this time. */
  retryAt: number;
}

/** In the store rather than in variables: it outlives a restart, and every copy of this module reads the same. */
interface WaitingIcons {
  /** Until when NO app is tried, after the proxy refused the box itself. */
  pausedUntil: number;
  apps: WaitingIcon[];
}

/** The timer for the next retry, and when it is due. */
let retryTimer: NodeJS.Timeout | undefined;
let retryTimerAt = 0;

/**
 * Where the icon for this app lives, whether or not it exists yet.
 *
 * Joined from the REBUILT id, so the one function that says where an icon
 * lives is also the place the rule is applied: a caller that only `.test()`ed
 * its own id still cannot put anything but `<alphabet>.png` under data/icons.
 * It THROWS rather than answering a path, the way `projectDir` does in
 * code-projects.ts, because there is no honest path to return for an id that
 * is not one — every caller already holds an id that has passed this same
 * alphabet (the apps routes rebuild it, project-icon.ts rebuilds it,
 * coding-agent.ts tests it with `validateProjectId`).
 *
 * The ALPHABET only, with no length bound: what makes this one path segment is
 * that none of those characters is a separator or a dot, and the 64 is a rule
 * about what may arrive at a door (see MAX_APP_ID_CHARS). `apps/uninstall`
 * has to name the icon of an app that got in before that rule did.
 */
export function webappIconPath(appId: string): string {
  const id = safeAppId(appId, Number.POSITIVE_INFINITY);
  if (!id) throw new Error("Not an app id");
  return path.join(ICONS_DIR, `${id}.png`);
}

/** Collapse whitespace and cut, so the prompt stays one paragraph. */
function oneLine(text: string, max: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, max);
}

interface IconColorEntry {
  /** The app or project, or "" for a picture that is not an app's own icon ("Change icon"). */
  id: string;
  color: string;
}

/** Lenient: an unreadable list is an empty one, and a colour is still picked. */
function readIconColors(): IconColorEntry[] {
  try {
    const list: unknown = JSON.parse(kvGet(ICON_COLORS_KEY) ?? "[]");
    return Array.isArray(list) ? list.filter((e): e is IconColorEntry => typeof e?.id === "string" && isIconColor(e?.color)) : [];
  } catch {
    return [];
  }
}

function writeIconColors(list: IconColorEntry[]): void {
  try {
    kvSet(ICON_COLORS_KEY, JSON.stringify(list.slice(-MAX_ICON_COLORS)));
  } catch (err) {
    console.warn("[webapp-icon] could not save an icon's colour (continuing):", err instanceof Error ? err.message : err);
  }
}

/** The colour of an app made before colours were recorded: its meta.json's, else the old default its icon was drawn on. */
function olderAppColor(appId: string): string | null {
  const id = safeAppId(appId);
  if (!id) return null;
  try {
    const { color } = JSON.parse(fs.readFileSync(path.join(WEBAPPS_DIR, id, "meta.json"), "utf-8")) as { color?: unknown };
    if (isIconColor(color)) return color;
  } catch {
    // Not deployed, or unreadable: the icon decides.
  }
  return fs.existsSync(webappIconPath(id)) ? OLD_DEFAULT_COLOR : null;
}

/**
 * The background colour of an app's icon and of its tile: the ONE answer for
 * both, so they are always the same.
 *
 * A valid `named` colour always wins. Without one an app keeps the colour it
 * has, and a new one gets a Vivid colour that none of the last few icons had.
 * `appId` is null for a picture that is not an app's own icon.
 *
 * Synchronous from the read to the write, so apps made at the same moment each
 * see the colour the one before them got.
 */
export function iconColorFor(appId: string | null, named?: unknown): string {
  const list = readIconColors();
  const own = appId ? list.find((entry) => entry.id === appId)?.color : undefined;
  let color = isIconColor(named) ? named : own ?? (appId ? olderAppColor(appId) : null);
  if (!color) {
    const vivid = ICON_COLOR_SETS.vivid.map((c) => c.hex as string);
    const last = list.map((entry) => entry.color.toUpperCase()).filter((c) => vivid.includes(c)).slice(-AVOID_LAST_COLORS);
    const free = vivid.filter((c) => !last.includes(c));
    color = free[randomInt(free.length)];
  }
  if (color !== own) {
    writeIconColors([...list.filter((entry) => !appId || entry.id !== appId), { id: appId ?? "", color }]);
  }
  return color;
}

/** The colour an app has right now: a caller's hint is as old as the call, and the app may have been given another since. */
function currentIconColor(appId: string, hint?: string): string {
  return readIconColors().find((entry) => entry.id === appId)?.color ?? iconColorFor(appId, hint);
}

/** An uninstalled app's colour goes with its icon: a later app under the id gets its own. It still counts as recently used. */
export function forgetIconColor(appId: string): void {
  const list = readIconColors();
  if (list.some((entry) => entry.id === appId)) writeIconColors(list.map((entry) => (entry.id === appId ? { ...entry, id: "" } : entry)));
}

/** Three ways to draw the glyph, taken in turn so icons made one after another do not look alike. */
const DRAWING_STYLES = [
  "a bold solid silhouette with one or two details cut out of it",
  "a clean line drawing in one thick, even stroke",
  "a few large, simple geometric shapes put together, with one softer tint of the glyph colour for depth",
];
let nextStyle = randomInt(DRAWING_STYLES.length);

/**
 * The prompt for a DESKTOP APP ICON, as opposed to a picture.
 *
 * Exported so the test can pin what it must and must not ask for. Every
 * clause here is a constraint the desktop imposes, not taste: the tile behind
 * the icon is already the app's colour, so the background must match it; the
 * name is rendered as a label underneath, so any text in the picture is a
 * duplicate that will not match the label's font; and the desktop cuts the
 * tile's corners itself, so a frame drawn in the picture shows as white ones.
 *
 * The caller settles the colour first (`iconColorFor`).
 */
export function buildIconPrompt(hints: WebappIconHints): string {
  const name = oneLine(hints.name, MAX_NAME_CHARS) || "an app";
  const description = oneLine(hints.description ?? "", MAX_DESCRIPTION_CHARS);
  const color = isIconColor(hints.color) ? hints.color : ICON_COLOR_SETS.vivid[0].hex;
  const about = description ? ` The app: ${description}.` : "";
  const subject = oneLine(hints.subject ?? "", MAX_ICON_PROMPT_CHARS);
  const style = DRAWING_STYLES[nextStyle];
  nextStyle = (nextStyle + 1) % DRAWING_STYLES.length;
  return (
    `A desktop app icon for an app called "${name}".${about} ` +
    "Flat, minimal design: one single centred glyph that " +
    (subject
      ? `shows this: ${subject}. `
      : "is a concrete, recognisable object specific to what this app does. " +
        "No generic document, clipboard, magnifying glass or gear unless the app is about exactly that. ") +
    `The glyph is ${glyphColorFor(color)}, drawn as ${style}. ` +
    `The background is one solid ${color} that fills the whole square image edge to edge, all four corners included: ` +
    "no frame, no inner tile, no white corners. High contrast, clean vector look. " +
    "No text, no letters, no words, no numbers, no watermark, no border, no drop shadow, " +
    "no photo. 1024x1024."
  );
}

/**
 * How much of a page is searched for its title. A hint, not a parse: any real
 * page names itself in its first few kilobytes, and the work here must not
 * grow with the size of the create — `webapp_create` accepts megabytes.
 */
const MAX_HINT_SCAN_CHARS = 64 * 1024;

/** The elements a page names itself in, in order of preference. */
const HINT_ELEMENTS: { open: RegExp; close: RegExp }[] = [
  { open: /<title(?=[\s/>])/i, close: /<\/title\s*>/gi },
  { open: /<h1(?=[\s/>])/i, close: /<\/h1\s*>/gi },
];

/** The entities worth decoding for a prompt; the rest are left as written. */
const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  "#39": "'",
  nbsp: " ",
};

/**
 * A one-line description pulled from a page, for a create that carried none.
 *
 * `webapp_create` sends HTML and a name and nothing else, so the closest thing
 * to "what is this app" is what the page calls itself: its `<title>`, else its
 * first `<h1>`. Tags inside are dropped, the common entities are decoded, and
 * the result is one bounded line — it feeds a prompt, not a renderer.
 */
export function htmlHint(html: string): string {
  if (typeof html !== "string" || !html) return "";
  const page = html.slice(0, MAX_HINT_SCAN_CHARS);
  for (const element of HINT_ELEMENTS) {
    const inner = elementText(page, element);
    if (inner === null) continue;
    const line = oneLine(decodeEntities(stripTags(inner)), MAX_DESCRIPTION_CHARS);
    if (line) return line;
  }
  return "";
}

/**
 * The text between the first `<tag …>` and the `</tag>` after it, or null.
 *
 * Three positions looked up in turn rather than `<tag[^>]*>([\s\S]*?)</tag>`:
 * that pattern rescans to the end of the page from every `<tag` it fails to
 * close, which is quadratic on exactly the input an agent can send.
 */
function elementText(page: string, element: { open: RegExp; close: RegExp }): string | null {
  const start = element.open.exec(page);
  if (!start) return null;
  const from = page.indexOf(">", start.index + start[0].length);
  if (from < 0) return null;
  // A global pattern searches from `lastIndex`; it is set on every call, so
  // the shared object carries nothing over from the previous page.
  element.close.lastIndex = from + 1;
  const end = element.close.exec(page);
  if (!end) return null;
  return page.slice(from + 1, end.index);
}

/**
 * Drop the tags inside the text: everything from a `<` to the next `>`, and
 * a `<` that nothing closes is left as written. The same reading as
 * `/<[^>]*>/g`, in one forward pass — that pattern rescans to the end of the
 * text from every `<` once one of them has no `>`, which is quadratic.
 */
function stripTags(text: string): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = text.indexOf("<", at);
    if (open < 0) return out + text.slice(at);
    const close = text.indexOf(">", open + 1);
    if (close < 0) return out + text.slice(at);
    out += `${text.slice(at, open)} `;
    at = close + 1;
  }
}

/**
 * One pass with a table, so what a decode produces is never decoded again:
 * `&amp;lt;` is the four characters `&lt;`, not `<`.
 */
function decodeEntities(text: string): string {
  return text.replace(/&(amp|lt|gt|quot|apos|nbsp|#39);/g, (_, name: string) => ENTITIES[name]);
}

/**
 * Make sure `data/icons/<appId>.png` exists, generating it when the box can.
 *
 * Resolves to what happened and NEVER rejects — see the module comment for why
 * each outcome is what it is. Callers are expected to `void` it.
 *
 * Deliberately not `async`: the in-flight map must be consulted and filled
 * before the first `await`, or two calls in the same tick would both miss it
 * and both post a generation — the very thing the map exists to stop.
 */
export function ensureWebappIcon(appId: string, hints: WebappIconHints): Promise<WebappIconOutcome> {
  // From here on only the rebuilt id exists: every path below is joined from
  // `id`, never from the argument.
  const id = safeAppId(appId);
  if (!id) return Promise.resolve("skipped");
  const pending = inFlight.get(id);
  if (pending) return pending;
  const job = ensureOnce(id, hints)
    .catch((err: unknown): WebappIconOutcome => {
      // `ensureOnce` catches its own; this is belt and braces so the map can
      // never hold a rejected promise that a later caller would be handed.
      warn(id, err instanceof Error ? err.message : String(err));
      return "skipped";
    })
    .finally(() => inFlight.delete(id));
  inFlight.set(id, job);
  return job;
}

function ensureOnce(appId: string, hints: WebappIconHints): Promise<WebappIconOutcome> {
  return ensureIconFile(appId, hints, {
    stillWanted: () => appExists(appId),
    onPlaced: () => nudgeDesktop(appId, hints),
  });
}

/**
 * What a caller of `ensureIconFile` still gets to decide.
 *
 * Everything in this module that is specific to a WEB APP lives behind these
 * two hooks, so a coding-agent project — which has no meta.json and no desktop
 * entry to nudge (src/lib/project-icon.ts) — reuses the generation, the slot,
 * the cooldowns and the never-overwrite placement without inheriting a web
 * app's lifecycle.
 */
export interface IconFileHooks {
  /**
   * Is the thing this icon is FOR still there? Asked twice — before the write
   * and again before `onPlaced` — because generation takes 5–15 s and an
   * uninstall inside that window would leave an orphan icon, and a nudge that
   * put the removed app back on the desktop.
   */
  stillWanted: () => Promise<boolean>;
  /** Ran once the icon is on disk: the desktop nudge, for a web app. */
  onPlaced?: () => Promise<void>;
  /** The folder of a project, kept for a later try; a web app has none. */
  directory?: string;
  /**
   * The full-size picture, handed over before the media-tree copy is removed.
   *
   * The proxy answers 1024×1024 and `data/icons/<id>.png` keeps 256 of it, so a
   * caller that wants another size — a 64 px favicon — has exactly this one
   * moment to take it. Never throws through: a favicon is not worth losing an
   * icon over.
   */
  onBytes?: (bytes: Buffer) => Promise<void>;
}

/**
 * Make sure `data/icons/<id>.png` exists, generating it when the box can.
 *
 * The generic half of `ensureWebappIcon`: same rules, same slot, same
 * cooldowns, and the same three outcomes. `id` must already have been through
 * `safeAppId` — every path below is joined from it.
 */
export async function ensureIconFile(id: string, hints: WebappIconHints, hooks: IconFileHooks): Promise<WebappIconOutcome> {
  const target = webappIconPath(id);
  // In an object, so the lock covers joining the queue and not the drawing.
  const queued = await inAskedOrder(async (): Promise<WebappIconOutcome | { drawing: Promise<WebappIconOutcome> }> => {
    if (await exists(target)) {
      await forgetWaitingIcon(id);
      return "kept";
    }
    await changeWaitingIcons((list) => { noteWaiting(list, id, hints, hooks); });
    if (coolingDown(readWaitingIcons(), id)) return "skipped";
    if (!(await mayAskClawai())) return "skipped";
    return { drawing: drawIconFile(id, target, hints, hooks) };
  });
  return typeof queued === "string" ? queued : queued.drawing;
}

/** Joins the queue before it returns, with the app's colour settled in the same step. */
function drawIconFile(id: string, target: string, hints: WebappIconHints, hooks: IconFileHooks): Promise<WebappIconOutcome> {
  const hint = currentIconColor(id, hints.color);
  return withGenerationSlot(async () => {
    // The wait for the slot can be long (a queue of creates, each 5–15 s);
    // what was true before it may not be now. What is true of the box first,
    // what can happen to the app last, right before the request.
    const mayAsk = await mayAskClawai();
    const otherIcon = await hasOtherIcon(id);
    if (await exists(target)) {
      await forgetWaitingIcon(id);
      return "kept";
    }
    if (!(await hooks.stillWanted())) {
      await forgetGoneIcon(id, hooks);
      return "skipped";
    }
    if (!mayAsk || otherIcon) return "skipped";
    if (!(await takeTry(id, hints, hooks))) return "skipped";

    let generatedPath: string | null = null;
    let placed = false;
    let drawnColor = "";
    let fullSize: Buffer | null = null;
    try {
      drawnColor = currentIconColor(id, hint);
      const result = await generateClawaiImage(buildIconPrompt({ ...hints, color: drawnColor }));
      generatedPath = result.path;
      const bytes = await fsp.readFile(/* turbopackIgnore: true */ generatedPath);
      if (!isPng(bytes)) {
        warn(id, "the picture was not a PNG");
        await rememberFailure(id);
        return "skipped";
      }
      // The app may have been uninstalled, or have got another picture, while this one was drawn.
      const gotOtherIcon = await hasOtherIcon(id);
      if (!(await hooks.stillWanted())) {
        await forgetGoneIcon(id, hooks);
        return "skipped";
      }
      if (gotOtherIcon) return "skipped";
      const outcome = await placeIcon(target, await shrinkIcon(bytes));
      if (outcome === "exists") {
        await forgetWaitingIcon(id);
        return "kept";
      }
      placed = true;
      fullSize = bytes;
    } catch (err) {
      warn(id, err instanceof Error ? err.message : String(err));
      await rememberFailure(id, err);
      return "skipped";
    } finally {
      // Whatever happened, the media-tree copy is not a chat picture and must
      // not linger where the transcript reader could serve it.
      if (generatedPath) await fsp.unlink(generatedPath).catch(() => {});
    }
    await forgetWaitingIcon(id);

    // Outside the try on purpose: a favicon that could not be written is not a
    // failed icon, and must not put this id into the failure cooldown.
    if (fullSize && hooks.onBytes) {
      try {
        await hooks.onBytes(fullSize);
      } catch (err) {
        warn(id, `the icon was placed but its extra sizes were not: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Checked once more before the nudge, because the nudge is what would
    // resurrect an uninstalled app. An uninstall that landed between the
    // check above and the `link` has already removed the icon it knew about,
    // so the one just placed is taken back too rather than left as an orphan.
    if (placed && !(await hooks.stillWanted())) {
      await fsp.unlink(target).catch(() => {});
      return "skipped";
    }
    // Given another colour while this was drawn: the picture stays, so the app
    // goes back to its colour. Loaded lazily: code-projects imports this module.
    if (currentIconColor(id, drawnColor) !== drawnColor) {
      await import("@/lib/code-projects")
        .then(({ putAppOnPictureColor }) => putAppOnPictureColor(id, drawnColor))
        .catch((err: unknown) => warn(id, `the tile was not put on the picture's colour: ${err instanceof Error ? err.message : String(err)}`));
    }
    if (hooks.onPlaced) await hooks.onPlaced();
    return "generated";
  });
}

/**
 * Refused before it joined the queue, because the queue was already as deep as
 * this caller said it could stand. Its own class so a caller can tell "the box
 * is busy drawing" — which is not a fault and must not be retried at once —
 * from a generator that actually failed.
 */
export class GenerationSlotBusy extends Error {}

/**
 * Which queue a generation joins.
 *
 * `background` is the icon pipeline: app icons, project icons and favicons,
 * fire-and-forget, and none of them costs anybody anything by waiting.
 * `request` is a caller with someone on the other end of a connection — a
 * run's own `generate_image` — and it is served before every background job
 * still waiting. Never before the one already drawing: that picture is
 * already being paid for, and abandoning it would spend the allowance for
 * nothing.
 */
export type GenerationPriority = "request" | "background";

/**
 * Run `fn` when no other generation is running.
 *
 * A throw inside `fn` releases the slot like a return does. Within a class the
 * order is arrival order; across classes every waiting request goes first.
 *
 * Exported because the ONE slot has to cover every generation this box pays
 * for — icons, project favicons and a run's own pictures alike — or N callers
 * open N upstream requests against one daily allowance.
 *
 * `maxWaiting` is for callers that hold something while they wait. The icon
 * pipeline passes none: it is fire-and-forget background work, and an icon
 * that waits its turn costs nobody anything. A REQUEST thread is the other
 * case — see the media image route — and one of those queued behind a
 * two-minute upstream budget is a connection and a promise the box cannot
 * reclaim for an answer the caller has already given up on.
 *
 * It counts only what the caller would actually wait for. Background jobs
 * queued behind a request are not ahead of it, so they do not count against
 * it. They used to: every run with pictures on queues its project's icon at
 * start, a box with icons still owed queues several more, and a run's first
 * picture was refused as "busy" in 30 ms behind work it would have jumped
 * (TASK-1355, seen on lab2).
 *
 * The cost is that a steady stream of requests can keep background work
 * waiting. That is bounded: requests are capped by `maxWaiting` and by each
 * run's own picture cap, and a run's pictures come a few at a time with the
 * model's own thinking between them, so the slot falls to the icons in the
 * gaps.
 */
export async function withGenerationSlot<T>(
  fn: () => Promise<T>,
  opts: { maxWaiting?: number; priority?: GenerationPriority } = {},
): Promise<T> {
  const priority = opts.priority ?? "background";
  // Counted at ADMISSION rather than once the caller is running, exactly as
  // the speech queue counts its own: a burst that arrives together must see
  // the earlier arrivals already queued, so nothing before this check or the
  // enqueue below may await.
  if (opts.maxWaiting !== undefined && generationsAhead(priority) > opts.maxWaiting) {
    throw new GenerationSlotBusy("This box is already generating as much as it can queue.");
  }
  await takeGenerationSlot(priority);
  try {
    return await fn();
  } finally {
    releaseGenerationSlot();
  }
}

/** How many generations a new caller of this class would wait for: the one
 *  drawing, and the waiting ones it would not jump. */
function generationsAhead(priority: GenerationPriority): number {
  const running = slot.running ? 1 : 0;
  const requests = slot.waiting.request.length;
  return priority === "request" ? running + requests : running + requests + slot.waiting.background.length;
}

/** Take the slot now if it is free and nobody is queued, or queue for it. */
function takeGenerationSlot(priority: GenerationPriority): Promise<void> {
  if (!slot.running) {
    slot.running = true;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    slot.waiting[priority].push(resolve);
  });
}

/**
 * Hand the slot to the next waiter, requests first, or free it.
 *
 * Handed over rather than freed and re-taken: `slot.running` stays true
 * across the hand-off, so a caller arriving before the next waiter resumes
 * queues behind it instead of slipping in.
 */
function releaseGenerationSlot(): void {
  const next = slot.waiting.request.shift() ?? slot.waiting.background.shift();
  if (next) next();
  else slot.running = false;
}

/** For tests: how many generations hold or wait for the slot right now. */
export function admittedGenerations(): number {
  return generationsAhead("background");
}

/** Lenient about what the list holds; throws when the store cannot be read, and then nothing is drawn. */
function readWaitingIcons(): WaitingIcons {
  const { value, known } = getKnownSync(WAITING_ICONS_KEY);
  if (!known) throw new Error("the list of waiting icons could not be read");
  const saved = value as Partial<WaitingIcons> | null | undefined;
  const apps = Array.isArray(saved?.apps) ? saved.apps : [];
  return {
    pausedUntil: typeof saved?.pausedUntil === "number" ? saved.pausedUntil : 0,
    apps: apps.filter((app) => safeAppId(app?.id) && typeof app.name === "string" && typeof app.tries === "number" && typeof app.retryAt === "number"),
  };
}

/** Read, changed and written in one synchronous step (`set` writes before it answers), so no other change is lost. */
async function changeWaitingIcons(change: (list: WaitingIcons) => void): Promise<void> {
  const list = readWaitingIcons();
  const before = JSON.stringify(list);
  change(list);
  if (JSON.stringify(list) !== before) await set(WAITING_ICONS_KEY, list);
  armWaitingIcons();
}

/** Put an app on the list, or bring what it says up to date: its tries and its pause stay. */
function noteWaiting(list: WaitingIcons, id: string, hints: WebappIconHints, hooks: IconFileHooks): WaitingIcon {
  const at = list.apps.findIndex((app) => app.id === id);
  const old = at < 0 ? undefined : list.apps[at];
  const app: WaitingIcon = {
    id,
    name: oneLine(hints.name, MAX_NAME_CHARS),
    color: hints.color ?? old?.color,
    description: oneLine(hints.description ?? "", MAX_DESCRIPTION_CHARS) || old?.description,
    directory: hooks.directory ?? old?.directory,
    tries: old?.tries ?? 0,
    retryAt: old?.retryAt ?? 0,
  };
  if (old) list.apps[at] = app;
  else list.apps.push(app);
  return app;
}

/** An app that has its icon, or is gone, waits no more. Never throws: what stays listed by mistake goes at its next turn. */
export async function forgetWaitingIcon(appId: string): Promise<void> {
  try {
    await changeWaitingIcons((list) => { list.apps = list.apps.filter((app) => app.id !== appId); });
  } catch {
    // The next turn finds the icon, or the app gone.
  }
}

/** What the icon was for is gone. A project whose run worked in a copy is still there when the copy is not, and keeps its tries. */
async function forgetGoneIcon(appId: string, hooks: IconFileHooks): Promise<void> {
  if (hooks.directory === undefined || !(await exists(hooks.directory))) await forgetWaitingIcon(appId);
}

/** Is there a ClawBox AI token, and is the local-only AI lock off? Otherwise icons wait, and use no try. */
async function mayAskClawai(): Promise<boolean> {
  return !(await cloudAiLockOn()) && (await hasClawaiToken());
}

/** Is this app, or the whole box, inside a failure pause, or has the app had all its tries? */
function coolingDown(list: WaitingIcons, appId: string): boolean {
  const now = Date.now();
  if (now < list.pausedUntil) return true;
  const app = list.apps.find((entry) => entry.id === appId);
  return app !== undefined && (app.tries >= MAX_TRIES || now < app.retryAt);
}

/**
 * Count one try, right before its request: a restart in the middle of a
 * drawing has used it too. False when the app may not be tried now, such as in
 * a pause that began while it was queued.
 */
async function takeTry(id: string, hints: WebappIconHints, hooks: IconFileHooks): Promise<boolean> {
  let taken = false;
  await changeWaitingIcons((list) => {
    if (coolingDown(list, id)) return;
    const app = noteWaiting(list, id, hints, hooks);
    app.tries += 1;
    app.retryAt = Date.now() + APP_FAILURE_COOLDOWN_MS;
    taken = true;
  });
  return taken;
}

/** Start the pause after a failure. An app uninstalled meanwhile is not put back on the list. */
async function rememberFailure(appId: string, err?: unknown): Promise<void> {
  const now = Date.now();
  const status = typeof err === "object" && err !== null ? (err as { status?: unknown }).status : undefined;
  await changeWaitingIcons((list) => {
    const app = list.apps.find((entry) => entry.id === appId);
    if (app) app.retryAt = now + APP_FAILURE_COOLDOWN_MS;
    if (typeof status === "number" && BOX_WIDE_STATUSES.has(status)) list.pausedUntil = now + BOX_FAILURE_COOLDOWN_MS;
  });
}

/**
 * Set the timer for the next waiting icon: when its pause ends, and a slow one
 * for an app that waits for a ClawBox AI token or for the lock. None while nothing waits.
 * Called at start (src/instrumentation.ts) and after every change of the list.
 */
export function armWaitingIcons(): void {
  const now = Date.now();
  let due: number[];
  try {
    const { pausedUntil, apps } = readWaitingIcons();
    due = apps.filter((app) => app.tries < MAX_TRIES).map((app) => {
      const at = Math.max(app.retryAt, pausedUntil);
      return at > now ? at : now + APP_FAILURE_COOLDOWN_MS;
    });
  } catch {
    // Unreadable right now: look again later rather than never.
    due = [now + APP_FAILURE_COOLDOWN_MS];
  }
  if (due.length === 0) return;
  const next = Math.min(...due);
  if (retryTimer && retryTimerAt <= next) return;
  clearTimeout(retryTimer);
  retryTimerAt = next;
  // Bounded: a clock that was set back must not put the next look off for long.
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    void retryWaitingIcons()
      .catch((err: unknown) => console.warn("[webapp-icon] could not try the waiting icons again:", err instanceof Error ? err.message : err))
      .then(armWaitingIcons);
  }, Math.min(next - now, BOX_FAILURE_COOLDOWN_MS));
  retryTimer.unref?.();
}

/** Ask again for every icon whose pause is over, through the same doors as the first time. */
async function retryWaitingIcons(): Promise<void> {
  const list = readWaitingIcons();
  for (const app of list.apps) {
    const isApp = await appExists(app.id);
    const isProject = app.directory !== undefined && (await exists(app.directory));
    if (!isApp && !isProject) {
      await forgetWaitingIcon(app.id);
      continue;
    }
    if (coolingDown(list, app.id)) continue;
    // The app first: an open desktop has to be told. Its project then finds the
    // icon and only writes its favicons, or finds the pause.
    if (isApp) await ensureWebappIcon(app.id, app);
    if (isProject && app.directory) {
      const { ensureProjectIcon } = await import("@/lib/project-icon");
      await ensureProjectIcon({ id: app.id, directory: app.directory, name: app.name, description: app.description });
    }
  }
}

/**
 * Has the app a picture that is not in data/icons: one the person had drawn
 * ("Change icon"), or one it brought itself? Then none is drawn for it. It
 * stays listed with its tries, for when that picture is taken away again.
 */
async function hasOtherIcon(appId: string): Promise<boolean> {
  const { customIconPath } = await import("@/lib/custom-icons");
  if (await exists(customIconPath(`installed-${appId}`))) return true;
  const meta = (await get("pref:installed_meta")) as Record<string, { iconUrl?: unknown } | undefined> | undefined;
  const iconUrl = meta && Object.hasOwn(meta, appId) ? meta[appId]?.iconUrl : undefined;
  // Its own address on the icon route (the desktop saves it) only says that one was drawn before.
  return typeof iconUrl === "string" && iconUrl !== "" && iconUrl.split("?")[0] !== `/setup-api/apps/icon/${appId}`;
}

/** The desktop draws an icon at 48 CSS px at most; 256 is crisp on a 4× display. */
const ICON_PX = 256;

/**
 * Bring the picture down to icon size.
 *
 * The proxy answers 1024×1024 (~1.1 MB of PNG per icon); a desktop with a
 * dozen generated apps would ship a dozen megabytes of icons on every load
 * over the tunnel. `sharp` is already a dependency (Next's image optimiser),
 * loaded lazily so a box where its native binding will not load keeps the
 * full-size picture rather than no icon at all.
 *
 * `alpha` keeps an alpha channel in the PNG even when the picture is opaque
 * (the image model's are): an ICO's PNG image has to be RGBA (project-icon.ts).
 *
 * `strict` throws instead of handing the bytes back, for a caller about to
 * replace a good icon: bytes that cannot be decoded may still start like a PNG.
 */
export async function shrinkIcon(bytes: Buffer, size: number = ICON_PX, opts: { alpha?: boolean; strict?: boolean } = {}): Promise<Buffer> {
  try {
    const { default: sharp } = await import("sharp");
    const resized = sharp(bytes).resize(size, size, { fit: "cover" });
    return await (opts.alpha ? resized.ensureAlpha() : resized).png({ compressionLevel: 9 }).toBuffer();
  } catch (err) {
    if (opts.strict) throw err;
    return bytes;
  }
}

/**
 * Put the bytes at `target` without ever replacing what is there.
 *
 * A temp file in the same directory takes the whole write, then a hard LINK
 * gives it its final name: `link` is atomic like `rename` but fails with
 * EEXIST where `rename` would silently overwrite, which is the guarantee the
 * module comment makes. The temp name is removed either way.
 */
export async function placeIcon(target: string, bytes: Buffer): Promise<"placed" | "exists"> {
  const dir = path.dirname(target);
  await fsp.mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(target)}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmp, bytes, { mode: ICON_FILE_MODE });
    // `writeFile`'s mode is masked by the umask; the icon has to be readable
    // by the web server whatever the umask was.
    await fsp.chmod(tmp, ICON_FILE_MODE).catch(() => {});
    try {
      await fsp.link(tmp, target);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return "exists";
      throw err;
    }
    return "placed";
  } finally {
    await fsp.unlink(tmp).catch(() => {});
  }
}

/**
 * Tell an open desktop the icon is there.
 *
 * The desktop remembers a source that 404'd for as long as its props stay the
 * same, and the app was registered BEFORE this icon existed, so it has to be
 * told. The message is the same `register_webapp` action the MCP tool pushes
 * when it creates the app — the handler in page.tsx is idempotent on the app
 * list and rewrites `iconUrl`, and a changed `iconUrl` is what makes
 * `InstalledAppIcon` try again. The `?v=` makes the new URL differ from the
 * old empty one, from any earlier generation's, and from whatever the browser
 * has cached under the bare URL for an app that once used this id.
 *
 * Best effort and one-way, like `notifyOwner`: the icon is on disk and the
 * next desktop load finds it whether or not this lands. It goes onto the
 * owner-notice ring (src/lib/pending-actions.ts), so every open desktop gets
 * it and none can consume it away from the others.
 */
async function nudgeDesktop(appId: string, hints: WebappIconHints): Promise<void> {
  try {
    // The notice shows a hidden app again, and after a later try the person may have hidden it.
    const hidden = await get("pref:hidden_installed");
    if (Array.isArray(hidden) && hidden.includes(appId)) return;
    await pushPendingAction({
      type: "register_webapp",
      appId,
      name: oneLine(hints.name, MAX_NAME_CHARS) || appId,
      color: currentIconColor(appId, hints.color),
      url: await desktopUrlOf(appId),
      iconUrl: `/setup-api/apps/icon/${appId}?v=${Date.now()}`,
    });
  } catch {
    // A nudge that fails to land is a reload away from being moot.
  }
}

/**
 * Where the desktop opens the app the nudge is about. A server app registered
 * under `/apps/<id>/` (its meta.json carries the port — src/lib/app-proxy.ts)
 * opens THERE. Its `/setup-api/webapps` page is only a stub that moves the
 * frame on with a script, and a navigation a sandboxed frame makes itself
 * carries no cookie: the owner, signed in, met the box's login screen inside
 * the app's window the moment its icon arrived and this nudge replaced the
 * window's address. Anything else opens its page, as before.
 */
async function desktopUrlOf(appId: string): Promise<string> {
  try {
    const meta = JSON.parse(await fsp.readFile(path.join(WEBAPPS_DIR, appId, "meta.json"), "utf-8")) as { port?: unknown } | null;
    if (isProxyablePort(meta?.port)) return appProxyPath(appId);
  } catch {
    // No registration, or one that cannot be read: the app's page.
  }
  return `/setup-api/webapps?app=${appId}`;
}

export function isPng(bytes: Buffer): boolean {
  return bytes.length >= PNG_SIGNATURE.length && bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE);
}

/**
 * The body of a fetched icon, or null when it is larger than `max`.
 *
 * Counted as it arrives rather than buffered whole and measured after: the far
 * side decides how long a body is, and `arrayBuffer()` would hold all of it in
 * memory before any cap could refuse it. A declared Content-Length over the
 * cap is refused before a byte is read. A body that breaks off throws, so the
 * caller's own failure path runs, as it did for `arrayBuffer()`.
 */
export async function readIconBytes(res: Response, max: number = ICON_MAX_BYTES): Promise<Buffer<ArrayBuffer> | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  const reader = res.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks, total);
}

/**
 * Is the app still deployed? Its meta.json goes when the app is uninstalled.
 *
 * `appId` must already have been through `safeAppId` — the same contract
 * `ensureIconFile` states, and for the same reason: the path below is joined
 * from it. Its only caller is `ensureOnce`, which is reached from
 * `ensureWebappIcon` after the rebuild.
 */
function appExists(appId: string): Promise<boolean> {
  return exists(path.join(WEBAPPS_DIR, appId, "meta.json"));
}

async function exists(file: string): Promise<boolean> {
  try {
    await fsp.access(file);
    return true;
  } catch {
    return false;
  }
}

/** One line, the app id and the reason — never the prompt. */
function warn(appId: string, reason: string): void {
  console.warn(`[webapp-icon] could not generate an icon for "${appId}" (continuing): ${reason}`);
}
