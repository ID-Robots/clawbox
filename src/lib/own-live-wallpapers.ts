import { randomBytes, randomInt } from "crypto";
import fsp from "fs/promises";
import path from "@/lib/runtime-path";
import { DATA_DIR, get, set } from "@/lib/config-store";
import { resolveFeatureEngine } from "@/lib/feature-engine";
import { MAX_OWN_LIVE_WALLPAPERS, type OwnLiveWallpaper } from "@/lib/live-wallpapers";
import { createClawboxAiFlashClient, createLocalFlashClient, FlashCallError } from "@/lib/prime-radiant/flash-client";
import { processStore } from "@/lib/process-store";
import { safeAppId } from "@/lib/webapp-icon";

/**
 * The live wallpapers the owner had made ("Make your own", TASK-4163). SERVER
 * ONLY.
 *
 * The box's AI writes the drawing: JavaScript for one canvas, from the owner's
 * description. It is asked the way Prime Radiant and the picture descriptions
 * ask it (feature-engine.ts): ClawBox AI on a box signed in to it, else the
 * box's own engine; the same on OpenClaw and on Hermes.
 *
 * A drawing is a DRAFT, in memory only, until the owner has seen it move and
 * pressed Use; then it is two files under data/live-wallpapers/, `<id>.json`
 * and its still picture `<id>.webp`. What it may do when it runs is
 * own-live-wallpaper-page.ts.
 */
const DIR = path.join(DATA_DIR, "live-wallpapers");

/** The longest drawing taken. The ones that ship with ClawBox are 4 to 7 KB. */
export const MAX_DRAWING_BYTES = 32 * 1024;
const MAX_ANSWER_TOKENS = 12_000;
/** A still picture as the preview sends it: 320 by 200, so far below this. */
const MAX_PICTURE_CHARS = 400_000;
const MAX_DRAFTS = 4;

interface Drawing { name: string; code: string; at: number }

const store = processStore("own-live-wallpapers", () => ({ drafts: new Map<string, Drawing>(), making: false, writing: Promise.resolve() as Promise<unknown> }));

/** Why there is no new wallpaper; the route answers it and the dialog says it in the owner's language. */
export type LiveWallpaperRefusal = "not_linked" | "local_only" | "allowance" | "busy" | "full" | "gone" | "stopped" | "failed";
export class LiveWallpaperError extends Error {
  constructor(readonly code: LiveWallpaperRefusal, message: string = code) {
    super(message);
  }
}

const fileOf = (id: unknown, ending: "json" | "webp"): string | null => {
  const safe = safeAppId(id);
  return safe && path.join(DIR, `${safe}.${ending}`);
};

async function readDrawing(id: unknown): Promise<Drawing | null> {
  const file = fileOf(id, "json");
  if (!file) return null;
  try {
    return JSON.parse(await fsp.readFile(file, "utf8")) as Drawing;
  } catch {
    return null;
  }
}

/** The kept ones, oldest first. */
export async function listOwnLiveWallpapers(): Promise<OwnLiveWallpaper[]> {
  const names = await fsp.readdir(DIR).catch((): string[] => []);
  const kept = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => {
    const id = name.slice(0, -".json".length);
    const drawing = await readDrawing(id);
    return drawing ? [{ id, name: drawing.name, at: drawing.at }] : [];
  }));
  return kept.flat().sort((a, b) => a.at - b.at).map(({ id, name }) => ({ id, name }));
}

/** The drawing of a kept one or of a draft. */
export async function ownDrawing(id: string): Promise<string | null> {
  return (store.drafts.get(id) ?? (await readDrawing(id)))?.code ?? null;
}

export async function ownPicture(id: string) {
  const file = fileOf(id, "webp");
  return file ? await fsp.readFile(file).catch(() => null) : null;
}

const RULES = `You write one calm, animated desktop wallpaper as plain JavaScript for a 2D canvas.
Answer with the JavaScript only: no explanation, no HTML, no Markdown.

Define "function draw(ctx, w, h, t)". It is called up to 30 times a second and paints one whole frame: first the background over the full w by h, then the rest. ctx is a CanvasRenderingContext2D, reset before every call. t is the time in seconds and only grows.
You may define "function setup(w, h)". It runs before the first frame and again when the size changes. Make your lists there, and paint what never moves onto layers: "new OffscreenCanvas(w, h)", drawn later with ctx.drawImage.

It has to be:
- Self-contained. It runs in a worker: no document, no window, no images, no fonts, no network, no input, no timers.
- Endless. Every position is a smooth function of t (Math.sin, or a wrap that happens outside the screen), so it never jumps. Lists never grow while it runs.
- Right at any size. Work out every position and size from w and h: a wide monitor or a tall phone.
- Calm. Slow movement, dark or muted colours, nothing flashing: white icon names stand on top and must stay readable.
- Free of text, letters, numbers and logos.
- Light. At most about 300 shapes a frame. No shadowBlur, no filter, no loop over pixels inside draw.
- Beautiful. Two or three layers of depth, soft gradients, a few fine details.
At most 120 lines.`;

