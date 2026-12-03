/**
 * /setup-api/screenshots/recordings/* (TASK-2995): the screen recorder's
 * upload, finish, list, playback and delete. Owner-only, same-origin writes,
 * pieces in sequence and whole, the first piece the container it claims,
 * size / length / disk limits, and a finish that keeps what was recorded —
 * remuxed by ffmpeg, or raw when there is no ffmpeg or the remux fails.
 *
 * ffmpeg is mocked at runChild here (src/tests/unit/screenshot-recording-
 * ffmpeg.test.ts runs the real one).
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextResponse } from "next/server";

const auth = vi.hoisted(() => ({ requireSession: vi.fn() }));
vi.mock("@/lib/route-auth", () => auth);
const runChild = vi.hoisted(() => vi.fn());
vi.mock("@/lib/child-run", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/child-run")>()),
  runChild,
}));

import { DELETE, GET as LIST, POST as START } from "@/app/setup-api/screenshots/recordings/route";
import { POST as PIECE } from "@/app/setup-api/screenshots/recordings/upload/route";
import { POST as FINISH } from "@/app/setup-api/screenshots/recordings/finish/route";
import { GET as FILE, HEAD as FILE_HEAD } from "@/app/setup-api/screenshots/recordings/file/route";
import { MAX_RECORDING_BYTES, MAX_RECORDING_MS, MAX_RECORDING_PIECE_BYTES } from "@/lib/screenshot/recording-files";
import { ABANDONED_AFTER_MS, MIN_START_FREE_BYTES, sweepAbandonedRecordings } from "@/lib/screenshot/recording-store";
import { DISK_FREE_RESERVE_BYTES } from "@/lib/disk-reserve";
import { processStore } from "@/lib/process-store";

const ORIGIN = "http://clawbox.local";
const BASE = `${ORIGIN}/setup-api/screenshots/recordings`;
const WEBM = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 1, 2, 3, 4, 5, 6]);
const MP4 = new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const MORE = new Uint8Array([7, 8, 9]);

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-recordings-route-"));
const dir = path.join(root, "Recordings");
const uploads = path.join(dir, ".uploads");
const previousRoot = process.env.FILES_ROOT;

type Json = Record<string, unknown>;

function start(body: unknown, headers: Record<string, string> = {}) {
  return START(new Request(BASE, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  }));
}

async function open(container: "webm" | "mp4" = "webm", audio = "none", name = "Recording_2026-12-02_10-00-00.webm") {
  const response = await start({ name, container, audio });
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string; name: string };
}

function piece(id: string, seq: number | string, bytes: Uint8Array, headers: Record<string, string> = {}) {
  return PIECE(new Request(`${BASE}/upload?id=${id}&seq=${seq}`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream", origin: ORIGIN, "content-length": String(bytes.byteLength), ...headers },
    body: bytes as BodyInit,
  }));
}

function finish(id: string, headers: Record<string, string> = {}) {
  return FINISH(new Request(`${BASE}/finish?id=${id}`, { method: "POST", headers: { origin: ORIGIN, ...headers } }));
}

function file(name: string, headers: Record<string, string> = {}, extra = "") {
  return FILE(new Request(`${BASE}/file?name=${encodeURIComponent(name)}${extra}`, { headers }));
}

function del(name: string, headers: Record<string, string> = {}) {
  return DELETE(new Request(`${BASE}?name=${encodeURIComponent(name)}`, { method: "DELETE", headers: { origin: ORIGIN, ...headers } }));
}

function meta(id: string): Json {
  return JSON.parse(fs.readFileSync(path.join(uploads, id, "upload.json"), "utf8")) as Json;
}

/** ffmpeg as runChild sees it: the input copied to the output with a marker, exit 0. */
function ffmpegWorks() {
  runChild.mockImplementation(async (_bin: string, args: string[]) => {
    const input = args[args.indexOf("-i") + 1];
    const output = args[args.length - 1];
    fs.writeFileSync(output, Buffer.concat([fs.readFileSync(input), Buffer.from("REMUXED")]));
    return { code: 0, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: false, startError: null };
  });
}

function setFree(bytes: number) {
  return vi.spyOn(fs, "statfsSync").mockReturnValue({ bavail: bytes + DISK_FREE_RESERVE_BYTES, bsize: 1 } as unknown as fs.StatsFs);
}

