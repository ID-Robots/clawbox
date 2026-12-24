"use client";

import { recordingFileName, safeRecordingName } from "@/lib/screenshot/recording-files";
import { isValidScreenshotName, screenshotFileName } from "@/lib/screenshot/files";
import { json, wait, type AppAsk, type AppBox } from "./app-boxes";

/**
 * The pretend box's pictures and videos of the desktop: two folders of the same
 * tree Files shows, so what is taken here is there too. The pictures are drawn
 * and the video is made in the page; nothing is asked of a server.
 */
interface Held { name: string; type: "file" | "directory"; size: number | null; modified: string }
type Tree = Record<string, Held[]>;

const API = "/setup-api/screenshots";
/** What an address of the box shows here: the browser asks for pictures and videos itself, past `fetch`. */
const held = new Map<string, string>();
const at = (folder: string, name: string) => `${folder}/${name}`;

function desktop(turn: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = 1280; canvas.height = 720;
  const c = canvas.getContext("2d");
  if (!c) return "data:,";
  const box = (x: number, y: number, w: number, h: number, colour: string, r = 0) => { c.fillStyle = colour; c.beginPath(); c.roundRect(x, y, w, h, r); c.fill(); };
  const ground = c.createLinearGradient(0, 0, 1280, 720);
  ground.addColorStop(0, ["#1b2f6b", "#14424a", "#4a2348", "#263a24"][turn % 4]); ground.addColorStop(1, ["#0a1030", "#071c22", "#1c0d24", "#0e170d"][turn % 4]);
  c.fillStyle = ground; c.fillRect(0, 0, 1280, 720);
  for (let i = 0; i < 6; i++) box(36, 36 + i * 92, 54, 54, ["#f2660f", "#3f68f0", "#14a86d", "#b8863b", "#a13d8f", "#3a93b8"][(i + turn) % 6], 14);
  const window = (x: number, y: number, w: number, h: number, light: boolean) => {
    box(x, y, w, h, light ? "#f6f8ff" : "#111a3c", 16); box(x, y, w, 40, light ? "#e2e8fb" : "#1b2856", 16); box(x + 18, y + 14, 130, 12, light ? "#55648f" : "#c3cff3", 6);
    for (let i = 0; i < Math.floor((h - 80) / 30); i++) box(x + 26, y + 66 + i * 30, (w - 52) * (0.45 + ((i * 7 + turn * 3) % 5) / 10), 12, light ? "#cdd6f0" : "#2b3b77", 6);
  };
  window(150 + turn * 30, 70, 620, 420, turn % 2 === 1);
  window(640 - turn * 20, 210, 560, 390, turn % 2 === 0);
  box(400, 650, 480, 52, "rgba(20, 28, 64, 0.9)", 18);
  for (let i = 0; i < 8; i++) box(420 + i * 56, 660, 32, 32, ["#f2660f", "#3f68f0", "#14a86d", "#ffc75c"][i % 4], 9);
  return canvas.toDataURL("image/png");
}

/** Three seconds of a window that moves, made the first time a video is wanted. */
let clip: Promise<string> | null = null;
function moving(): Promise<string> {
  return (clip ??= new Promise((done) => {
    if (typeof MediaRecorder === "undefined") return done("data:,");
    const canvas = document.createElement("canvas");
    canvas.width = 960; canvas.height = 540;
    const c = canvas.getContext("2d")!;
    const parts: Blob[] = [];
    const recorder = new MediaRecorder(canvas.captureStream(24), { mimeType: "video/webm" });
    const began = performance.now();
    const draw = () => {
      const time = (performance.now() - began) / 1000;
      c.fillStyle = "#101b45"; c.fillRect(0, 0, 960, 540);
      c.fillStyle = "#f6f8ff"; c.beginPath(); c.roundRect(120 + time * 130, 90 + Math.sin(time * 2) * 26, 420, 280, 16); c.fill();
      c.fillStyle = "#3f68f0"; c.fillRect(150 + time * 130, 140 + Math.sin(time * 2) * 26, 120 + time * 70, 14);
      c.fillStyle = "#f2660f"; c.beginPath(); c.arc(860 - time * 90, 440, 26, 0, 7); c.fill();
    };
    const beat = setInterval(draw, 40);
    draw();
    recorder.ondataavailable = (event) => { if (event.data.size) parts.push(event.data); };
    recorder.onstop = () => { clearInterval(beat); done(URL.createObjectURL(new Blob(parts, { type: "video/webm" }))); };
    recorder.start();
    setTimeout(() => recorder.stop(), 3000);
  }));
}

/** Four soft notes, for a sound opened in Files. */
let tune: string | null = null;
function sound(): string {
  if (tune) return tune;
  const rate = 16_000, count = rate * 4, view = new DataView(new ArrayBuffer(44 + count * 2));
  const say = (offset: number, text: string) => [...text].forEach((ch, i) => view.setUint8(offset + i, ch.charCodeAt(0)));
  say(0, "RIFF"); view.setUint32(4, 36 + count * 2, true); say(8, "WAVEfmt "); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); say(36, "data"); view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i++) {
    const note = i / rate, tone = [262, 330, 392, 523][Math.floor(note)];
    view.setInt16(44 + i * 2, Math.sin(2 * Math.PI * tone * note) * 5000 * Math.exp(-2.2 * (note % 1)), true);
  }
  return (tune = URL.createObjectURL(new Blob([view], { type: "audio/wav" })));
}

