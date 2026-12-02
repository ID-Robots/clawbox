import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { appendRecordingPiece, beginRecording, finishRecording } from "@/lib/screenshot/recording-store";

// Starts real processes (ffmpeg / ffprobe): vitest's 5 s test and 10 s hook
// defaults are not enough on a loaded CI runner.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * The screen recorder's finish (TASK-2995) against the REAL ffmpeg.
 *
 * The fixtures are made the way MediaRecorder makes a recording: written as a
 * stream with no way to seek back, so the WebM has no Duration and no Cues and
 * the MP4 is fragmented with its index up front and no length in it. After the
 * finish both must carry their length, the WebM its Cues (what a player seeks
 * by), the MP4 its index before the media (faststart) and AAC for the
 * microphone's Opus — the video COPIED, never re-encoded — and a recording made
 * without the microphone must have no audio stream at all.
 *
 * The WebM is VP9, the codec the recorder asks for first.
 *
 * Skipped where ffmpeg/ffprobe with libvpx-vp9, libx264 and libopus are missing.
 */

function output(bin: string, args: string[]): string | null {
  const r = spawnSync(bin, args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
}
const encoders = output("ffmpeg", ["-hide_banner", "-encoders"]) ?? "";
const canRun = ["libvpx-vp9", "libx264", "libopus"].every((e) => new RegExp(`\\b${e}\\b`).test(encoders)) && output("ffprobe", ["-version"]) !== null;

function probe(file: string, entries: string, select = ""): string {
  return execFileSync(
    "ffprobe",
    ["-v", "error", ...(select ? ["-select_streams", select] : []), "-show_entries", entries, "-of", "default=noprint_wrappers=1:nokey=1", file],
    { encoding: "utf8" },
  ).trim();
}

/** A 3 s recording as MediaRecorder writes one: to a pipe, so nothing is sought back and filled in. */
function liveRecording(container: "webm" | "mp4", withAudio: boolean): Buffer {
  const inputs = ["-f", "lavfi", "-i", "testsrc=size=320x240:rate=30", ...(withAudio ? ["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000"] : [])];
  const video = container === "webm" ? ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8", "-b:v", "500k"] : ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p"];
  const audio = withAudio ? ["-c:a", "libopus", "-b:a", "64k"] : ["-an"];
  const muxer = container === "webm" ? ["-f", "webm"] : ["-f", "mp4", "-movflags", "frag_keyframe+empty_moov+default_base_moof", "-strict", "experimental"];
  return execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", ...inputs, "-t", "3", ...video, ...audio, ...muxer, "pipe:1"], {
    maxBuffer: 64 * 1024 * 1024,
  });
}

async function record(dir: string, container: "webm" | "mp4", withAudio: boolean): Promise<string> {
  const bytes = liveRecording(container, withAudio);
  const { id } = beginRecording({ name: `Clip-${container}-${withAudio ? "mic" : "silent"}.${container}`, container, audio: withAudio ? "opus" : "none" }, dir);
  // In pieces, as the browser uploads it.
  const size = Math.ceil(bytes.length / 4);
  for (let seq = 0; seq * size < bytes.length; seq++) {
    await appendRecordingPiece(id, seq, new Uint8Array(bytes.subarray(seq * size, (seq + 1) * size)), dir);
  }
  const finished = await finishRecording(id, dir);
  if ("empty" in finished) throw new Error("nothing was recorded");
  expect(finished.finalized).toBe(true);
  return path.join(dir, finished.name);
}

describe.skipIf(!canRun)("finishing a recording with the real ffmpeg", () => {
  let root: string;
  let dir: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-recording-ffmpeg-"));
    dir = path.join(root, "Recordings");
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // The Cues element's ID: what a player seeks a WebM by.
  const CUES = Buffer.from([0x1c, 0x53, 0xbb, 0x6b]);

  it("starts from fixtures written as a stream, as MediaRecorder's are", () => {
    // No Cues in the WebM; the MP4 in fragments (moof), its index holding no length.
    expect(liveRecording("webm", true).includes(CUES)).toBe(false);
    expect(liveRecording("mp4", true).includes(Buffer.from("moof"))).toBe(true);
  });

  it("gives a WebM its Duration and Cues, the streams copied", async () => {
    const file = await record(dir, "webm", true);
    expect(Number(probe(file, "format=duration"))).toBeGreaterThan(2.5);
    expect(fs.readFileSync(file).includes(CUES)).toBe(true);
    expect(probe(file, "stream=codec_name", "v:0")).toBe("vp9");
    expect(probe(file, "stream=codec_name", "a:0")).toBe("opus");
  });

  it("gives an MP4 its length, its index first and AAC for the microphone; the H.264 copied", async () => {
    const file = await record(dir, "mp4", true);
    expect(Number(probe(file, "format=duration"))).toBeGreaterThan(2.5);
    const bytes = fs.readFileSync(file);
    expect(bytes.indexOf("moov")).toBeGreaterThan(0);
    expect(bytes.indexOf("moov")).toBeLessThan(bytes.indexOf("mdat"));
    expect(bytes.includes(Buffer.from("moof"))).toBe(false);
    expect(probe(file, "stream=codec_name", "v:0")).toBe("h264");
    expect(probe(file, "stream=codec_name", "a:0")).toBe("aac");
  });

  it("leaves a recording made without the microphone with NO audio stream", async () => {
    for (const container of ["webm", "mp4"] as const) {
      const file = await record(dir, container, false);
      expect(Number(probe(file, "format=duration"))).toBeGreaterThan(2.5);
      expect(probe(file, "stream=codec_type")).toBe("video");
    }
  });
});