beforeEach(() => {
  vi.clearAllMocks();
  auth.requireSession.mockResolvedValue(null);
  process.env.FILES_ROOT = root;
  fs.rmSync(root, { recursive: true, force: true });
  fs.mkdirSync(root, { recursive: true });
  ffmpegWorks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(() => {
  if (previousRoot === undefined) delete process.env.FILES_ROOT;
  else process.env.FILES_ROOT = previousRoot;
  fs.rmSync(root, { recursive: true, force: true });
});

describe("auth", () => {
  it("answers every method with the session gate's refusal, and touches nothing", async () => {
    auth.requireSession.mockResolvedValue(NextResponse.json({ error: "Authentication required" }, { status: 401 }));
    const id = "0".repeat(32);
    for (const response of [
      await LIST(new Request(BASE)),
      await start({ container: "webm", audio: "none" }),
      await piece(id, 0, WEBM),
      await finish(id),
      await file("a.webm"),
      await FILE_HEAD(new Request(`${BASE}/file?name=a.webm`)),
      await del("a.webm"),
    ]) {
      expect(response.status).toBe(401);
    }
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("is owner-only: every handler asks the gate for the owner, not any signed-in user", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    await finish(id);
    await LIST(new Request(BASE));
    await file("x.webm");
    await FILE_HEAD(new Request(`${BASE}/file?name=x.webm`));
    await del("x.webm");
    expect(auth.requireSession).toHaveBeenCalledTimes(7);
    for (const call of auth.requireSession.mock.calls) expect(call[1]).toEqual({ ownerOnly: true });
  });

  it("refuses every cross-origin write", async () => {
    const evil = { origin: "http://evil.example" };
    const started = await start({ container: "webm", audio: "none" }, evil);
    expect(started.status).toBe(403);
    expect(((await started.json()) as Json).code).toBe("cross_origin");
    expect(fs.existsSync(dir)).toBe(false);

    const { id } = await open();
    expect((await piece(id, 0, WEBM, evil)).status).toBe(403);
    expect(meta(id).bytes).toBe(0);
    expect((await finish(id, evil)).status).toBe(403);
    expect(fs.existsSync(path.join(uploads, id))).toBe(true);

    fs.writeFileSync(path.join(dir, "keep.webm"), WEBM);
    expect((await del("keep.webm", evil)).status).toBe(403);
    expect(fs.existsSync(path.join(dir, "keep.webm"))).toBe(true);
  });
});

describe("start", () => {
  it("opens an upload under a name REBUILT from the safe alphabet, with the container's extension", async () => {
    const response = await start({ name: "Recording_2026-12-02_10-00-00.webm", container: "mp4", audio: "opus" });
    expect(response.status).toBe(201);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as Json;
    expect(body).toMatchObject({ ok: true, name: "Recording_2026-12-02_10-00-00.mp4", maxBytes: MAX_RECORDING_BYTES, maxMs: MAX_RECORDING_MS, pieceBytes: MAX_RECORDING_PIECE_BYTES });
    expect(body.id).toMatch(/^[0-9a-f]{32}$/);
    expect(meta(String(body.id))).toMatchObject({ container: "mp4", audio: "opus", nextSeq: 0, bytes: 0 });
  });

  it("makes its own name for one that is not safe", async () => {
    for (const name of ["../../evil.webm", "a/b.webm", ".hidden.webm", 42]) {
      const body = (await (await start({ name, container: "webm", audio: "none" })).json()) as Json;
      expect(body.name).toMatch(/^Recording_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.webm$/);
    }
    expect(fs.readdirSync(root)).toEqual(["Recordings"]);
  });

  it("refuses a body that does not say what is recorded", async () => {
    for (const body of ["not json", "[]", { container: "avi", audio: "none" }, { container: "webm", audio: "mp3" }, { container: "webm", audio: "aac" }, { container: "webm" }]) {
      const response = await start(body);
      expect(response.status, JSON.stringify(body)).toBe(400);
      expect(((await response.json()) as Json).code).toBe("invalid_body");
    }
  });

  it("caps the body in BYTES as it arrives, not in characters once it is all read", async () => {
    // About 2,150 characters, but over 4,096 bytes.
    const response = await start({ name: `${"é".repeat(2100)}.webm`, container: "webm", audio: "none" });
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: "invalid_body", error: "The request is too large." });
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("refuses to start without room to record, with a clear message", async () => {
    setFree(MIN_START_FREE_BYTES - 1);
    const response = await start({ container: "webm", audio: "none" });
    expect(response.status).toBe(507);
    expect(await response.json()).toMatchObject({ code: "disk_full", error: "There is not enough free disk space on the ClawBox to record." });
    expect(fs.readdirSync(uploads)).toEqual([]);
  });
});

describe("pieces", () => {
  it("appends pieces in order and answers the running total", async () => {
    const { id } = await open();
    const first = await piece(id, 0, WEBM);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, bytes: WEBM.byteLength, duplicate: false });
    expect(((await (await piece(id, 1, MORE)).json()) as Json).bytes).toBe(WEBM.byteLength + MORE.byteLength);
    expect(fs.readFileSync(path.join(uploads, id, "raw.webm"))).toEqual(Buffer.concat([WEBM, MORE]));
  });

  it("refuses a piece out of sequence, saying which one it expects", async () => {
    const { id } = await open();
    expect((await piece(id, 1, WEBM)).status).toBe(409);
    await piece(id, 0, WEBM);
    const skipped = await piece(id, 2, MORE);
    expect(skipped.status).toBe(409);
    expect(await skipped.json()).toMatchObject({ code: "out_of_sequence", expected: 1 });
    expect((await piece(id, "x", MORE)).status).toBe(400);
    expect(meta(id).bytes).toBe(WEBM.byteLength);
  });

  it("answers a retried piece again without appending it twice", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    const again = await piece(id, 0, WEBM);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, bytes: WEBM.byteLength, duplicate: true });
    expect(fs.statSync(path.join(uploads, id, "raw.webm")).size).toBe(WEBM.byteLength);
  });

  it("checks the first piece is the container it was announced as", async () => {
    const webm = await open("webm");
    const wrong = await piece(webm.id, 0, MP4);
    expect(wrong.status).toBe(415);
    expect(((await wrong.json()) as Json).code).toBe("not_a_recording");
    expect((await piece(webm.id, 0, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]))).status).toBe(415);
    const mp4 = await open("mp4", "opus");
    expect((await piece(mp4.id, 0, WEBM)).status).toBe(415);
    expect((await piece(mp4.id, 0, MP4)).status).toBe(200);
    expect(meta(webm.id).bytes).toBe(0);
  });

  it("refuses a piece that did not arrive whole, or does not say its length", async () => {
    const { id } = await open();
    const cut = await piece(id, 0, WEBM, { "content-length": String(WEBM.byteLength + 500) });
    expect(cut.status).toBe(400);
    expect(((await cut.json()) as Json).code).toBe("incomplete");
    const request = new Request(`${BASE}/upload?id=${id}&seq=0`, { method: "POST", headers: { origin: ORIGIN }, body: WEBM as BodyInit });
    request.headers.delete("content-length");
    expect((await PIECE(request)).status).toBe(411);
    expect((await piece(id, 0, new Uint8Array(0))).status).toBe(400);
    const big = await piece(id, 0, WEBM, { "content-length": String(MAX_RECORDING_PIECE_BYTES + 1) });
    expect(big.status).toBe(413);
    expect(meta(id).bytes).toBe(0);
  });

  it("refuses a piece for an upload that is not there, by an id rebuilt from its alphabet", async () => {
    expect((await piece("0".repeat(32), 0, WEBM)).status).toBe(404);
    expect((await piece("../../etc", 0, WEBM)).status).toBe(400);
    expect((await piece("A".repeat(32), 0, WEBM)).status).toBe(400);
  });

  it("remembers no activity for an upload that is not there", async () => {
    const touched = processStore<{ touched: Map<string, number> }>("screen-recordings", () => ({ touched: new Map() })).touched;
    const ghost = "f".repeat(32);
    expect((await piece(ghost, 0, WEBM)).status).toBe(404);
    expect(touched.has(ghost)).toBe(false);
    const { id } = await open();
    expect((await piece(id, 0, WEBM)).status).toBe(200);
    expect(touched.has(id)).toBe(true);
  });

  it("cuts a piece it could not record as taken back out of the file, so the retry lands once", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    const raw = path.join(uploads, id, "raw.webm");
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    expect((await piece(id, 1, MORE)).status).toBe(500);
    expect(fs.statSync(raw).size).toBe(WEBM.byteLength);
    expect(meta(id)).toMatchObject({ nextSeq: 1, bytes: WEBM.byteLength });
    expect(await (await piece(id, 1, MORE)).json()).toEqual({ ok: true, bytes: WEBM.byteLength + MORE.byteLength, duplicate: false });
    expect(fs.readFileSync(raw)).toEqual(Buffer.concat([WEBM, MORE]));
  });

  it("cuts bytes it never recorded as taken before the next append, and takes nothing while it cannot", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    const raw = path.join(uploads, id, "raw.webm");
    // The metadata AND the cut fail: the piece's bytes stay in the file.
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    const cut = vi.spyOn(fs, "ftruncateSync").mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    expect((await piece(id, 1, MORE)).status).toBe(500);
    expect(fs.statSync(raw).size).toBe(WEBM.byteLength + MORE.byteLength);
    expect(meta(id)).toMatchObject({ nextSeq: 1, bytes: WEBM.byteLength });
    // A retry that cannot cut them first is refused, not appended after them.
    cut.mockImplementationOnce(() => {
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" });
    });
    expect((await piece(id, 1, MORE)).status).toBe(500);
    expect(fs.statSync(raw).size).toBe(WEBM.byteLength + MORE.byteLength);
    expect(meta(id)).toMatchObject({ nextSeq: 1, bytes: WEBM.byteLength });
    // As after a process stopped between the write and the metadata.
    fs.appendFileSync(raw, MORE);
    expect(await (await piece(id, 1, MORE)).json()).toEqual({ ok: true, bytes: WEBM.byteLength + MORE.byteLength, duplicate: false });
    expect(fs.readFileSync(raw)).toEqual(Buffer.concat([WEBM, MORE]));
  });

  it("refuses a piece past the size limit", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    const record = meta(id);
    fs.writeFileSync(path.join(uploads, id, "upload.json"), JSON.stringify({ ...record, bytes: MAX_RECORDING_BYTES - 2 }));
    const over = await piece(id, 1, MORE);
    expect(over.status).toBe(413);
    expect(await over.json()).toMatchObject({ code: "too_large", error: "The recording has reached its size limit." });
  });

  it("refuses a piece well past the length limit", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    const now = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(now + MAX_RECORDING_MS + 3 * 60_000);
    const late = await piece(id, 1, MORE);
    expect(late.status).toBe(413);
    expect(await late.json()).toMatchObject({ code: "too_long", error: "The recording has reached its length limit." });
  });

  it("stops taking pieces while there is no room left to finalise what it has", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    // Room for the piece, but not for the piece AND a copy of the whole recording.
    setFree(WEBM.byteLength + MORE.byteLength);
    const full = await piece(id, 1, MORE);
    expect(full.status).toBe(507);
    expect(await full.json()).toMatchObject({ code: "disk_full", error: "The ClawBox is running out of disk space." });
    setFree(10 * 1024 * 1024);
    expect((await piece(id, 1, MORE)).status).toBe(200);
  });
});

