// Clawdle's document model (TASK-2881): the shared canvas the owner and the
// agent draw on together, and the ONE vocabulary of changes both of them —
// and undo — speak.
//
// A canvas is a white page `width` × `height` (page pixels) holding `objects`
// bottom to top: every vector of the Screenshot editor (the Annotation union
// of src/lib/screenshot/annotations.ts, reused as it is) and rasters — an
// `image` object whose bytes are an asset stored beside the canvas (store.ts).
// `rev` counts applied ops: every op makes exactly one new rev.
//
// THE OPS (`ClawdleOp`), each a JSON object named by `op`:
//   add      {object}              object.id optional — a missing one is made
//                                  here (deterministically, `o<rev>`)
//   update   {id, patch}           fields merged onto the object; its id and
//                                  type never change. A new strokeWidth carries
//                                  fontSize / radius / size along as the
//                                  Screenshot editor's width tool does.
//   remove   {id}                  the eraser
//   reorder  {id, index}           0 = bottom; clamped to the stack
//   clear    {}                    every object goes, the page stays
//   crop     {rect}                the page becomes `rect` (clamped, whole
//                                  pixels); objects move with it, those wholly
//                                  outside go
//   resize   {width, height, scale?}  scale (default true) scales the objects
//                                  with the page; false only resizes the page
//   rename   {title}
//   undo {}, redo {}               one shared timeline (history.ts): every
//                                  CALL is one step, whoever made it — except
//                                  that an undo or redo ends the step, and
//                                  what follows it in the call is a new one
//
// `applyOps(doc, ops, {history})` is the server's: pure, validates everything
// (types, finite numbers, caps, unknown fields refused), all-or-nothing, and
// answers the ops as APPLIED (`AppliedOp`) — ids filled in, defaults filled
// in, crop/reorder clamped, and undo/redo carrying the content they restored,
// so any client can replay them without the server's history. `replayOps`
// is the client's side of that: the applied ops over its own copy.
//
// Relative imports only: mcp/ may import this file.

import {
  ANNOTATION_TYPES,
  MAX_STROKE_POINTS,
  MAX_TEXT_LENGTH,
  annotationBounds,
  emojiSizeFor,
  fontSizeFor,
  moveAnnotation,
  scaleAnnotation,
  stepRadiusFor,
  type Annotation,
  type TextMeasurer,
} from "../screenshot/annotations";
import {
  HISTORY_LIMIT,
  canRedo as historyCanRedo,
  canUndo as historyCanUndo,
  createHistory,
  pushHistory,
  redo as historyRedo,
  replacePresent,
  undo as historyUndo,
  type History,
} from "../screenshot/history";
import { MAX_IMAGE_SIDE, clampRect, expandRect, normalizeRect, rectsIntersect, unionRects, type Point, type Rect } from "../screenshot/geometry";

export type { Annotation, History, Point, Rect };

export const CLAWDLE_APP_ID = "clawdle";
/** The page every canvas is drawn on. */
export const PAGE_COLOR = "#ffffff";
export const DEFAULT_TITLE = "Untitled";
export const DEFAULT_CANVAS_WIDTH = 1600;
export const DEFAULT_CANVAS_HEIGHT = 1000;
/** Ink on a white page: the darkest of the Screenshot palette. */
export const DEFAULT_COLOR = "#111827";
export const DEFAULT_STROKE_WIDTH = 4;

// ── caps ────────────────────────────────────────────────────────────────────
export const MAX_CANVAS_SIDE = MAX_IMAGE_SIDE;
export const MAX_OBJECTS = 2000;
export const MAX_OPS_PER_CALL = 500;
/** How far from the page a coordinate may lie. */
export const MAX_COORD = 100_000;
/** Stroke widths, font sizes, radii and stamp sizes. */
export const MAX_SIZE = 4000;
export const MAX_TITLE_LENGTH = 120;
export const MAX_EMOJI_LENGTH = 16;
export const MAX_STEP_NUMBER = 9999;
export const MAX_ID_CHARS = 64;
export const MAX_CANVAS_ID_CHARS = 40;
export const CLAWDLE_HISTORY_LIMIT = HISTORY_LIMIT;
export { MAX_STROKE_POINTS, MAX_TEXT_LENGTH };

