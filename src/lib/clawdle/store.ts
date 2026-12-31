// Clawdle's server store (TASK-2881): the canvases on disk, the one live copy
// of each in this process, and the stream of applied ops every open window,
// chat card and agent call shares.
//
//   data/clawdle/current.json            {id} — the canvas `current` means
//   data/clawdle/<id>/canvas.json        {v, doc, createdAt, updatedAt, presented}
//   data/clawdle/<id>/assets/<asset>     the bytes of an image object,
//                                        <sha256/32>.<png|jpg|webp>
//
// Every write is a temp file renamed into place, and every write to one
// canvas runs after the one before it (a promise chain per canvas; one more
// for the list and the pointer, always taken first). Ids are REBUILT from
// their alphabets (model.ts) before they reach a path. `current` resolves to
// the pointed canvas; with none, the newest, and on a box with none a blank
// one is made on that first read.
//
// The live copies, the history (undo/redo — in memory only, so a restart
// starts a fresh timeline), the locks and the subscribers live in
// processStore, keyed by the data directory: module-level state is not
// process-wide on this box (src/lib/process-store.ts), and the ops a route
// applies must reach a stream another route copy opened.

import fs from "fs";
import fsp from "fs/promises";
import { createHash, randomBytes, randomUUID } from "crypto";
import path from "../runtime-path";
import { processStore } from "../process-store";
import { resolveConfigRoot } from "../config-store";
import { createHistory, historyValues, type History } from "../screenshot/history";
import {
  applyOps,
  blankDoc,
  canRedo,
  canUndo,
  cleanDoc,
  contentOf,
  safeAssetId,
  safeCanvasId,
  type AppliedOp,
  type AssetExtension,
  type CanvasContent,
  type ClawdleDoc,
} from "./model";

export const MAX_CANVASES = 50;
/** One picture; a 4K screenshot fits. */
export const MAX_ASSET_BYTES = 10 * 1024 * 1024;
export const MAX_ASSETS_PER_CANVAS = 64;
export const MAX_ASSET_BYTES_PER_CANVAS = 100 * 1024 * 1024;
/** canvas.json, whole. */
export const MAX_DOC_BYTES = 4 * 1024 * 1024;
/** An asset nothing references is kept this long: it was uploaded for an add still on its way. */
export const ASSET_GRACE_MS = 10 * 60_000;

export const PRESENT_SURFACES = ["window", "mini", "chat"] as const;
export type PresentSurface = (typeof PRESENT_SURFACES)[number];
/** What can be asked for: a surface to record, or present mode, which is a view and never recorded. */
export const PRESENT_ASKS = [...PRESENT_SURFACES, "present"] as const;
export interface Presented {
  surface: PresentSurface;
  ts: number;
}

/** Who applied an op: a person's session is the owner, the MCP bearer is the agent. */
export type ClawdleActor = "owner" | "agent";

export class ClawdleError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The refused op's place in the call, when one was. */
    readonly index: number | null = null,
  ) {
    super(message);
    this.name = "ClawdleError";
  }
}

export interface CanvasView {
  doc: ClawdleDoc;
  canUndo: boolean;
  canRedo: boolean;
  createdAt: number;
  updatedAt: number;
  presented: Presented | null;
}

export interface CanvasSummary {
  id: string;
  title: string;
  rev: number;
  createdAt: number;
  updatedAt: number;
  presented: Presented | null;
}

/** What a canvas's subscribers hear: one `op` per applied op, in rev order. */
export type CanvasEvent =
  | { type: "op"; rev: number; op: AppliedOp; actor: ClawdleActor; clientId: string | null; canUndo: boolean; canRedo: boolean }
  | { type: "deleted"; id: string };

export type CanvasListener = (event: CanvasEvent) => void;

interface CanvasFile {
  v: 1;
  doc: ClawdleDoc;
  createdAt: number;
  updatedAt: number;
  presented: Presented | null;
}

interface Live {
  file: CanvasFile;
  history: History<CanvasContent>;
}

interface StoreState {
  live: Map<string, Live>;
  locks: Map<string, Promise<unknown>>;
  listeners: Map<string, Set<CanvasListener>>;
  /** The canvases present mode was asked for: the next window on one of them is the way out of it. */
  presenting: Set<string>;
}

const notFound = () => new ClawdleError(404, "not_found", "No such canvas.");

// ── paths ───────────────────────────────────────────────────────────────────