describe("finish", () => {
  it("remuxes a WebM by COPYING its streams into a file, and files it in the folder", async () => {
    const { id } = await open("webm", "opus");
    await piece(id, 0, WEBM);
    const response = await finish(id);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, name: "Recording_2026-12-02_10-00-00.webm", finalized: true, path: "Recordings/Recording_2026-12-02_10-00-00.webm", received: WEBM.byteLength });
    const [bin, args] = runChild.mock.calls[0] as [string, string[]];
    expect(bin).toBe("ffmpeg");
    expect(args).toEqual(expect.arrayContaining(["-c", "copy", "-f", "webm"]));
    expect(args.join(" ")).toContain("-map 0:v:0 -map 0:a:0?");
    expect(args[args.length - 1]).toMatch(/final\.webm$/);
    expect(fs.readFileSync(path.join(dir, "Recording_2026-12-02_10-00-00.webm")).toString("latin1")).toContain("REMUXED");
    expect(fs.readdirSync(uploads)).toEqual([]);
    expect((await (await finish(id)).json() as Json).code).toBe("unknown_upload");
  });

  it("copies an MP4's video, makes its Opus microphone AAC and puts the index first", async () => {
    const { id } = await open("mp4", "opus", "Clip.mp4");
    await piece(id, 0, MP4);
    await finish(id);
    const args = (runChild.mock.calls[0] as [string, string[]])[1];
    expect(args).toEqual(expect.arrayContaining(["-c:v", "copy", "-c:a", "aac", "-movflags", "+faststart", "-f", "mp4"]));
    expect(args).not.toContain("libx264");
    expect(fs.existsSync(path.join(dir, "Clip.mp4"))).toBe(true);
  });

  it("copies an MP4 without a microphone as it is", async () => {
    const { id } = await open("mp4", "none", "Silent.mp4");
    await piece(id, 0, MP4);
    await finish(id);
    const args = (runChild.mock.calls[0] as [string, string[]])[1];
    expect(args).toEqual(expect.arrayContaining(["-c:v", "copy", "-c:a", "copy", "-movflags", "+faststart"]));
  });

  it("keeps the raw recording under its own container's extension where there is no ffmpeg", async () => {
    runChild.mockResolvedValue({ code: null, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: true, startError: "ENOENT" });
    const { id } = await open("webm");
    await piece(id, 0, WEBM);
    await piece(id, 1, MORE);
    const body = (await (await finish(id)).json()) as Json;
    expect(body).toMatchObject({ ok: true, name: "Recording_2026-12-02_10-00-00.webm", finalized: false });
    expect(fs.readFileSync(path.join(dir, String(body.name)))).toEqual(Buffer.concat([WEBM, MORE]));
    expect(fs.readdirSync(uploads)).toEqual([]);
  });

  it("finalises only the bytes it recorded as taken, not what a stopped piece left after them", async () => {
    runChild.mockResolvedValue({ code: null, stdout: "", stderr: "", signal: null, timedOut: false, startFailed: true, startError: "ENOENT" });
    const { id } = await open("webm");
    await piece(id, 0, WEBM);
    // As after a process stopped between a piece's write and its metadata.
    fs.appendFileSync(path.join(uploads, id, "raw.webm"), MORE.subarray(0, 3));
    const body = (await (await finish(id)).json()) as Json;
    expect(body).toMatchObject({ ok: true, finalized: false, received: WEBM.byteLength });
    expect(fs.readFileSync(path.join(dir, String(body.name)))).toEqual(Buffer.from(WEBM));
  });

  it("keeps the raw recording when the remux fails, and leaves no half-written output", async () => {
    runChild.mockImplementation(async (_bin: string, args: string[]) => {
      fs.writeFileSync(args[args.length - 1], "half");
      return { code: 1, stdout: "", stderr: "Invalid data", signal: null, timedOut: false, startFailed: false, startError: null };
    });
    const { id } = await open("mp4", "opus", "Broken.mp4");
    await piece(id, 0, MP4);
    const body = (await (await finish(id)).json()) as Json;
    expect(body).toMatchObject({ name: "Broken.mp4", finalized: false });
    expect(fs.readFileSync(path.join(dir, "Broken.mp4"))).toEqual(Buffer.from(MP4));
    expect(fs.readdirSync(dir)).toEqual(["Broken.mp4", ".uploads"].sort());
  });

  it("never overwrites a recording already in the folder", async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Same.webm"), "older");
    const { id } = await open("webm", "none", "Same.webm");
    await piece(id, 0, WEBM);
    const body = (await (await finish(id)).json()) as Json;
    expect(body.name).toBe("Same-2.webm");
    expect(fs.readFileSync(path.join(dir, "Same.webm"), "utf8")).toBe("older");
  });

  it("numbers a taken name at the length limit within that limit", async () => {
    const longest = `${"a".repeat(100)}.webm`;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, longest), "older");
    const { id, name } = await open("webm", "none", longest);
    expect(name).toBe(longest);
    await piece(id, 0, WEBM);
    const response = await finish(id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    expect(body.name).toBe(`${"a".repeat(95)}-2.webm`);
    expect(fs.existsSync(path.join(dir, String(body.name)))).toBe(true);
    expect(fs.existsSync(path.join(uploads, id))).toBe(false);
    expect(fs.readFileSync(path.join(dir, longest), "utf8")).toBe("older");
  });

  it("keeps a name at the length limit within it when every numbered sibling is taken", async () => {
    const longest = `${"b".repeat(100)}.webm`;
    const stem = "b".repeat(95);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, longest), "older");
    fs.writeFileSync(path.join(dir, `${stem}.webm`), "older");
    for (let n = 2; n < 10_000; n++) fs.writeFileSync(path.join(dir, `${stem}-${n}.webm`), "");
    const { id } = await open("webm", "none", longest);
    await piece(id, 0, WEBM);
    const response = await finish(id);
    expect(response.status).toBe(200);
    const body = (await response.json()) as Json;
    const saved = String(body.name);
    expect(saved.lastIndexOf(".")).toBeLessThanOrEqual(100);
    expect(saved.startsWith("b".repeat(80))).toBe(true);
    expect(fs.existsSync(path.join(dir, saved))).toBe(true);
    expect(fs.readFileSync(path.join(dir, longest), "utf8")).toBe("older");
  });

  it("removes an upload nothing was recorded into", async () => {
    const { id } = await open();
    expect(await (await finish(id)).json()).toEqual({ ok: true, empty: true });
    expect(runChild).not.toHaveBeenCalled();
    expect(fs.readdirSync(uploads)).toEqual([]);
  });

  it("finalises an upload whose page went away, once nothing has touched it for a while", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    await sweepAbandonedRecordings();
    expect(fs.existsSync(path.join(uploads, id))).toBe(true);
    const now = performance.now();
    vi.spyOn(performance, "now").mockReturnValue(now + ABANDONED_AFTER_MS + 1000);
    await sweepAbandonedRecordings();
    expect(fs.existsSync(path.join(uploads, id))).toBe(false);
    expect(fs.existsSync(path.join(dir, "Recording_2026-12-02_10-00-00.webm"))).toBe(true);
  });
});