/** What a picture's, a video's or a sound's address shows in the demo; undefined for one that is not the box's. */
export function heldAddress(value: string): string | Promise<string> | undefined {
  if (!value.startsWith("/setup-api/")) return undefined;
  const url = new URL(value, location.origin);
  const path = decodeURIComponent(url.pathname).replace("/setup-api/files/", "");
  const known = held.get(url.pathname === `${API}/recordings/file` ? at("Recordings", url.searchParams.get("name") ?? "") : path);
  if (known) return known;
  if (url.pathname === `${API}/recordings/file` || /\.(mp4|webm|mov|mkv)$/i.test(path)) return moving();
  return /\.(mp3|wav|flac|ogg|m4a)$/i.test(path) ? sound() : undefined;
}
/** The same for `fetch`. */
export async function heldFile(path: string): Promise<Blob | null> {
  const address = held.get(path);
  return address ? (await fetch(address)).blob() : null;
}

export function screenshotAnswers(files: Tree, { state, person }: AppAsk): AppBox {
  const list = (folder: string, mayBe: (name: string) => boolean) => (files[folder] ?? []).filter((e) => e.type === "file" && mayBe(e.name)).map((e) => ({ name: e.name, size: e.size ?? 0, modified: Date.parse(e.modified) })).sort((a, b) => b.modified - a.modified);
  const keep = (folder: string, name: string, blob: Blob) => {
    held.set(at(folder, name), URL.createObjectURL(blob));
    if (!files[folder]) { files[folder] = []; files[""] = [...files[""], { name: folder, type: "directory", size: null, modified: new Date().toISOString() }]; }
    files[folder] = [...files[folder].filter((e) => e.name !== name), { name, type: "file", size: blob.size, modified: new Date().toISOString() }];
  };
  if (state !== "new" && files[""].some((e) => e.name === "Screenshots")) {
    const moments = [0.4, 26, 29, 75].map((hours) => new Date(Date.now() - hours * 3_600_000));
    files.Screenshots = moments.map((when, i) => {
      const name = screenshotFileName(when, i === 2 ? "jpg" : "png");
      const picture = desktop(i);
      held.set(at("Screenshots", name), picture);
      return { name, type: "file", size: Math.round(picture.length * 0.75), modified: when.toISOString() };
    });
    files.Recordings = [3.2, 50].map((hours, i) => ({ name: recordingFileName(new Date(Date.now() - hours * 3_600_000), "webm"), type: "file" as const, size: [18, 6][i] * 1024 ** 2, modified: new Date(Date.now() - hours * 3_600_000).toISOString() }));
  }
  const uploads = new Map<string, { name: string; type: string; pieces: Blob[] }>();

  return async ({ method, url, body, raw }) => {
    const { pathname, searchParams: ask } = url;
    if (pathname !== API && !pathname.startsWith(`${API}/`)) return null;
    if (person === "member" || person === "staff") return json({ error: "Only the owner can do this.", code: "owner_only" }, 403);
    if (pathname === `${API}/frame`) return json({ available: false }, 503);
    await wait(method === "GET" ? 200 : 380);
    const videos = pathname.startsWith(`${API}/recordings`);
    const folder = videos ? "Recordings" : "Screenshots";
    const name = ask.get("name") ?? "";
    if (method === "GET") {
      if (state === "trouble") return json({ error: "The folder could not be listed.", code: "read_failed" }, 500);
      return json({ dir: folder, files: videos ? list(folder, (one) => safeRecordingName(one) === one) : list(folder, isValidScreenshotName) });
    }
    if (method === "DELETE") {
      files[folder] = (files[folder] ?? []).filter((e) => e.name !== name);
      return json({ ok: true });
    }
    if (state === "trouble" || (videos && state === "attention")) return json({ error: "There is not enough free disk space.", code: "disk_full" }, 507);
    if (!videos) {
      if (!(raw instanceof Blob)) return json({ error: "No picture.", code: "invalid_body" }, 400);
      keep(folder, name, raw);
      return json({ ok: true, name, path: at(folder, name), size: raw.size });
    }
    const id = ask.get("id") ?? "";
    const upload = uploads.get(id);
    if (pathname === `${API}/recordings`) {
      const next = (uploads.size + 1).toString(16).padStart(32, "0");
      uploads.set(next, { name: String(body.name), type: `video/${body.container}`, pieces: [] });
      return json({ ok: true, id: next, name: body.name });
    }
    if (!upload) return json({ error: "No such upload.", code: "not_found" }, 404);
    if (pathname.endsWith("/upload")) {
      if (raw instanceof Blob) upload.pieces.push(raw); else if (raw instanceof ArrayBuffer) upload.pieces.push(new Blob([raw]));
      return json({ ok: true, seq: Number(ask.get("seq")), received: upload.pieces.reduce((sum, piece) => sum + piece.size, 0) });
    }
    uploads.delete(id);
    if (upload.pieces.length === 0) return json({ ok: true, empty: true });
    await wait(700);
    const film = new Blob(upload.pieces, { type: upload.type });
    keep(folder, upload.name, film);
    return json({ ok: true, name: upload.name, size: film.size, finalized: true, received: film.size, path: at(folder, upload.name) });
  };
}