/** Resolved at call time: tests point CLAWBOX_ROOT somewhere new per case. */
function root(): string {
  return path.join(resolveConfigRoot(), "data", "clawdle");
}

function state(): StoreState {
  return processStore<StoreState>(`clawdle:${root()}`, () => ({ live: new Map(), locks: new Map(), listeners: new Map(), presenting: new Set() }));
}

function canvasPaths(id: string): { dir: string; file: string; assets: string } | null {
  const safe = safeCanvasId(id);
  if (!safe) return null;
  const dir = path.join(root(), safe);
  return { dir, file: path.join(dir, "canvas.json"), assets: path.join(dir, "assets") };
}

function assetPath(id: string, asset: string): string | null {
  const paths = canvasPaths(id);
  const safe = safeAssetId(asset);
  return paths && safe ? path.join(paths.assets, safe) : null;
}

function pointerFile(): string {
  return path.join(root(), "current.json");
}

// ── plumbing ────────────────────────────────────────────────────────────────

/** Runs `fn` after everything queued under `key` before it, whether that succeeded or not. */
function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const st = state();
  const prev = st.locks.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  st.locks.set(key, tail);
  void tail.then(() => {
    if (st.locks.get(key) === tail) st.locks.delete(key);
  });
  return run;
}

/** The list and the pointer. Taken BEFORE a canvas's own lock, never after. */
const ROOT_LOCK = "@root";
const canvasLock = (id: string) => `canvas:${id}`;