// ── the document ────────────────────────────────────────────────────────────

/** A raster on the canvas: `asset` names bytes stored beside the canvas, drawn stretched into `rect`. */
export interface ImageObject {
  id: string;
  type: "image";
  asset: string;
  rect: Rect;
}

export type ClawdleObject = Annotation | ImageObject;
export type ClawdleObjectType = ClawdleObject["type"];
export const OBJECT_TYPES: readonly ClawdleObjectType[] = [...ANNOTATION_TYPES, "image"];

/** What undo and redo step through: the page and what is on it (not the title). */
export interface CanvasContent {
  width: number;
  height: number;
  objects: readonly ClawdleObject[];
}

export interface ClawdleDoc extends CanvasContent {
  id: string;
  title: string;
  rev: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The fields an add may leave out: the server makes the id and fills the rest in. */
type Defaulted = "id" | "color" | "strokeWidth" | "fontSize" | "radius" | "number" | "size";
type Loosened<T> = T extends unknown
  ? Omit<T, Extract<keyof T, Defaulted>> & Partial<Pick<T, Extract<keyof T, Defaulted>>>
  : never;

/** An object to add: the id may be left to the server; color, strokeWidth and the derived sizes default. */
export type NewObject = Loosened<ClawdleObject>;
/** The fields an update changes. */
export type ObjectPatch = Partial<DistributiveOmit<ClawdleObject, "id" | "type">>;

export type ClawdleOp =
  | { op: "add"; object: NewObject }
  | { op: "update"; id: string; patch: ObjectPatch }
  | { op: "remove"; id: string }
  | { op: "reorder"; id: string; index: number }
  | { op: "clear" }
  | { op: "crop"; rect: Rect }
  | { op: "resize"; width: number; height: number; scale?: boolean }
  | { op: "rename"; title: string }
  | { op: "undo" }
  | { op: "redo" };

export type ClawdleOpName = ClawdleOp["op"];
export const OP_NAMES: readonly ClawdleOpName[] = [
  "add", "update", "remove", "reorder", "clear", "crop", "resize", "rename", "undo", "redo",
];

/** The fields each op takes beside `op`: any other is refused, not ignored. */
const OP_FIELDS: Readonly<Record<ClawdleOpName, readonly string[]>> = {
  add: ["object"],
  update: ["id", "patch"],
  remove: ["id"],
  reorder: ["id", "index"],
  clear: [],
  crop: ["rect"],
  resize: ["width", "height", "scale"],
  rename: ["title"],
  undo: [],
  redo: [],
};

/** An op as it was applied: what the stream carries and `replayOps` takes. */
export type AppliedOp =
  | { op: "add"; object: ClawdleObject }
  | { op: "update"; id: string; patch: ClawdleObject }
  | { op: "remove"; id: string }
  | { op: "reorder"; id: string; index: number }
  | { op: "clear" }
  | { op: "crop"; rect: Rect }
  | { op: "resize"; width: number; height: number; scale: boolean }
  | { op: "rename"; title: string }
  | { op: "undo" | "redo"; content: CanvasContent };

export interface ApplyFailure {
  ok: false;
  error: string;
  code: string;
  /** The HTTP status a route answers this with. */
  status: number;
  /** Which op of the call was refused; null when the call itself was. */
  index: number | null;
}

export type ApplyResult =
  | { ok: true; doc: ClawdleDoc; history: History<CanvasContent>; applied: AppliedOp[] }
  | ApplyFailure;

export interface ApplyOptions {
  /** The canvas's shared timeline; a fresh one (nothing to undo) when absent. */
  history?: History<CanvasContent>;
  /** Whether an image object's asset is stored; unchecked when absent. */
  assetExists?: (asset: string) => boolean;
  historyLimit?: number;
}

export function blankDoc(
  id: string,
  opts: { title?: string; width?: number; height?: number } = {},
): ClawdleDoc {
  return {
    id,
    title: opts.title ?? DEFAULT_TITLE,
    width: opts.width ?? DEFAULT_CANVAS_WIDTH,
    height: opts.height ?? DEFAULT_CANVAS_HEIGHT,
    objects: [],
    rev: 0,
  };
}

export function contentOf(doc: CanvasContent): CanvasContent {
  return { width: doc.width, height: doc.height, objects: doc.objects };
}

/** Whether the picture tools (blur, pixelate, crop) are offered. */
export function hasImage(doc: { objects: readonly ClawdleObject[] } | null | undefined): boolean {
  return !!doc && doc.objects.some((o) => o.type === "image");
}

export function canUndo(history: History<CanvasContent>): boolean {
  return historyCanUndo(history);
}

export function canRedo(history: History<CanvasContent>): boolean {
  return historyCanRedo(history);
}

// ── ids ─────────────────────────────────────────────────────────────────────
//
// Every id that may reach a path (canvas, asset) is REBUILT here one character
// at a time out of its alphabet, as safeAppId does (src/lib/webapp-icon.ts):
// what is used downstream is made of these characters and nothing the caller
// sent. Object ids never reach a path but follow the same rule.

const OBJECT_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-";
const CANVAS_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789-";
const HEX_ALPHABET = "0123456789abcdef";
export const ASSET_EXTENSIONS = ["png", "jpg", "webp"] as const;
export type AssetExtension = (typeof ASSET_EXTENSIONS)[number];

function rebuild(value: unknown, alphabet: string, maxChars: number): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > maxChars) return null;
  let safe = "";
  for (const ch of value) {
    const at = alphabet.indexOf(ch);
    if (at < 0) return null;
    safe += alphabet[at];
  }
  return safe;
}