/** The drawing in an answer, or null when there is none to use: empty, too long, or without a `draw`. */
export function drawingIn(answer: string): string | null {
  const code = (/```[a-z]*[ \t]*\r?\n([\s\S]*?)```/i.exec(answer)?.[1] ?? answer).replace(/^export\s+(?:default\s+)?/gm, "").trim();
  if (Buffer.byteLength(code) > MAX_DRAWING_BYTES) return null;
  return /\bfunction\s+draw\s*\(|\b(?:const|let|var)\s+draw\s*=/.test(code) ? code : null;
}

const REFUSALS: Partial<Record<FlashCallError["kind"], LiveWallpaperRefusal>> = {
  no_credential: "not_linked", auth: "not_linked", refused: "not_linked", no_engine: "local_only", allowance: "allowance", rate_limited: "busy", aborted: "stopped",
};

/** Has the box's AI write one, and answers its draft's id. Throws a {@link LiveWallpaperError}. */
export async function makeOwnLiveWallpaper(description: string, signal: AbortSignal): Promise<string> {
  // Before anything is spent.
  if ((await listOwnLiveWallpapers()).length >= MAX_OWN_LIVE_WALLPAPERS) throw new LiveWallpaperError("full");
  // One at a time. A cancelled one needs a moment to end, over a slow line more than that: wait for it a little.
  for (let i = 0; store.making && i < 20; i++) await new Promise((resolve) => setTimeout(resolve, 100));
  if (store.making) throw new LiveWallpaperError("busy");
  store.making = true;
  try {
    const engine = await resolveFeatureEngine();
    if (engine.kind === "none") throw new LiveWallpaperError(engine.reason === "cloud_ai_locked" ? "local_only" : "not_linked");
    const client = engine.kind === "local" ? createLocalFlashClient(engine.engine) : createClawboxAiFlashClient();
    const answer = await client.complete({
      system: RULES,
      // The same question gets the same answer: the number is what makes "Try again" another one.
      user: `The wallpaper: ${description}\nVariation ${randomInt(1, 1_000_000)}: let the number decide whatever the description leaves open.`,
      maxTokens: MAX_ANSWER_TOKENS,
      // With it, one drawing in two used up the whole answer thinking and came back empty.
      thinking: false,
      signal,
    });
    if (signal.aborted) throw new LiveWallpaperError("stopped");
    const code = answer.finishReason === "length" ? null : drawingIn(answer.text);
    if (!code) throw new LiveWallpaperError("failed", "the answer was no drawing");
    const id = `${Date.now().toString(36)}${randomBytes(4).toString("hex")}`;
    store.drafts.set(id, { name: description, code, at: Date.now() });
    for (const old of [...store.drafts.keys()].slice(0, -MAX_DRAFTS)) store.drafts.delete(old);
    return id;
  } catch (err) {
    if (err instanceof FlashCallError) throw new LiveWallpaperError(REFUSALS[err.kind] ?? "failed", err.message);
    throw err;
  } finally {
    store.making = false;
  }
}

/** Keeps a draft, with the still picture its preview drew. One at a time, so two cannot both take the last place. */
export function keepOwnLiveWallpaper(id: string, picture: unknown): Promise<void> {
  const work = async () => {
    const drawing = store.drafts.get(id);
    const [json, webp] = [fileOf(id, "json"), fileOf(id, "webp")];
    // Kept already, by a request whose answer was lost on the way: a second try is told the same.
    if (!drawing && (await readDrawing(id))) return;
    if (!drawing || !json || !webp) throw new LiveWallpaperError("gone");
    if ((await listOwnLiveWallpapers()).length >= MAX_OWN_LIVE_WALLPAPERS) throw new LiveWallpaperError("full");
    const data = typeof picture === "string" && picture.length <= MAX_PICTURE_CHARS ? /^data:image\/(?:webp|png);base64,([A-Za-z0-9+/=]+)$/.exec(picture)?.[1] : undefined;
    if (!data) throw new LiveWallpaperError("failed", "no still picture");
    const { default: sharp } = await import("sharp");
    // Decoded and drawn anew: what is kept is a picture whatever was sent.
    const still = await sharp(Buffer.from(data, "base64"), { limitInputPixels: 1_000_000 }).resize(320, 200, { fit: "cover" }).webp({ quality: 80 }).toBuffer();
    await fsp.mkdir(DIR, { recursive: true });
    await fsp.writeFile(webp, still);
    // The list reads this one, so it comes last and whole.
    const tmp = path.join(DIR, `${randomBytes(8).toString("hex")}.tmp`);
    try {
      await fsp.writeFile(tmp, JSON.stringify(drawing));
      await fsp.rename(tmp, json);
    } finally {
      await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    store.drafts.delete(id);
  };
  const done = store.writing.then(work, work);
  store.writing = done.catch(() => {});
  return done;
}

export async function removeOwnLiveWallpaper(id: string): Promise<void> {
  store.drafts.delete(id);
  // The page that asks may not know it is the one chosen (picked on another device).
  if ((await get("pref:wp_live")) === `own:${id}`) await set("pref:wp_live", "");
  for (const file of [fileOf(id, "json"), fileOf(id, "webp")]) if (file) await fsp.rm(file, { force: true });
}
