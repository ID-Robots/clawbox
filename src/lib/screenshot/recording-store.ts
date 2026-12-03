// The Recordings folder on disk (TASK-2995): open an upload, append its
// pieces in order, finalise it into a file that plays and seeks, list, serve
// and delete. Server-only.
//
// An upload lives in `<Files root>/Recordings/.uploads/<id>/` — the raw bytes
// as the browser's MediaRecorder made them (`raw.webm` / `raw.mp4`) and
// `upload.json` (the name it will get, the container, the audio, the next
// piece it expects, how many bytes it has). A dot folder, so the Files app
// does not list it and the app's own list never sees an unfinished part; on
// the same filesystem as the folder, so the finished file is moved in with a
// link, never copied.
//
// Finalising runs ffmpeg on the box (as stt-remux.ts does, output to a FILE,
// because the muxers seek back to write the index): the video is COPIED, never
// re-encoded. WebM gets its Duration and Cues; MP4 is rewritten with its index
// first (faststart) and its audio, which Chrome on Linux records as Opus, made
// AAC. No ffmpeg, or a remux that fails, keeps the raw recording under its own
// container's extension: it plays, though a player may not seek in it.
//
// Every path is built from an id or a name REBUILT from its alphabet
// (recording-files.ts) and checked again to sit directly in its folder.

import crypto from "crypto";
import fs from "fs";
import path from "@/lib/runtime-path";
import { failureDetail, runChild } from "@/lib/child-run";
import { DISK_FREE_RESERVE_BYTES } from "@/lib/disk-reserve";
import { filesBrowseRoot, isProtectedFilePath } from "@/lib/file-guard";
import { processStore } from "@/lib/process-store";
import { FFMPEG_BIN } from "@/lib/stt-remux";
import { uniqueScreenshotName } from "./files";
import type { RecordingAudio, RecordingContainer } from "./recording-codec";
import {
  MAX_RECENT_RECORDINGS,
  MAX_RECORDING_BYTES,
  MAX_RECORDING_MS,
  MAX_STEM_CHARS,
  RECORDINGS_DIR,
  recordingContainerOf,
  recordingFileName,
  recordingRemuxTimeoutMs,
  safeRecordingName,
  safeUploadId,
  sniffRecordingContainer,
} from "./recording-files";

export interface RecordingEntry {
  name: string;
  size: number;
  /** Milliseconds since the epoch. */
  modified: number;
}

export interface FinishedRecording extends RecordingEntry {
  /** False when the raw recording was kept: no ffmpeg, or the remux failed. */
  finalized: boolean;
  /** The bytes of the recording the box took, for the browser to weigh against what it recorded. */
  received: number;
}

export type RecordingRefusal =
  | "invalid_upload"
  | "unknown_upload"
  | "invalid_body"
  | "invalid_name"
  | "out_of_sequence"
  | "empty"
  | "not_a_recording"
  | "too_large"
  | "too_long"
  | "disk_full"
  | "unsafe_folder"
  | "not_found";

export class RecordingError extends Error {
  constructor(
    public readonly code: RecordingRefusal,
    message: string,
    public readonly status: number,
    public readonly extra: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "RecordingError";
  }
}

const UPLOADS_SUBDIR = ".uploads";
const META_FILE = "upload.json";
/** Free space (beyond the reserve) a recording needs before it may start at all. */
export const MIN_START_FREE_BYTES = 256 * 1024 * 1024;
/** How far past MAX_RECORDING_MS a piece is still taken: the recorder's own stop and its last upload. */
const LENGTH_GRACE_MS = 2 * 60 * 1000;
/** An upload nothing has touched for this long has lost its page: it is finalised with what it has. */
export const ABANDONED_AFTER_MS = 2 * 60 * 1000;

/** What one upload is: kept in `upload.json`. */
interface UploadMeta {
  name: string;
  container: RecordingContainer;
  audio: RecordingAudio;
  /** Wall-clock start, for an upload this process did not see begin. */
  startedAt: number;
  nextSeq: number;
  bytes: number;
  lastPieceBytes: number;
}

/**
 * Per PROCESS (process-store.ts: the upload, finish and list routes may be
 * separate copies of this module): one queue per upload so its pieces and its
 * finish never interleave, and when each upload began and was last touched on
 * the monotonic clock (the box has no RTC; its wall clock jumps at NTP sync).
 */