describe("list", () => {
  it("lists finished recordings newest first, never an unfinished upload or another file", async () => {
    const { id } = await open();
    await piece(id, 0, WEBM);
    fs.writeFileSync(path.join(dir, "Older.webm"), WEBM);
    fs.utimesSync(path.join(dir, "Older.webm"), new Date(2020, 0, 1), new Date(2020, 0, 1));
    fs.writeFileSync(path.join(dir, "Newer.mp4"), MP4);
    fs.writeFileSync(path.join(dir, "notes.txt"), "x");
    fs.writeFileSync(path.join(dir, "bad name.webm"), WEBM);
    const response = await LIST(new Request(BASE));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = (await response.json()) as { dir: string; files: Array<{ name: string }> };
    expect(body.dir).toBe("Recordings");
    expect(body.files.map((f) => f.name)).toEqual(["Newer.mp4", "Older.webm"]);
  });

  it("lists nothing before the first recording", async () => {
    expect(((await (await LIST(new Request(BASE))).json()) as { files: unknown[] }).files).toEqual([]);
  });
});

describe("file", () => {
  const BYTES = Buffer.from(Array.from({ length: 64 }, (_, i) => i));

  beforeEach(() => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Clip.webm"), BYTES);
  });

  it("serves the whole recording, saying it answers ranges", async () => {
    const response = await file("Clip.webm");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("video/webm");
    expect(response.headers.get("accept-ranges")).toBe("bytes");
    expect(response.headers.get("content-length")).toBe("64");
    expect(response.headers.get("content-disposition")).toBe('inline; filename="Clip.webm"');
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BYTES);
  });

  it("answers a byte range with 206, which is what lets the player seek", async () => {
    const response = await file("Clip.webm", { range: "bytes=8-15" });
    expect(response.status).toBe(206);
    expect(response.headers.get("content-range")).toBe("bytes 8-15/64");
    expect(response.headers.get("content-length")).toBe("8");
    expect(Buffer.from(await response.arrayBuffer())).toEqual(BYTES.subarray(8, 16));
    const tail = await file("Clip.webm", { range: "bytes=-4" });
    expect(tail.status).toBe(206);
    expect(tail.headers.get("content-range")).toBe("bytes 60-63/64");
  });

  it("serves a download as an attachment, and HEAD with the size alone", async () => {
    const response = await file("Clip.webm", {}, "&download=1");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="Clip.webm"');
    const head = await FILE_HEAD(new Request(`${BASE}/file?name=Clip.webm`));
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("64");
    fs.writeFileSync(path.join(dir, "Clip.mp4"), MP4);
    expect((await file("Clip.mp4")).headers.get("content-type")).toBe("video/mp4");
  });

  it("refuses a name that is not one, and answers 404 for one that is not there", async () => {
    expect((await file("../Clip.webm")).status).toBe(400);
    expect((await file("Clip.png")).status).toBe(400);
    expect((await file("Gone.webm")).status).toBe(404);
    fs.mkdirSync(path.join(dir, "Dir.webm"));
    expect((await file("Dir.webm")).status).toBe(404);
  });
});

describe("delete", () => {
  it("removes one recording, and only a recording", async () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "Clip.webm"), WEBM);
    fs.writeFileSync(path.join(dir, "notes.txt"), "keep");
    const response = await del("Clip.webm");
    expect(response.status).toBe(200);
    expect(fs.readdirSync(dir)).toEqual(["notes.txt"]);
    expect((await del("Clip.webm")).status).toBe(404);
    expect((await del("notes.txt")).status).toBe(400);
    expect((await del("../Recordings/notes.txt")).status).toBe(400);
  });
});
