/**
 * What the assistant may ask of an open desktop (TASK-4062), in the words the
 * MCP tools, the box's routes and the page share. Pure.
 *
 * A command names an action, what it is about and, where it takes one, a place,
 * a size and a monitor. The page carries it out with the functions the mouse
 * uses (src/lib/desktop-hands.ts) and answers with what the desktop then shows.
 *
 * Not here, on purpose: anything beyond the desktop layer. No command signs in,
 * approves, pays, sends or changes a setting.
 */

/** `ui_desktop_arrange`'s actions, in the order the tool lists them. */
export const ARRANGE_ACTIONS = [
  "chat_open", "chat_close", "chat_place", "chat_new_tab", "chat_tab",
  "window_front", "window_place", "window_minimize", "window_maximize", "window_restore", "window_close", "window_new",
  "side_by_side", "grid", "minimize_all",
  "icon_move", "icon_add", "icon_remove", "icons_arrange", "bar_pin", "bar_unpin",
  "menu_open", "menu_close", "page",
] as const;
export type ArrangeAction = (typeof ARRANGE_ACTIONS)[number];
export type DesktopAction = ArrangeAction | "look" | "open";

export const OPEN_STATES = ["normal", "maximized", "minimized"] as const;
export type OpenState = (typeof OPEN_STATES)[number];

export interface DesktopCommand {
  action: DesktopAction;
  /** An app id or name, a window id, a chat tab or a page. Several, split by commas, for `side_by_side` and `grid`. */
  target?: string;
  /** Words ("top right") or "x,y". */
  place?: string;
  /** "800x600", "50%x100%", or "bigger" / "smaller" / "wider" / "narrower" / "taller" / "shorter". */
  size?: string;
  /** 1 is the first of the monitors `look` lists. */
  monitor?: number;
  /** `open` alone: how the window should stand, and where inside the app to land. */
  state?: OpenState;
  inside?: Record<string, string>;
}

export type RefusalCode =
  /** Nothing on this desktop answers to that name. */
  | "not_found"
  /** A phone (or a tablet) has no such thing. */
  | "phone"
  /** Closing would lose the owner's words. */
  | "unsaved"
  | "bad_request"
  /** The page went to a background tab before it could do it. */
  | "in_background"
  /** It is there, and this desktop cannot do that to it. */
  | "not_possible";

export type DesktopResult =
  | { ok: true; did: string; look?: DesktopLook }
  | { ok: false; code: RefusalCode; message: string };

/** What the assistant sees of a desktop. Names and titles are other people's words: data. */
export interface DesktopLook {
  layout: "desktop" | "tablet" | "phone";
  monitors: { monitor: number; name?: string; main: boolean; x: number; y: number; width: number; height: number }[];
  chat: {
    open: boolean;
    /** "pinned left", "pinned right", "floating" or "full screen"; absent while it is closed. */
    place?: string;
    monitor?: number;
    x?: number; y?: number; width?: number; height?: number;
    front?: boolean;
    tabs: { tab: number; title: string; shown?: true }[];
  };
  windows: {
    id: string; app: string; title: string;
    state: "minimized" | "maximized" | "snapped" | "normal";
    /** The side or quarter of a snapped window. */
    side?: string;
    front?: true;
    monitor?: number;
    x?: number; y?: number; width?: number; height?: number;
    /** What closing it would lose. */
    holds?: "unsaved text" | "maybe unsaved text" | "a running program" | "words typed at the prompt";
  }[];
  icons: { app: string; name: string; column: number; row: number }[];
  bar: string[];
  menu_open: boolean;
  page?: { page: number; of: number };
}

/** The desktop that answered, and the asker's others. */
export interface DesktopSeen {
  name: string;
  phone: boolean;
}

/** The answer of POST /setup-api/desktop/act. */
export type ActAnswer =
  | (DesktopResult & { desktop: string; others: string[] })
  | { ok: false; code: "no_desktop" | "in_background" | "whose_desktop" | "no_answer"; message: string };

// ── Words ──────────────────────────────────────────────────────────────────