/** An object id (also the stream's clientId tag): [A-Za-z0-9_-], 1–64 characters. */
export function safeObjectId(value: unknown): string | null {
  return rebuild(value, OBJECT_ID_ALPHABET, MAX_ID_CHARS);
}

/** A canvas id: [a-z0-9-], 1–40 characters. `current` is resolved by the store before this. */
export function safeCanvasId(value: unknown): string | null {
  return rebuild(value, CANVAS_ID_ALPHABET, MAX_CANVAS_ID_CHARS);
}

/** An asset id: 32 lowercase hex (the bytes' sha256) and the format's extension. */
export function safeAssetId(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 40 || value.indexOf(".") !== 32) return null;
  const stem = rebuild(value.slice(0, 32), HEX_ALPHABET, 32);
  const ext = ASSET_EXTENSIONS.find((e) => e === value.slice(33));
  return stem && stem.length === 32 && ext ? `${stem}.${ext}` : null;
}

let idCounter = 0;

/** A fresh object id for a client to send with its add (crypto.randomUUID is absent on plain http). */
export function newObjectId(): string {
  idCounter += 1;
  return `a${idCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

// ── validation ──────────────────────────────────────────────────────────────

class Refusal {
  constructor(readonly code: string, readonly error: string, readonly status: number) {}
}

function refuse(code: string, error: string, status = 400): never {
  throw new Refusal(code, error, status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finite(value: unknown, what: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) refuse("bad_number", `${what} must be a finite number.`);
  if (value < min || value > max) refuse("out_of_range", `${what} must be between ${min} and ${max}.`);
  return value;
}

function positive(value: unknown, what: string, max = MAX_SIZE): number {
  const n = finite(value, what, 0, max);
  if (n <= 0) refuse("out_of_range", `${what} must be more than 0.`);
  return n;
}

function pointOf(value: unknown, what: string): Point {
  if (!isRecord(value)) refuse("bad_object", `${what} must be a point {x, y}.`);
  return { x: finite(value.x, `${what}.x`, -MAX_COORD, MAX_COORD), y: finite(value.y, `${what}.y`, -MAX_COORD, MAX_COORD) };
}

function rectOf(value: unknown, what: string, positiveSize = false): Rect {
  if (!isRecord(value)) refuse("bad_object", `${what} must be a rectangle {x, y, width, height}.`);
  const x = finite(value.x, `${what}.x`, -MAX_COORD, MAX_COORD);
  const y = finite(value.y, `${what}.y`, -MAX_COORD, MAX_COORD);
  const width = positiveSize ? positive(value.width, `${what}.width`, MAX_COORD) : finite(value.width, `${what}.width`, -MAX_COORD, MAX_COORD);
  const height = positiveSize ? positive(value.height, `${what}.height`, MAX_COORD) : finite(value.height, `${what}.height`, -MAX_COORD, MAX_COORD);
  return { x, y, width, height };
}

const COLOR_RE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;

function colorOf(value: unknown): string {
  if (typeof value !== "string" || !COLOR_RE.test(value)) refuse("bad_color", "color must be a hex colour such as #ef4444.");
  return value.toLowerCase();
}

// Control characters break the SVG snapshot and mean nothing on a canvas; a
// new line and a tab are the two a text keeps.
const TEXT_CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/;
const LINE_CONTROL_RE = /[\u0000-\u001f\u007f]/g;

function textOf(value: unknown, what: string, max: number): string {
  if (typeof value !== "string") refuse("bad_text", `${what} must be a string.`);
  const text = value.replace(/\r\n?/g, "\n");
  if (TEXT_CONTROL_RE.test(text)) refuse("bad_text", `${what} may not hold control characters.`);
  if (text.trim().length === 0) refuse("bad_text", `${what} is empty.`);
  if (text.length > max) refuse("too_long", `${what} is longer than ${max} characters.`, 413);
  return text;
}

/** A title as stored: one line, trimmed, 1–MAX_TITLE_LENGTH characters. */
export function cleanTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const title = value.replace(LINE_CONTROL_RE, " ").replace(/\s+/g, " ").trim();
  return title.length >= 1 && title.length <= MAX_TITLE_LENGTH ? title : null;
}

function sideOf(value: unknown, what: string): number {
  return Math.round(finite(value, what, 1, MAX_CANVAS_SIDE));
}

/** A page side as stored: a whole number of pixels, 1–MAX_CANVAS_SIDE; null for anything else. */
export function cleanSide(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= MAX_CANVAS_SIDE ? Math.round(value) : null;
}

const BASE_FIELDS = ["id", "type", "color", "strokeWidth"] as const;
const FIELDS: Record<ClawdleObjectType, readonly string[]> = {
  arrow: [...BASE_FIELDS, "from", "to"],
  line: [...BASE_FIELDS, "from", "to"],
  rect: [...BASE_FIELDS, "rect"],
  ellipse: [...BASE_FIELDS, "rect"],
  blur: [...BASE_FIELDS, "rect"],
  pixelate: [...BASE_FIELDS, "rect"],
  pen: [...BASE_FIELDS, "points"],
  highlighter: [...BASE_FIELDS, "points"],
  text: [...BASE_FIELDS, "at", "text", "fontSize"],
  callout: [...BASE_FIELDS, "at", "tip", "text", "fontSize"],
  step: [...BASE_FIELDS, "at", "number", "radius"],
  emoji: [...BASE_FIELDS, "at", "emoji", "size"],
  image: ["id", "type", "asset", "rect"],
};

/** The size a type derives from its strokeWidth when none is given (annotations.ts's *For helpers). */
const DERIVED_SIZE: Partial<Record<ClawdleObjectType, "fontSize" | "radius" | "size">> = {
  text: "fontSize",
  callout: "fontSize",
  step: "radius",
  emoji: "size",
};

function derivedSize(size: number): number {
  return Math.min(MAX_SIZE, size);
}

function nextStep(objects: readonly ClawdleObject[]): number {
  let highest = 0;
  for (const o of objects) if (o.type === "step" && o.number > highest) highest = o.number;
  return Math.min(MAX_STEP_NUMBER, highest + 1);
}

/**
 * The object rebuilt from its known fields, every one checked. `needId`
 * false lets an add leave the id to the server (answered as "").
 */
function cleanObject(raw: unknown, objects: readonly ClawdleObject[], needId: boolean): ClawdleObject {
  if (!isRecord(raw)) refuse("bad_object", "object must be a JSON object.");
  const type = raw.type;
  if (typeof type !== "string" || !(OBJECT_TYPES as readonly string[]).includes(type)) {
    refuse("bad_type", `type must be one of ${OBJECT_TYPES.join(", ")}.`);
  }
  const t = type as ClawdleObjectType;
  for (const key of Object.keys(raw)) {
    if (!FIELDS[t].includes(key)) refuse("bad_field", `A ${t} has no field "${key.slice(0, 40)}".`);
  }
  let id = "";
  if (raw.id !== undefined) id = safeObjectId(raw.id) ?? refuse("bad_id", "id must be 1-64 characters of A-Z, a-z, 0-9, _ and -.");
  else if (needId) refuse("bad_id", "The object has no id.");

  if (t === "image") {
    const asset = safeAssetId(raw.asset) ?? refuse("bad_asset", "asset must be an asset id this canvas answered an upload with.");
    return { id, type: "image", asset, rect: rectOf(raw.rect, "rect", true) };
  }
  const color = raw.color === undefined ? DEFAULT_COLOR : colorOf(raw.color);
  const strokeWidth = raw.strokeWidth === undefined ? DEFAULT_STROKE_WIDTH : positive(raw.strokeWidth, "strokeWidth");
  switch (t) {
    case "arrow":
    case "line":
      return { id, type: t, color, strokeWidth, from: pointOf(raw.from, "from"), to: pointOf(raw.to, "to") };
    case "rect":
    case "ellipse":
    case "blur":
    case "pixelate":
      return { id, type: t, color, strokeWidth, rect: rectOf(raw.rect, "rect") };
    case "pen":
    case "highlighter": {
      if (!Array.isArray(raw.points) || raw.points.length === 0) refuse("bad_object", "points must be a list of at least one point.");
      if (raw.points.length > MAX_STROKE_POINTS) refuse("too_long", `A stroke holds at most ${MAX_STROKE_POINTS} points.`, 413);
      return { id, type: t, color, strokeWidth, points: raw.points.map((p, i) => pointOf(p, `points[${i}]`)) };
    }
    case "text":
      return {
        id, type: t, color, strokeWidth,
        at: pointOf(raw.at, "at"),
        text: textOf(raw.text, "text", MAX_TEXT_LENGTH),
        fontSize: raw.fontSize === undefined ? derivedSize(fontSizeFor(strokeWidth)) : positive(raw.fontSize, "fontSize"),
      };
    case "callout":
      return {
        id, type: t, color, strokeWidth,
        at: pointOf(raw.at, "at"),
        tip: pointOf(raw.tip, "tip"),
        text: textOf(raw.text, "text", MAX_TEXT_LENGTH),
        fontSize: raw.fontSize === undefined ? derivedSize(fontSizeFor(strokeWidth)) : positive(raw.fontSize, "fontSize"),
      };
    case "step": {
      const number = raw.number === undefined ? nextStep(objects) : finite(raw.number, "number", 1, MAX_STEP_NUMBER);
      if (!Number.isInteger(number)) refuse("bad_number", "number must be a whole number.");
      return {
        id, type: t, color, strokeWidth,
        at: pointOf(raw.at, "at"),
        number,
        radius: raw.radius === undefined ? derivedSize(stepRadiusFor(strokeWidth)) : positive(raw.radius, "radius"),
      };
    }
    case "emoji":
      return {
        id, type: t, color, strokeWidth,
        at: pointOf(raw.at, "at"),
        emoji: textOf(raw.emoji, "emoji", MAX_EMOJI_LENGTH),
        size: raw.size === undefined ? derivedSize(emojiSizeFor(strokeWidth)) : positive(raw.size, "size"),
      };
  }
  return refuse("bad_type", `type must be one of ${OBJECT_TYPES.join(", ")}.`);
}

function cleanObjects(raw: unknown): ClawdleObject[] {
  if (!Array.isArray(raw)) refuse("bad_content", "objects must be a list.");
  if (raw.length > MAX_OBJECTS) refuse("too_many_objects", `A canvas holds at most ${MAX_OBJECTS} objects.`, 413);
  const seen = new Set<string>();
  const objects: ClawdleObject[] = [];
  for (const item of raw) {
    const object = cleanObject(item, objects, true);
    if (seen.has(object.id)) refuse("duplicate_id", `Two objects share the id ${object.id}.`, 409);
    seen.add(object.id);
    objects.push(object);
  }
  return objects;
}

function cleanContent(raw: unknown): CanvasContent {
  if (!isRecord(raw)) refuse("bad_content", "content must be {width, height, objects}.");
  return { width: sideOf(raw.width, "width"), height: sideOf(raw.height, "height"), objects: cleanObjects(raw.objects) };
}

/** A stored document checked whole; null when any part of it is not a canvas. */
export function cleanDoc(raw: unknown): ClawdleDoc | null {
  try {
    if (!isRecord(raw)) return null;
    const id = safeCanvasId(raw.id);
    if (!id || typeof raw.rev !== "number" || !Number.isInteger(raw.rev) || raw.rev < 0) return null;
    return { id, title: cleanTitle(raw.title) ?? DEFAULT_TITLE, rev: raw.rev, ...cleanContent(raw) };
  } catch (err) {
    if (err instanceof Refusal) return null;
    throw err;
  }
}

// ── geometry of any object ──────────────────────────────────────────────────

/** The box that holds everything the object paints. */
export function objectBounds(o: ClawdleObject, measure?: TextMeasurer): Rect {
  return o.type === "image" ? normalizeRect(o.rect) : annotationBounds(o, measure);
}

/** How present mode points: the rest of the page dimmed, or a frame round the part. View state only, never an op. */
export const POINT_WAYS = ["dim", "frame"] as const;
export type PointWay = (typeof POINT_WAYS)[number];

/** `120 80 300 200` as an area of the page (x, y, width, height), or null: an object id holds no space. */
export function areaOf(entry: string): Rect | null {
  const n = entry.trim().split(/\s+/).map(Number);
  if (n.length !== 4 || !n.every(Number.isFinite) || n[2] <= 0 || n[3] <= 0) return null;
  return { x: n[0], y: n[1], width: n[2], height: n[3] };
}

/**
 * The box round what is pointed at — object ids and areas, split by commas —
 * with a little air, inside the page; null when none of it is on the page (any
 * more).
 */
export function pointedPart(content: CanvasContent, point: string, measure?: TextMeasurer): Rect | null {
  const boxes = point.split(",").flatMap((raw) => {
    const entry = raw.trim();
    const o = content.objects.find((one) => one.id === entry);
    const box = o ? objectBounds(o, measure) : areaOf(entry);
    // Each on its own, before the air and the union: two parts past opposite edges have the page between them.
    const onPage = box && box.x < content.width && box.y < content.height && box.x + box.width > 0 && box.y + box.height > 0;
    return onPage ? [clampRect(box, content)] : [];
  });
  const all = unionRects(boxes);
  if (!all) return null;
  const part = clampRect(expandRect(all, Math.max(content.width, content.height) / 100), content);
  return part.width > 0 && part.height > 0 ? part : null;
}

function moveObject(o: ClawdleObject, dx: number, dy: number): ClawdleObject {
  if (o.type === "image") return { ...o, rect: { ...o.rect, x: o.rect.x + dx, y: o.rect.y + dy } };
  return moveAnnotation(o, dx, dy);
}

function scaleObject(o: ClawdleObject, sx: number, sy: number): ClawdleObject {
  if (o.type === "image") {
    return { ...o, rect: { x: o.rect.x * sx, y: o.rect.y * sy, width: o.rect.width * sx, height: o.rect.height * sy } };
  }
  return scaleAnnotation(o, sx, sy);
}

/** Objects a crop or resize moved, held to the same rules as anything added; `hint` says what to do instead. */
function recheck(objects: readonly ClawdleObject[], hint = ""): ClawdleObject[] {
  try {
    return objects.map((o) => cleanObject(o, objects, true));
  } catch (err) {
    if (err instanceof Refusal) refuse("out_of_range", `That would move an object out of range: ${err.error}${hint}`);
    throw err;
  }
}

// ── applying ops ────────────────────────────────────────────────────────────

function freshId(objects: readonly ClawdleObject[], rev: number): string {
  const taken = new Set(objects.map((o) => o.id));
  let id = `o${rev}`;
  for (let n = 1; taken.has(id); n++) id = `o${rev}-${n}`;
  return id;
}

function indexOfId(objects: readonly ClawdleObject[], raw: unknown): { id: string; index: number } {
  const id = safeObjectId(raw) ?? refuse("bad_id", "id must name an object on the canvas.");
  const index = objects.findIndex((o) => o.id === id);
  if (index < 0) refuse("no_such_object", `No object with id ${id} is on the canvas.`, 409);
  return { id, index };
}

function failure(code: string, error: string, status: number, index: number | null): ApplyFailure {
  return { ok: false, error, code, status, index };
}

/**
 * The server's apply: every op of the call checked and applied in order, or
 * none of them. Pure — the history comes in and the new one goes out.
 */
export function applyOps(doc: ClawdleDoc, ops: unknown, opts: ApplyOptions = {}): ApplyResult {
  return run(doc, ops, opts, "server");
}

/**
 * The client's apply of ops the server ALREADY applied (the stream's `op`
 * frames): the same checks, undo and redo taken from the content they carry.
 */
export function replayOps(doc: ClawdleDoc, ops: unknown): ApplyResult {
  return run(doc, ops, {}, "replay");
}

function run(doc: ClawdleDoc, ops: unknown, opts: ApplyOptions, mode: "server" | "replay"): ApplyResult {
  if (!Array.isArray(ops)) return failure("bad_ops", "ops must be a list of ops.", 400, null);
  if (ops.length === 0) return failure("bad_ops", "ops is empty.", 400, null);
  if (ops.length > MAX_OPS_PER_CALL) {
    return failure("too_many_ops", `One call applies at most ${MAX_OPS_PER_CALL} ops.`, 413, null);
  }
  const limit = opts.historyLimit ?? CLAWDLE_HISTORY_LIMIT;
  let content: CanvasContent = contentOf(doc);
  let history: History<CanvasContent> | null = mode === "server" ? (opts.history ?? createHistory(content)) : null;
  let title = doc.title;
  let rev = doc.rev;
  // A call is ONE undo step: its first change is pushed, the rest replace it.
  // An undo or redo in the call ends that step; the changes after it start one.
  let grouped = false;
  const applied: AppliedOp[] = [];

  const record = (next: CanvasContent) => {
    content = next;
    if (!history) return;
    history = grouped ? replacePresent(history, next) : pushHistory(history, next, limit);
    grouped = true;
  };

  for (let i = 0; i < ops.length; i++) {
    try {
      const raw = ops[i];
      if (!isRecord(raw) || typeof raw.op !== "string") refuse("bad_op", "Each op is an object named by \"op\".");
      const fields = Object.prototype.hasOwnProperty.call(OP_FIELDS, raw.op) ? OP_FIELDS[raw.op as ClawdleOpName] : null;
      if (fields) {
        for (const key of Object.keys(raw)) {
          if (key === "op" || fields.includes(key)) continue;
          // A replayed undo or redo carries the content it restored.
          if (mode === "replay" && key === "content" && (raw.op === "undo" || raw.op === "redo")) continue;
          refuse("bad_field", `A ${raw.op} op has no field "${key.slice(0, 40)}".`);
        }
      }
      rev += 1;
      const objects = content.objects;
      switch (raw.op) {
        case "add": {
          if (objects.length >= MAX_OBJECTS) refuse("too_many_objects", `A canvas holds at most ${MAX_OBJECTS} objects.`, 413);
          const cleaned = cleanObject(raw.object, objects, mode === "replay");
          const object = cleaned.id ? cleaned : { ...cleaned, id: freshId(objects, rev) };
          if (objects.some((o) => o.id === object.id)) {
            refuse("duplicate_id", `An object with id ${object.id} is already on the canvas.`, 409);
          }
          if (object.type === "image" && opts.assetExists && !opts.assetExists(object.asset)) {
            refuse("no_such_asset", `No asset ${object.asset} was uploaded to this canvas.`, 409);
          }
          record({ ...content, objects: [...objects, object] });
          applied.push({ op: "add", object });
          break;
        }
        case "update": {
          const { id, index } = indexOfId(objects, raw.id);
          const existing = objects[index];
          if (!isRecord(raw.patch)) refuse("bad_patch", "patch must be an object of the fields to change.");
          if (raw.patch.id !== undefined && raw.patch.id !== id) refuse("bad_patch", "An object's id cannot change.");
          if (raw.patch.type !== undefined && raw.patch.type !== existing.type) {
            refuse("bad_patch", "An object's type cannot change: remove it and add another.");
          }
          const merged: Record<string, unknown> = { ...existing, ...raw.patch, id, type: existing.type };
          // The width tool's rule (restyleAnnotation): the size that follows
          // the weight follows it, unless the patch set that size itself.
          const derived = DERIVED_SIZE[existing.type];
          if (derived && raw.patch.strokeWidth !== undefined && raw.patch[derived] === undefined
            && existing.type !== "image" && raw.patch.strokeWidth !== existing.strokeWidth) {
            delete merged[derived];
          }
          const object = cleanObject(merged, objects, true);
          if (object.type === "image" && existing.type === "image" && object.asset !== existing.asset
            && opts.assetExists && !opts.assetExists(object.asset)) {
            refuse("no_such_asset", `No asset ${object.asset} was uploaded to this canvas.`, 409);
          }
          const next = objects.slice();
          next[index] = object;
          record({ ...content, objects: next });
          applied.push({ op: "update", id, patch: object });
          break;
        }
        case "remove": {
          const { id } = indexOfId(objects, raw.id);
          record({ ...content, objects: objects.filter((o) => o.id !== id) });
          applied.push({ op: "remove", id });
          break;
        }
        case "reorder": {
          const { id, index } = indexOfId(objects, raw.id);
          if (typeof raw.index !== "number" || !Number.isInteger(raw.index)) refuse("bad_number", "index must be a whole number.");
          const to = Math.min(Math.max(raw.index, 0), objects.length - 1);
          const next = objects.slice();
          const [moved] = next.splice(index, 1);
          next.splice(to, 0, moved);
          record({ ...content, objects: next });
          applied.push({ op: "reorder", id, index: to });
          break;
        }
        case "clear":
          if (objects.length > 0) record({ ...content, objects: [] });
          applied.push({ op: "clear" });
          break;
        case "crop": {
          const asked = rectOf(raw.rect, "rect");
          const area = clampRect(
            { x: Math.round(asked.x), y: Math.round(asked.y), width: Math.round(asked.width), height: Math.round(asked.height) },
            content,
          );
          if (area.width < 1 || area.height < 1) refuse("empty_crop", "The crop holds no part of the page.");
          const kept = objects
            .filter((o) => rectsIntersect(objectBounds(o), area))
            .map((o) => moveObject(o, -area.x, -area.y));
          record({ width: area.width, height: area.height, objects: recheck(kept) });
          applied.push({ op: "crop", rect: area });
          break;
        }
        case "resize": {
          const width = sideOf(raw.width, "width");
          const height = sideOf(raw.height, "height");
          if (raw.scale !== undefined && typeof raw.scale !== "boolean") refuse("bad_op", "scale must be true or false.");
          const scale = raw.scale !== false;
          const sx = width / content.width;
          const sy = height / content.height;
          // Every object scales along, on the page or off it: only a crop drops any.
          // One far off the page can scale past the range, which refuses the
          // resize and says how to get it done.
          const next = scale ? objects.map((o) => scaleObject(o, sx, sy)) : objects;
          const hint = " Crop away or erase what lies far off the page, or resize with scale: false.";
          record({ width, height, objects: scale ? recheck(next, hint) : next });
          applied.push({ op: "resize", width, height, scale });
          break;
        }
        case "rename": {
          const next = cleanTitle(raw.title) ?? refuse("bad_title", `title must be 1-${MAX_TITLE_LENGTH} characters.`);
          title = next;
          applied.push({ op: "rename", title: next });
          break;
        }
        case "undo":
        case "redo": {
          const which = raw.op;
          if (mode === "replay") {
            content = cleanContent(raw.content);
          } else {
            const h = history ?? createHistory(content);
            const ready = which === "undo" ? historyCanUndo(h) : historyCanRedo(h);
            if (!ready) refuse(`nothing_to_${which}`, `There is nothing to ${which}.`, 409);
            history = which === "undo" ? historyUndo(h) : historyRedo(h);
            content = history.present;
          }
          // What follows in the same call starts a step of its own.
          grouped = false;
          applied.push({ op: which, content });
          break;
        }
        default:
          refuse("bad_op", `Unknown op "${raw.op.slice(0, 40)}". One of: ${OP_NAMES.join(", ")}.`);
      }
    } catch (err) {
      if (err instanceof Refusal) return failure(err.code, err.error, err.status, i);
      throw err;
    }
  }
  return {
    ok: true,
    doc: { id: doc.id, title, rev, ...content },
    history: history ?? createHistory(content),
    applied,
  };
}