const state = processStore("screen-recordings", () => ({
  chains: new Map<string, Promise<void>>(),
  started: new Map<string, number>(),
  touched: new Map<string, number>(),
  sweeping: null as Promise<void> | null,
}));

function monotonic(): number {
  return performance.now();
}

export function recordingsDir(): string {
  return path.join(path.resolve(filesBrowseRoot()), RECORDINGS_DIR);
}

function uploadsDir(dir: string): string {
  return path.join(dir, UPLOADS_SUBDIR);
}

/** A real directory exactly where it says it is: not a link, nor under one that moved it. */
function folderIsSafe(dir: string): boolean {
  try {
    const stat = fs.lstatSync(/* turbopackIgnore: true */ dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    const realParent = fs.realpathSync(/* turbopackIgnore: true */ path.dirname(dir));
    return fs.realpathSync(/* turbopackIgnore: true */ dir) === path.join(realParent, path.basename(dir));
  } catch {
    return false;
  }
}

function ensureFolder(dir: string, mode: number): void {
  if (!fs.existsSync(/* turbopackIgnore: true */ dir)) {
    try {
      fs.mkdirSync(/* turbopackIgnore: true */ dir, { recursive: true, mode });
    } catch {
      throw new RecordingError("unsafe_folder", "The Recordings folder could not be created.", 500);
    }
  }
  if (isProtectedFilePath(dir) || !folderIsSafe(dir)) {
    throw new RecordingError("unsafe_folder", "The Recordings folder is not a regular folder.", 409);
  }
}

/** The absolute path of recording `name` directly in the folder, or null. */
export function resolveRecordingPath(name: unknown, dir = recordingsDir()): string | null {
  const safe = safeRecordingName(name);
  if (!safe) return null;
  const base = path.resolve(dir);
  const resolved = path.join(base, safe);
  if (path.dirname(resolved) !== base || path.basename(resolved) !== safe) return null;
  if (isProtectedFilePath(resolved)) return null;
  return resolved;
}

function uploadDir(dir: string, id: string): string {
  return path.join(uploadsDir(dir), id);
}

function rawPath(dir: string, id: string, container: RecordingContainer): string {
  return path.join(uploadDir(dir, id), `raw.${container}`);
}

/** Free bytes beyond the reserve on the filesystem holding `dir`; Infinity when it will not say. */
function spareBytes(dir: string): number {
  try {
    const stat = fs.statfsSync(/* turbopackIgnore: true */ dir);
    return stat.bavail * stat.bsize - DISK_FREE_RESERVE_BYTES;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

const AUDIO: ReadonlySet<string> = new Set<RecordingAudio>(["opus", "aac", "none"]);

function readMeta(dir: string, id: string): UploadMeta | null {
  try {
    const raw = JSON.parse(fs.readFileSync(/* turbopackIgnore: true */ path.join(uploadDir(dir, id), META_FILE), "utf8")) as Record<string, unknown>;
    const name = safeRecordingName(raw.name);
    const container = name ? recordingContainerOf(name) : null;
    const audio = typeof raw.audio === "string" && AUDIO.has(raw.audio) ? (raw.audio as RecordingAudio) : null;
    const numbers = [raw.startedAt, raw.nextSeq, raw.bytes, raw.lastPieceBytes];
    if (!name || !container || container !== raw.container || !audio) return null;
    if (!numbers.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)) return null;
    return {
      name,
      container,
      audio,
      startedAt: raw.startedAt as number,
      nextSeq: raw.nextSeq as number,
      bytes: raw.bytes as number,
      lastPieceBytes: raw.lastPieceBytes as number,
    };
  } catch {
    return null;
  }
}

function writeMeta(dir: string, id: string, meta: UploadMeta): void {
  const target = path.join(uploadDir(dir, id), META_FILE);
  const temp = `${target}.tmp`;
  fs.writeFileSync(/* turbopackIgnore: true */ temp, JSON.stringify(meta), { mode: 0o600 });
  fs.renameSync(/* turbopackIgnore: true */ temp, target);
}

/** Runs `work` after everything already queued for this upload: one piece, or the finish, at a time. */
function serially<T>(id: string, work: () => Promise<T> | T): Promise<T> {
  const previous = state.chains.get(id) ?? Promise.resolve();
  const run = previous.then(() => work());
  const tail = run.then(
    () => {},
    () => {},
  );
  state.chains.set(id, tail);
  void tail.then(() => {
    if (state.chains.get(id) === tail) state.chains.delete(id);
  });
  return run;
}

function forget(id: string): void {
  state.started.delete(id);
  state.touched.delete(id);
}

function touch(id: string): void {
  state.touched.set(id, monotonic());
}

export interface BeganRecording {
  id: string;
  name: string;
}

/**
 * Opens an upload for a recording about to start. `name` is the browser's
 * proposal, rebuilt and given the container's extension (or replaced by one
 * made here); the file only gets it — or a numbered sibling — once finished.
 */
export function beginRecording(
  request: { name?: unknown; container: unknown; audio: unknown },
  dir = recordingsDir(),
): BeganRecording {
  const container = request.container === "webm" || request.container === "mp4" ? request.container : null;
  const audio = typeof request.audio === "string" && AUDIO.has(request.audio) ? (request.audio as RecordingAudio) : null;
  if (!container || !audio) throw new RecordingError("invalid_body", "Say which container and audio the recording uses.", 400);
  if (container === "webm" && audio === "aac") throw new RecordingError("invalid_body", "WebM carries no AAC audio.", 400);

  const proposed = safeRecordingName(request.name);
  const stem = proposed ? proposed.slice(0, proposed.lastIndexOf(".")) : null;
  const name = stem ? `${stem}.${container}` : recordingFileName(new Date(), container);

  ensureFolder(dir, 0o755);
  const uploads = uploadsDir(dir);
  ensureFolder(uploads, 0o700);
  if (spareBytes(uploads) < MIN_START_FREE_BYTES) {
    throw new RecordingError("disk_full", "There is not enough free disk space on the ClawBox to record.", 507);
  }

  const id = crypto.randomBytes(16).toString("hex");
  fs.mkdirSync(/* turbopackIgnore: true */ uploadDir(dir, id), { mode: 0o700 });
  fs.writeFileSync(/* turbopackIgnore: true */ rawPath(dir, id, container), new Uint8Array(0), { flag: "wx", mode: 0o600 });
  writeMeta(dir, id, { name, container, audio, startedAt: Date.now(), nextSeq: 0, bytes: 0, lastPieceBytes: 0 });
  state.started.set(id, monotonic());
  touch(id);
  return { id, name };
}

function knownUpload(rawId: unknown, dir: string): { id: string; meta: UploadMeta } {
  const id = safeUploadId(rawId);
  if (!id) throw new RecordingError("invalid_upload", "That is not a recording upload.", 400);
  const meta = folderIsSafe(uploadsDir(dir)) ? readMeta(dir, id) : null;
  if (!meta) throw new RecordingError("unknown_upload", "That recording upload does not exist (any more).", 404);
  return { id, meta };
}

/** How long a recording has been under way, on the monotonic clock where this process saw it begin. */
function elapsedMs(id: string, meta: UploadMeta): number {
  const started = state.started.get(id);
  return started !== undefined ? monotonic() - started : Date.now() - meta.startedAt;
}

/**
 * Appends piece `seq` (the browser counts from 0) to an upload. Pieces arrive
 * in order: the expected one is appended, a repeat of the last one (a retry
 * whose answer was lost) is answered again without being appended twice, and
 * anything else is refused with the number expected. The first piece must BE
 * the container the upload was opened for.
 */
export function appendRecordingPiece(
  rawId: unknown,
  rawSeq: unknown,
  bytes: Uint8Array,
  dir = recordingsDir(),
): Promise<{ bytes: number; duplicate: boolean }> {
  const id = safeUploadId(rawId);
  if (!id) return Promise.reject(new RecordingError("invalid_upload", "That is not a recording upload.", 400));
  return serially(id, () => {
    const { meta } = knownUpload(id, dir);
    // Only an upload that exists is remembered: an id nobody opened leaves nothing behind.
    touch(id);
    const seq = typeof rawSeq === "number" ? rawSeq : Number.parseInt(String(rawSeq ?? ""), 10);
    if (!Number.isSafeInteger(seq) || seq < 0) {
      throw new RecordingError("out_of_sequence", "The piece has no valid number.", 400, { expected: meta.nextSeq });
    }
    if (seq === meta.nextSeq - 1 && bytes.byteLength === meta.lastPieceBytes) {
      return { bytes: meta.bytes, duplicate: true };
    }
    if (seq !== meta.nextSeq) {
      throw new RecordingError("out_of_sequence", "The pieces of the recording arrived out of order.", 409, { expected: meta.nextSeq });
    }
    if (bytes.byteLength === 0) throw new RecordingError("empty", "The piece is empty.", 400);
    if (seq === 0 && sniffRecordingContainer(bytes) !== meta.container) {
      throw new RecordingError("not_a_recording", `That is not the ${meta.container === "mp4" ? "MP4" : "WebM"} recording it was announced as.`, 415);
    }
    if (meta.bytes + bytes.byteLength > MAX_RECORDING_BYTES) {
      throw new RecordingError("too_large", "The recording has reached its size limit.", 413);
    }
    if (elapsedMs(id, meta) > MAX_RECORDING_MS + LENGTH_GRACE_MS) {
      throw new RecordingError("too_long", "The recording has reached its length limit.", 413);
    }
    // Room for this piece AND for a copy of everything so far, which is what
    // finalising writes: a recording stopped by a full disk can still finish.
    if (spareBytes(uploadDir(dir, id)) < bytes.byteLength + (meta.bytes + bytes.byteLength)) {
      throw new RecordingError("disk_full", "The ClawBox is running out of disk space.", 507);
    }
    const fd = fs.openSync(
      /* turbopackIgnore: true */ rawPath(dir, id, meta.container),
      fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW,
    );
    const next: UploadMeta = { ...meta, nextSeq: meta.nextSeq + 1, bytes: meta.bytes + bytes.byteLength, lastPieceBytes: bytes.byteLength };
    try {
      // Bytes past what upload.json records as taken — a process stopped
      // between the write and the metadata, or a cut below that failed — are
      // cut before anything is appended; a file that cannot be cut takes nothing.
      if (fs.fstatSync(fd).size > meta.bytes) fs.ftruncateSync(fd, meta.bytes);
      try {
        let offset = 0;
        while (offset < bytes.byteLength) offset += fs.writeSync(fd, bytes, offset, bytes.byteLength - offset);
        writeMeta(dir, id, next);
      } catch (err) {
        // A piece not recorded as taken leaves nothing in the file: its retry
        // is appended again, and must not land after a copy or a part of itself.
        try {
          fs.ftruncateSync(fd, meta.bytes);
        } catch {
          /* the write's own error is the one to report */
        }
        throw err;
      }
    } finally {
      fs.closeSync(fd);
    }
    touch(id);
    return { bytes: next.bytes, duplicate: false };
  });
}

function ffmpegArgs(input: string, output: string, meta: UploadMeta): string[] {
  const streams = ["-map", "0:v:0", "-map", "0:a:0?"];
  const codecs =
    meta.container === "webm"
      ? ["-c", "copy", "-f", "webm"]
      : [
          "-c:v", "copy",
          // AAC is what every MP4 player takes; Chrome on Linux records Opus.
          ...(meta.audio === "opus" ? ["-c:a", "aac", "-b:a", "128k"] : ["-c:a", "copy"]),
          "-movflags", "+faststart",
          "-f", "mp4",
        ];
  return ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", input, ...streams, ...codecs, output];
}

/** The remuxed file, or null when there is no ffmpeg, no room for it, or it failed. */
async function remux(dir: string, id: string, meta: UploadMeta): Promise<string | null> {
  const input = rawPath(dir, id, meta.container);
  const output = path.join(uploadDir(dir, id), `final.${meta.container}`);
  if (spareBytes(uploadDir(dir, id)) < meta.bytes) {
    console.warn("[recordings] no room to finalise; keeping the raw recording");
    return null;
  }
  const result = await runChild(FFMPEG_BIN, ffmpegArgs(input, output, meta), {
    timeoutMs: recordingRemuxTimeoutMs(meta.bytes),
    env: { PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" },
    notStarted: "ffmpeg could not be started",
  });
  let size = 0;
  try {
    size = fs.statSync(/* turbopackIgnore: true */ output).size;
  } catch {
    size = 0;
  }
  if (result.code === 0 && size > 0) return output;
  console.warn("[recordings] remux failed; keeping the raw recording:", failureDetail(result, "ffmpeg"));
  fs.rmSync(/* turbopackIgnore: true */ output, { force: true });
  return null;
}

/**
 * `name` while it is free, else its first free numbered sibling — the stem cut
 * where it must be, so that the number still fits the length every recording's
 * name is held to (`safeRecordingName`).
 */
function freeName(name: string, taken: string[]): string {
  if (uniqueScreenshotName(name, taken) === name) return name;
  const dot = name.lastIndexOf(".");
  // Room for "-9999", the highest number uniqueScreenshotName counts to.
  const shortened = `${name.slice(0, Math.min(dot, MAX_STEM_CHARS - 5))}${name.slice(dot)}`;
  const numbered = uniqueScreenshotName(shortened, [...taken, shortened]);
  if (numbered.lastIndexOf(".") <= MAX_STEM_CHARS) return numbered;
  // Every number was taken and it fell back to a "-<milliseconds>" suffix: cut for that.
  const shorter = `${name.slice(0, Math.min(dot, MAX_STEM_CHARS - 1 - String(Date.now()).length))}${name.slice(dot)}`;
  return uniqueScreenshotName(shorter, [...taken, shorter]);
}

/** Moves `source` into the folder as `name` or its first free numbered sibling; never over a file. */
function placeInFolder(source: string, name: string, dir: string): RecordingEntry {
  let taken: string[] = [];
  try {
    taken = fs.readdirSync(/* turbopackIgnore: true */ dir);
  } catch {
    /* an unreadable folder fails at the link below, with the real error */
  }
  let finalName = freeName(name, taken);
  for (let attempt = 0; attempt < 5; attempt++) {
    const target = resolveRecordingPath(finalName, dir);
    if (!target) throw new RecordingError("invalid_name", "That is not a valid recording name.", 400);
    try {
      try {
        // A link is a move that fails rather than replaces: the folder's files are never overwritten.
        fs.linkSync(/* turbopackIgnore: true */ source, target);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === "EEXIST") throw err;
        fs.copyFileSync(/* turbopackIgnore: true */ source, target, fs.constants.COPYFILE_EXCL);
      }
      fs.rmSync(/* turbopackIgnore: true */ source, { force: true });
      fs.chmodSync(/* turbopackIgnore: true */ target, 0o644);
      const stat = fs.statSync(/* turbopackIgnore: true */ target);
      return { name: finalName, size: stat.size, modified: Math.round(stat.mtimeMs) };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      taken.push(finalName);
      finalName = freeName(name, taken);
    }
  }
  throw new RecordingError("invalid_name", "A free name for the recording could not be found.", 409);
}

/**
 * Ends an upload: an empty one is removed, anything else finalised into the
 * folder. Also what an abandoned upload gets (sweepAbandonedRecordings), and
 * safe to ask twice — the second ask finds no upload.
 */
export function finishRecording(rawId: unknown, dir = recordingsDir()): Promise<FinishedRecording | { empty: true }> {
  const id = safeUploadId(rawId);
  if (!id) return Promise.reject(new RecordingError("invalid_upload", "That is not a recording upload.", 400));
  return serially(id, async () => {
    const { meta } = knownUpload(id, dir);
    const done = () => {
      fs.rmSync(/* turbopackIgnore: true */ uploadDir(dir, id), { recursive: true, force: true });
      forget(id);
    };
    if (meta.bytes === 0) {
      done();
      return { empty: true as const };
    }
    // Bytes past what upload.json records as taken (see appendRecordingPiece)
    // were never confirmed, and may be a torn piece: not the recording's.
    const fd = fs.openSync(/* turbopackIgnore: true */ rawPath(dir, id, meta.container), fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      if (fs.fstatSync(fd).size > meta.bytes) fs.ftruncateSync(fd, meta.bytes);
    } finally {
      fs.closeSync(fd);
    }
    // A failure from here on leaves the upload where it is, for a later sweep:
    // the recording is never thrown away because its folder could not take it.
    ensureFolder(dir, 0o755);
    const remuxed = await remux(dir, id, meta);
    const entry = placeInFolder(remuxed ?? rawPath(dir, id, meta.container), meta.name, dir);
    done();
    return { ...entry, finalized: remuxed !== null, received: meta.bytes };
  });
}

/**
 * Finalises every upload nobody has touched for ABANDONED_AFTER_MS — the page
 * that recorded it went away without a finish reaching the box — so what was
 * recorded is kept. One that cannot be read at all is removed.
 */
export async function sweepAbandonedRecordings(dir = recordingsDir()): Promise<void> {
  const uploads = uploadsDir(dir);
  if (!folderIsSafe(uploads)) return;
  for (const dirent of fs.readdirSync(/* turbopackIgnore: true */ uploads, { withFileTypes: true })) {
    const id = safeUploadId(dirent.name);
    if (!id || id !== dirent.name || !dirent.isDirectory() || state.chains.has(id)) continue;
    // Timed on the monotonic clock where this process saw the upload; one it
    // did not (the server restarted) by when its record was last written.
    let idle = 0;
    const touched = state.touched.get(id);
    if (touched !== undefined) {
      idle = monotonic() - touched;
    } else {
      for (const file of [path.join(uploadDir(dir, id), META_FILE), uploadDir(dir, id)]) {
        try {
          idle = Date.now() - fs.statSync(/* turbopackIgnore: true */ file).mtimeMs;
          break;
        } catch {
          /* no upload.json: judged by the folder */
        }
      }
    }
    if (idle < ABANDONED_AFTER_MS) continue;
    if (!readMeta(dir, id)) {
      fs.rmSync(/* turbopackIgnore: true */ uploadDir(dir, id), { recursive: true, force: true });
      forget(id);
      continue;
    }
    try {
      await finishRecording(id, dir);
    } catch (err) {
      console.warn("[recordings] could not finalise an abandoned recording:", err instanceof Error ? err.message : err);
    }
  }
}

/** Starts a sweep unless one is running; never waited on, never throws. */
export function sweepAbandonedRecordingsSoon(dir = recordingsDir()): void {
  if (state.sweeping) return;
  state.sweeping = sweepAbandonedRecordings(dir)
    .catch((err) => console.warn("[recordings] sweep failed:", err instanceof Error ? err.message : err))
    .finally(() => {
      state.sweeping = null;
    });
}

/** The newest recordings first. Unfinished uploads are never among them. */
export function listRecordings(limit = MAX_RECENT_RECORDINGS, dir = recordingsDir()): RecordingEntry[] {
  if (!fs.existsSync(/* turbopackIgnore: true */ dir) || !folderIsSafe(dir)) return [];
  const entries: RecordingEntry[] = [];
  for (const dirent of fs.readdirSync(/* turbopackIgnore: true */ dir, { withFileTypes: true })) {
    if (!dirent.isFile() || safeRecordingName(dirent.name) !== dirent.name) continue;
    try {
      const stat = fs.statSync(/* turbopackIgnore: true */ path.join(dir, dirent.name));
      entries.push({ name: dirent.name, size: stat.size, modified: Math.round(stat.mtimeMs) });
    } catch {
      // Removed between the listing and the stat.
    }
  }
  entries.sort((a, b) => b.modified - a.modified || a.name.localeCompare(b.name));
  return entries.slice(0, Math.max(0, limit));
}

/** A finished recording to serve: its path, size and container. */
export function openRecording(name: unknown, dir = recordingsDir()): { path: string; name: string; size: number; modified: number; container: RecordingContainer } {
  const target = resolveRecordingPath(name, dir);
  const container = target ? recordingContainerOf(target) : null;
  if (!target || !container) throw new RecordingError("invalid_name", "That is not a valid recording name.", 400);
  if (!folderIsSafe(dir)) throw new RecordingError("not_found", "That recording does not exist.", 404);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(/* turbopackIgnore: true */ target);
  } catch {
    throw new RecordingError("not_found", "That recording does not exist.", 404);
  }
  if (!stat.isFile()) throw new RecordingError("not_found", "That recording does not exist.", 404);
  return { path: target, name: path.basename(target), size: stat.size, modified: Math.round(stat.mtimeMs), container };
}

export function deleteRecording(name: unknown, dir = recordingsDir()): void {
  const { path: target } = openRecording(name, dir);
  fs.unlinkSync(/* turbopackIgnore: true */ target);
}
