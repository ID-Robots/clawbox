// Names, limits and small rules for saved screen recordings (TASK-2995). Pure
// and dependency-free: the browser uses it to name and pace an upload, the
// routes to decide what to trust. Where a file lands on disk is
// recording-store.ts's business.

import type { RecordingContainer } from "./recording-codec";

/** The folder under the Files app's root that recordings are saved into. */
export const RECORDINGS_DIR = "Recordings";

/**
 * The largest piece of a recording one upload request may carry. Under the
 * 10 MiB at which Next keeps only the first part of a proxied body WITHOUT
 * failing the request (see MAX_SCREENSHOT_BYTES): the browser cuts what the
 * recorder hands it into pieces of at most this, and the route refuses a piece
 * that did not arrive whole.
 */
export const MAX_RECORDING_PIECE_BYTES = 8 * 1024 * 1024;

/** How often the recorder hands over what it has recorded, i.e. one upload every this many ms. */
export const RECORDING_TIMESLICE_MS = 3_000;

/** The longest recording: the recorder stops itself here, the box refuses pieces well past it. */
export const MAX_RECORDING_MS = 60 * 60 * 1000;

/** The largest recording: the recorder stops itself short of it, the box refuses a piece past it. */
export const MAX_RECORDING_BYTES = 4 * 1024 * 1024 * 1024;

/**
 * Where the recorder stops for size: far enough under MAX_RECORDING_BYTES that
 * what it still hands over after the stop (one timeslice) always fits.
 */
export const RECORDING_SIZE_STOP_BYTES = MAX_RECORDING_BYTES - 8 * MAX_RECORDING_PIECE_BYTES;

/** How many of the newest recordings the app lists. */
export const MAX_RECENT_RECORDINGS = 30;

const REMUX_BASE_MS = 60_000;
/** A copy remux reads and writes the file once; budget it at a slow 10 MB/s on top of the base. */
const REMUX_BYTES_PER_MS = 10_000;
const REMUX_MAX_MS = 20 * 60 * 1000;

/**
 * How long the box lets ffmpeg finalise a recording of `bytes`: past it the raw
 * file is kept. The browser waits for the finish this long and a little more.
 */
export function recordingRemuxTimeoutMs(bytes: number): number {
  return Math.min(REMUX_MAX_MS, REMUX_BASE_MS + Math.ceil(bytes / REMUX_BYTES_PER_MS));
}

export const RECORDING_EXTENSIONS: readonly RecordingContainer[] = ["webm", "mp4"];

/** The letters a recording's name is REBUILT from: no space, no dot but the extension's, no separator. */
const NAME_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-";
export const MAX_STEM_CHARS = 100;

/** An upload's id: 32 lower-case hex digits, made by the box. */
const UPLOAD_ID_ALPHABET = "0123456789abcdef";
export const UPLOAD_ID_LENGTH = 32;

function pad(value: number, width = 2): string {
  return String(value).padStart(width, "0");
}

/** `Recording_2026-12-02_14-51-07.webm` — sortable, and safe on every filesystem. */
export function recordingFileName(date: Date, container: RecordingContainer): string {
  const stamp =
    `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
    `_${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return `Recording_${stamp}.${container}`;
}

/**
 * `name` REBUILT from the safe alphabet — ONE path segment, a stem of letters,
 * digits, `_` and `-` (not starting with `-`) and a `.webm` or `.mp4` — or
 * null when it is not one. Every character of the answer comes from the
 * alphabet, never from the caller's string, so nothing it carried (a
 * separator, a `..`, a NUL, a look-alike) can reach a path.
 */
export function safeRecordingName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const dot = name.lastIndexOf(".");
  if (dot < 1 || dot > MAX_STEM_CHARS) return null;
  const extension = RECORDING_EXTENSIONS.find((ext) => ext === name.slice(dot + 1).toLowerCase());
  if (!extension) return null;
  let stem = "";
  for (const ch of name.slice(0, dot)) {
    const at = NAME_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    stem += NAME_ALPHABET[at];
  }
  if (stem.startsWith("-")) return null;
  return `${stem}.${extension}`;
}

/** The container a recording's name says it is. */
export function recordingContainerOf(name: string): RecordingContainer | null {
  const extension = name.slice(name.lastIndexOf(".") + 1).toLowerCase();
  return RECORDING_EXTENSIONS.find((ext) => ext === extension) ?? null;
}

/** An upload id rebuilt from its alphabet, or null. */
export function safeUploadId(id: unknown): string | null {
  if (typeof id !== "string" || id.length !== UPLOAD_ID_LENGTH) return null;
  let safe = "";
  for (const ch of id) {
    const at = UPLOAD_ID_ALPHABET.indexOf(ch);
    if (at < 0) return null;
    safe += UPLOAD_ID_ALPHABET[at];
  }
  return safe;
}

/**
 * What a recording's first bytes say it is: Matroska/WebM by its EBML magic,
 * MP4 by the `ftyp` box it opens with. The extension is only a claim.
 */
export function sniffRecordingContainer(bytes: Uint8Array): RecordingContainer | null {
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) return "webm";
  if (bytes.length >= 8 && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) return "mp4";
  return null;
}

export function recordingContentType(container: RecordingContainer): string {
  return container === "mp4" ? "video/mp4" : "video/webm";
}

/**
 * One `Range: bytes=…` header against a file of `size` bytes: the single
 * range it asks for, or null for no header, a multi-range or anything
 * malformed — all answered with the whole file, which is a legal reply to any
 * range request. A `<video>` seeks by asking for a byte range; served without
 * one, Chrome plays the file but its scrubber does not move.
 */
export function parseByteRange(header: string | null, size: number): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return null;
  if (!rawStart) {
    const wanted = Number(rawEnd);
    if (!Number.isFinite(wanted) || wanted <= 0 || size === 0) return null;
    return { start: Math.max(0, size - wanted), end: size - 1 };
  }
  const start = Number(rawStart);
  if (!Number.isFinite(start) || start >= size) return null;
  const end = rawEnd ? Math.min(Number(rawEnd), size - 1) : size - 1;
  if (!Number.isFinite(end) || end < start) return null;
  return { start, end };
}

export const RECORDINGS_API = "/setup-api/screenshots/recordings";

/** The route that serves a recording back with byte ranges, for the player and for a download. */
export function recordingUrl(name: string, options: { download?: boolean; version?: number } = {}): string {
  const params = new URLSearchParams({ name });
  if (options.download) params.set("download", "1");
  if (options.version !== undefined) params.set("v", String(options.version));
  return `${RECORDINGS_API}/file?${params.toString()}`;
}

/** The path the Files app knows the recording by, relative to its root. */
export function recordingRelPath(name: string): string {
  return `${RECORDINGS_DIR}/${name}`;
}