async function writeAtomic(file: string, data: string | Uint8Array): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(file)}.${randomUUID()}.tmp`);
  try {
    await fsp.writeFile(tmp, data, { mode: 0o600 });
    await fsp.rename(tmp, file);
  } catch (err) {
    await fsp.unlink(tmp).catch(() => {});
    throw err;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

function cleanPresented(raw: unknown): Presented | null {
  if (!raw || typeof raw !== "object") return null;
  const { surface, ts } = raw as Record<string, unknown>;
  const known = PRESENT_SURFACES.find((s) => s === surface);
  return known && typeof ts === "number" && Number.isFinite(ts) ? { surface: known, ts } : null;
}

function parseCanvasFile(text: string, id: string): CanvasFile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const doc = cleanDoc(r.doc);
  if (!doc) return null;
  const stamp = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  return { v: 1, doc: { ...doc, id }, createdAt: stamp(r.createdAt), updatedAt: stamp(r.updatedAt), presented: cleanPresented(r.presented) };
}

/** The canvas's live copy, read from disk on first ask. Call under its lock. */
async function loadLive(id: string): Promise<Live | null> {
  const st = state();
  const cached = st.live.get(id);
  if (cached) return cached;
  const paths = canvasPaths(id);
  if (!paths) return null;
  let text: string;
  try {
    text = await fsp.readFile(paths.file, "utf8");
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
  const file = parseCanvasFile(text, id);
  if (!file) {
    // Kept on disk for whoever wants to look; it is not a canvas this box can open.
    console.warn(`[clawdle] canvas ${id} is unreadable`);
    return null;
  }
  const live: Live = { file, history: createHistory(contentOf(file.doc)) };
  st.live.set(id, live);
  return live;
}

function viewOf(live: Live): CanvasView {
  return {
    doc: live.file.doc,
    canUndo: canUndo(live.history),
    canRedo: canRedo(live.history),
    createdAt: live.file.createdAt,
    updatedAt: live.file.updatedAt,
    presented: live.file.presented,
  };
}

function publish(id: string, event: CanvasEvent): void {
  const listeners = state().listeners.get(id);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(event);
    } catch (err) {
      console.warn("[clawdle] a subscriber failed:", err instanceof Error ? err.message : err);
    }
  }
}

async function canvasIds(): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fsp.readdir(root(), { withFileTypes: true });
  } catch (err) {
    if (isMissing(err)) return [];
    throw err;
  }
  const ids: string[] = [];
  for (const entry of entries) {
    const safe = entry.isDirectory() ? safeCanvasId(entry.name) : null;
    if (safe && safe === entry.name) ids.push(safe);
  }
  return ids;
}

async function readPointer(): Promise<string | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(pointerFile(), "utf8")) as { id?: unknown };
    return safeCanvasId(raw?.id);
  } catch {
    return null;
  }
}

async function canvasExists(id: string): Promise<boolean> {
  if (state().live.has(id)) return true;
  const paths = canvasPaths(id);
  if (!paths) return false;
  try {
    return (await fsp.stat(paths.file)).isFile();
  } catch {
    return false;
  }
}

async function summariesUnlocked(): Promise<CanvasSummary[]> {
  const st = state();
  const out: CanvasSummary[] = [];
  for (const id of await canvasIds()) {
    let file = st.live.get(id)?.file ?? null;
    if (!file) {
      // Read for the summary only: listing does not load every canvas into memory.
      const paths = canvasPaths(id);
      const text = paths ? await fsp.readFile(paths.file, "utf8").catch(() => null) : null;
      file = text ? parseCanvasFile(text, id) : null;
    }
    if (!file) continue;
    out.push({ id, title: file.doc.title, rev: file.doc.rev, createdAt: file.createdAt, updatedAt: file.updatedAt, presented: file.presented });
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
}

async function createUnlocked(opts: { title?: string; width?: number; height?: number }): Promise<CanvasView> {
  if ((await canvasIds()).length >= MAX_CANVASES) {
    throw new ClawdleError(409, "too_many_canvases", `This box keeps at most ${MAX_CANVASES} canvases: delete one first.`);
  }
  const id = safeCanvasId(`c${randomBytes(6).toString("hex")}`)!;
  const paths = canvasPaths(id)!;
  const now = Date.now();
  const file: CanvasFile = { v: 1, doc: blankDoc(id, opts), createdAt: now, updatedAt: now, presented: null };
  await writeAtomic(paths.file, JSON.stringify(file));
  const live: Live = { file, history: createHistory(contentOf(file.doc)) };
  state().live.set(id, live);
  try {
    await writeAtomic(pointerFile(), JSON.stringify({ id }));
  } catch (err) {
    // Not made at all, rather than made and not current: a retry then makes one canvas, not two.
    state().live.delete(id);
    await fsp.rm(paths.dir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
  return viewOf(live);
}

/** Whether `current` may name the canvas: it must open, not merely have a file (a corrupt one does not). */
async function canvasOpens(id: string): Promise<boolean> {
  return (await readCanvas(id)) !== null;
}

/** `current` resolved; call under ROOT_LOCK. The pointed canvas, else the newest, else a blank one made now. */
async function currentUnlocked(): Promise<string> {
  const pointed = await readPointer();
  if (pointed && (await canvasOpens(pointed))) return pointed;
  const newest = (await summariesUnlocked())[0];
  if (newest) {
    await writeAtomic(pointerFile(), JSON.stringify({ id: newest.id }));
    return newest.id;
  }
  return (await createUnlocked({})).doc.id;
}

// ── the canvases ────────────────────────────────────────────────────────────

/** The canvas `current` names; on a box with none, a blank one made now. */
export async function currentCanvasId(): Promise<string> {
  const pointed = await readPointer();
  if (pointed && (await canvasOpens(pointed))) return pointed;
  // Asked again under the lock: two first reads at once make ONE canvas.
  return withLock(ROOT_LOCK, currentUnlocked);
}

/** A route's `[id]`: `current` resolved, anything else rebuilt from the alphabet (null: no such id). */
export async function resolveCanvasId(raw: string): Promise<string | null> {
  if (raw === "current") return currentCanvasId();
  return safeCanvasId(raw);
}

export async function listCanvases(): Promise<{ current: string; canvases: CanvasSummary[] }> {
  // One lock for both: a delete between them cannot leave `current` naming a canvas the list left out.
  return withLock(ROOT_LOCK, async () => ({ current: await currentUnlocked(), canvases: await summariesUnlocked() }));
}

/** A blank white canvas, which becomes current. */
export async function createCanvas(opts: { title?: string; width?: number; height?: number } = {}): Promise<CanvasView> {
  return withLock(ROOT_LOCK, () => createUnlocked(opts));
}

/** The canvas as it is now, loaded on first ask; null when there is none. */
export async function readCanvas(id: string): Promise<CanvasView | null> {
  const safe = safeCanvasId(id);
  if (!safe) return null;
  const cached = state().live.get(safe);
  if (cached) return viewOf(cached);
  const live = await withLock(canvasLock(safe), () => loadLive(safe));
  return live ? viewOf(live) : null;
}

/**
 * The live view and a subscription taken in the SAME tick, so no op falls
 * between the two: an op published after this is heard, one before it is in
 * the view. Null when the canvas is not loaded (call readCanvas first).
 */
export function subscribeCanvas(id: string, listener: CanvasListener): { view: CanvasView; unsubscribe: () => void } | null {
  const st = state();
  const safe = safeCanvasId(id);
  const live = safe ? st.live.get(safe) : undefined;
  if (!safe || !live) return null;
  let set = st.listeners.get(safe);
  if (!set) {
    set = new Set();
    st.listeners.set(safe, set);
  }
  set.add(listener);
  return {
    view: viewOf(live),
    unsubscribe: () => {
      const current = st.listeners.get(safe);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) st.listeners.delete(safe);
    },
  };
}

/** How many streams are open on a canvas (tests: abort cleanup). */
export function subscriberCount(id: string): number {
  const safe = safeCanvasId(id);
  return safe ? state().listeners.get(safe)?.size ?? 0 : 0;
}

export async function deleteCanvas(id: string): Promise<{ current: string | null }> {
  const safe = safeCanvasId(id);
  if (!safe) throw notFound();
  return withLock(ROOT_LOCK, () =>
    withLock(canvasLock(safe), async () => {
      const paths = canvasPaths(safe)!;
      if (!(await loadLive(safe)) && !(await canvasExists(safe))) throw notFound();
      await fsp.rm(paths.dir, { recursive: true, force: true });
      const st = state();
      st.live.delete(safe);
      publish(safe, { type: "deleted", id: safe });
      st.listeners.delete(safe);
      let current = await readPointer();
      if (current === safe || (current && !(await canvasExists(current)))) {
        current = (await summariesUnlocked())[0]?.id ?? null;
        if (current) await writeAtomic(pointerFile(), JSON.stringify({ id: current }));
        else await fsp.rm(pointerFile(), { force: true });
      }
      return { current };
    }),
  );
}

/**
 * The ops of one call, applied whole or not at all, persisted, then published
 * one by one in rev order. Throws ClawdleError with the model's refusal.
 */
export async function applyCanvasOps(
  id: string,
  ops: unknown,
  actor: ClawdleActor,
  clientId: string | null = null,
): Promise<{ rev: number; applied: AppliedOp[]; view: CanvasView }> {
  const safe = safeCanvasId(id);
  if (!safe) throw notFound();
  return withLock(canvasLock(safe), async () => {
    const live = await loadLive(safe);
    if (!live) throw notFound();
    const result = applyOps(live.file.doc, ops, {
      history: live.history,
      assetExists: (asset) => {
        const file = assetPath(safe, asset);
        return !!file && fs.existsSync(file);
      },
    });
    if (!result.ok) throw new ClawdleError(result.status, result.code, result.error, result.index);
    const file: CanvasFile = { ...live.file, doc: result.doc, updatedAt: Date.now() };
    const text = JSON.stringify(file);
    if (Buffer.byteLength(text) > MAX_DOC_BYTES) {
      throw new ClawdleError(413, "canvas_too_large", "The canvas is full: remove something or start a new one.");
    }
    await writeAtomic(canvasPaths(safe)!.file, text);
    live.file = file;
    live.history = result.history;
    // Published inside the lock, so two calls' frames never interleave.
    const first = result.doc.rev - result.applied.length + 1;
    const undo = canUndo(result.history);
    const redo = canRedo(result.history);
    result.applied.forEach((op, i) => {
      publish(safe, { type: "op", rev: first + i, op, actor, clientId, canUndo: undo, canRedo: redo });
    });
    return { rev: result.doc.rev, applied: result.applied, view: viewOf(live) };
  });
}

/**
 * Makes the canvas current and records where it is being shown. Going into
 * present mode, and out of it to the window, leaves the canvas's file alone.
 */
export async function presentCanvas(id: string, surface: (typeof PRESENT_ASKS)[number]): Promise<Presented | null> {
  const safe = safeCanvasId(id);
  if (!safe) throw notFound();
  return withLock(ROOT_LOCK, () =>
    withLock(canvasLock(safe), async () => {
      const live = await loadLive(safe);
      if (!live) throw notFound();
      const st = state();
      if (surface === "present" || (surface === "window" && st.presenting.has(safe))) {
        if ((await readPointer()) !== safe) await writeAtomic(pointerFile(), JSON.stringify({ id: safe }));
        if (surface === "present") st.presenting.add(safe);
        else st.presenting.delete(safe);
        return live.file.presented;
      }
      const presented: Presented = { surface, ts: Date.now() };
      const file: CanvasFile = { ...live.file, presented };
      await writeAtomic(canvasPaths(safe)!.file, JSON.stringify(file));
      live.file = file;
      await writeAtomic(pointerFile(), JSON.stringify({ id: safe }));
      st.presenting.delete(safe);
      return presented;
    }),
  );
}

// ── assets ──────────────────────────────────────────────────────────────────

const MIME: Record<AssetExtension, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" };

/** PNG, JPEG or WebP by the bytes' own signature, never by what the caller says they are. */
export function sniffImage(bytes: Uint8Array): AssetExtension | null {
  const at = (i: number) => bytes[i];
  if (bytes.length >= 8 && [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => at(i) === b)) return "png";
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return "jpg";
  if (bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF"
    && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") return "webp";
  return null;
}

/** The picture's pixel size, when sharp can read it. */
export async function imageSize(bytes: Uint8Array): Promise<{ width: number; height: number } | null> {
  try {
    const { default: sharp } = await import("sharp");
    const meta = await sharp(bytes).metadata();
    return meta.width && meta.height ? { width: meta.width, height: meta.height } : null;
  } catch {
    return null;
  }
}

function referencedAssets(live: Live): Set<string> {
  const used = new Set<string>();
  for (const content of historyValues(live.history)) {
    for (const o of content.objects) if (o.type === "image") used.add(o.asset);
  }
  return used;
}

/**
 * Stores a picture for this canvas and answers its asset id (content
 * addressed: the same bytes twice are one file). Past the caps, assets no
 * object or undo step references — and older than ASSET_GRACE_MS — go first.
 */
export async function saveAsset(id: string, bytes: Uint8Array): Promise<{ asset: string; bytes: number; mime: string }> {
  const safe = safeCanvasId(id);
  if (!safe) throw notFound();
  if (bytes.length === 0) throw new ClawdleError(400, "empty", "The picture is empty.");
  if (bytes.length > MAX_ASSET_BYTES) throw new ClawdleError(413, "too_large", "The picture is too large for a canvas.");
  const ext = sniffImage(bytes);
  if (!ext) throw new ClawdleError(415, "unsupported_type", "A canvas takes PNG, JPEG or WebP pictures.");
  const asset = safeAssetId(`${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.${ext}`)!;
  return withLock(canvasLock(safe), async () => {
    const live = await loadLive(safe);
    if (!live) throw notFound();
    const dir = canvasPaths(safe)!.assets;
    const file = path.join(dir, asset);
    const now = new Date();
    if (fs.existsSync(file)) {
      // Fresh again: an add is about to reference it.
      await fsp.utimes(file, now, now).catch(() => {});
      return { asset, bytes: bytes.length, mime: MIME[ext] };
    }
    const fits = async () => {
      const names = (await fsp.readdir(dir).catch(() => [] as string[])).filter((n) => safeAssetId(n) === n);
      let total = 0;
      const stats: Array<{ name: string; size: number; mtimeMs: number }> = [];
      for (const name of names) {
        const st = await fsp.stat(path.join(dir, name)).catch(() => null);
        if (st) {
          total += st.size;
          stats.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
      return { ok: stats.length < MAX_ASSETS_PER_CANVAS && total + bytes.length <= MAX_ASSET_BYTES_PER_CANVAS, stats };
    };
    let room = await fits();
    if (!room.ok) {
      const used = referencedAssets(live);
      for (const s of room.stats) {
        const name = safeAssetId(s.name);
        if (name && !used.has(name) && now.getTime() - s.mtimeMs > ASSET_GRACE_MS) {
          await fsp.rm(path.join(dir, name), { force: true });
        }
      }
      room = await fits();
      if (!room.ok) throw new ClawdleError(413, "too_many_assets", "This canvas holds as many pictures as it can.");
    }
    await writeAtomic(file, bytes);
    return { asset, bytes: bytes.length, mime: MIME[ext] };
  });
}

/** An asset's bytes and type; null when this canvas has no such asset. */
export async function readAsset(id: string, asset: string): Promise<{ bytes: Buffer; mime: string } | null> {
  const file = assetPath(id, asset);
  const safe = safeAssetId(asset);
  if (!file || !safe) return null;
  try {
    const bytes = await fsp.readFile(file);
    return { bytes, mime: MIME[safe.slice(33) as AssetExtension] };
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}