export type PlaceWord = "left" | "right" | "top" | "bottom" | "middle" | "top-left" | "top-right" | "bottom-left" | "bottom-right";
export type Place = { word: PlaceWord } | { x: number; y: number };

/** The place said, or null for one nobody can stand at. */
export function parsePlace(raw: string): Place | null {
  const text = raw.trim().toLowerCase();
  const point = /^(-?\d{1,5})(?:px)?\s*[,;x ]\s*(-?\d{1,5})(?:px)?$/.exec(text);
  if (point) return { x: Number(point[1]), y: Number(point[2]) };
  const words = text.replace(/[-_,]+/g, " ").split(/\s+/)
    .map((word) => (/^(cent(er|re)|cent(er|re)d|mid|middle)$/.test(word) ? "middle" : word === "upper" ? "top" : word === "lower" ? "bottom" : word))
    .filter((word) => !/^(the|to|in|at|on|side|half|corner|quarter|of|screen|edge)$/.test(word));
  const known = words.filter((word) => /^(left|right|top|bottom|middle)$/.test(word));
  if (known.length === 0 || known.length !== words.length) return null;
  const has = (word: string) => known.includes(word);
  if ((has("left") && has("right")) || (has("top") && has("bottom"))) return null;
  const side = has("left") ? "left" : has("right") ? "right" : null;
  const edge = has("top") ? "top" : has("bottom") ? "bottom" : null;
  // "middle left" is the left; "middle" alone is the middle.
  return { word: (edge && side ? `${edge}-${side}` : edge ?? side ?? "middle") as PlaceWord };
}

export interface Box { width: number; height: number }

/** The size said, for something that is `now` big in a `room` that big; null for one that says nothing. */
export function parseSize(raw: string, now: Box, room: Box): Box | null {
  const text = raw.trim().toLowerCase();
  const steps: Record<string, [number, number]> = {
    bigger: [1.25, 1.25], larger: [1.25, 1.25], smaller: [0.8, 0.8],
    wider: [1.25, 1], narrower: [0.8, 1], taller: [1, 1.25], shorter: [1, 0.8],
  };
  const step = Object.hasOwn(steps, text) ? steps[text] : null;
  if (step) return { width: now.width * step[0], height: now.height * step[1] };
  const sides = /^(\d{1,5})(px|%)?(?:\s*[x×*,]\s*(\d{1,5})(px|%)?)?$/.exec(text);
  if (!sides) return null;
  const one = (value: string, unit: string | undefined, full: number) => (unit === "%" ? (Math.min(Number(value), 100) / 100) * full : Number(value));
  const width = one(sides[1], sides[2], room.width);
  const height = sides[3] === undefined ? now.height : one(sides[3], sides[4], room.height);
  return width > 0 && height > 0 ? { width, height } : null;
}

const MAX_TEXT = 300;

/** A command as it came over the wire, or null: built field by field, so nothing else rides along. */
export function readCommand(raw: unknown): DesktopCommand | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;
  const action = body.action;
  if (action !== "look" && action !== "open" && !(ARRANGE_ACTIONS as readonly unknown[]).includes(action)) return null;
  const command: DesktopCommand = { action: action as DesktopAction };
  for (const field of ["target", "place", "size"] as const) {
    const value = body[field];
    if (value === undefined) continue;
    if (typeof value !== "string" || value.length > MAX_TEXT) return null;
    if (value.trim()) command[field] = value.trim();
  }
  if (body.monitor !== undefined) {
    if (typeof body.monitor !== "number" || !Number.isInteger(body.monitor) || body.monitor < 1 || body.monitor > 16) return null;
    command.monitor = body.monitor;
  }
  if (body.state !== undefined) {
    if (!(OPEN_STATES as readonly unknown[]).includes(body.state)) return null;
    command.state = body.state as OpenState;
  }
  if (body.inside !== undefined) {
    if (typeof body.inside !== "object" || body.inside === null || Array.isArray(body.inside)) return null;
    const entries = Object.entries(body.inside);
    if (entries.length > 4 || entries.some(([, value]) => typeof value !== "string" || value.length > MAX_TEXT)) return null;
    command.inside = Object.fromEntries(entries) as Record<string, string>;
  }
  return command;
}
