/**
 * The screen recorder's codec table (TASK-2995): an ordered list the first
 * candidate the browser can record wins from, both families Chrome records
 * (H.264 in MP4, VP8/VP9 in WebM), and no audio codec at all without the
 * microphone. The order and bitrates are the measured ones (see the head of
 * recording-codec.ts): VP9 first, the only codec that held 1080p30 on a Jetson.
 */
import { describe, expect, it } from "vitest";
import {
  RECORDING_CANDIDATES,
  displayVideoConstraints,
  pickRecordingFormat,
  recorderOptions,
  type RecordingCandidate,
} from "@/lib/screenshot/recording-codec";

/** What Google Chrome 158 on Linux answers: H.264 and VP8/VP9 yes, AAC no. */
const chromeLinux = (type: string) => !type.includes("mp4a");
const only = (...types: string[]) => (type: string) => types.includes(type);

describe("the table", () => {
  it("lists both families Chrome records, each with a container it plays in", () => {
    const families = RECORDING_CANDIDATES.map((c) => `${c.videoCodec.split(".")[0]}/${c.container}`);
    expect(families).toContain("avc1/mp4");
    expect(families.some((f) => f === "vp8/webm" || f === "vp9/webm")).toBe(true);
    for (const candidate of RECORDING_CANDIDATES) {
      expect(candidate.container === "mp4" ? candidate.videoCodec.startsWith("avc1") : /^vp[89]$/.test(candidate.videoCodec)).toBe(true);
    }
  });

  it("is in the measured order: VP9 in WebM at 4 Mbps, then H.264 in MP4, then VP8 in WebM — each 1080p at 30 fps", () => {
    expect(RECORDING_CANDIDATES.map((c) => c.id)).toEqual(["vp9-webm", "h264-mp4", "vp8-webm"]);
    expect(RECORDING_CANDIDATES.map((c) => `${c.videoCodec}/${c.container}`)).toEqual(["vp9/webm", "avc1.640028/mp4", "vp8/webm"]);
    expect(RECORDING_CANDIDATES.map((c) => c.videoBitsPerSecond)).toEqual([4_000_000, 6_000_000, 4_000_000]);
    for (const candidate of RECORDING_CANDIDATES) {
      expect([candidate.maxWidth, candidate.maxHeight, candidate.frameRate]).toEqual([1920, 1080, 30]);
    }
  });

  it("asks for at most 1080p at 30 fps, with a keyframe every few seconds to seek to", () => {
    for (const candidate of RECORDING_CANDIDATES) {
      expect(candidate.maxWidth).toBeLessThanOrEqual(1920);
      expect(candidate.maxHeight).toBeLessThanOrEqual(1080);
      expect(candidate.frameRate).toBeLessThanOrEqual(30);
      expect(candidate.videoBitsPerSecond).toBeGreaterThan(0);
      expect(candidate.keyFrameIntervalMs).toBeGreaterThan(0);
      expect(candidate.keyFrameIntervalMs).toBeLessThanOrEqual(10_000);
    }
  });

  it("gives getDisplayMedia only max and ideal, which it accepts (never min or exact)", () => {
    const constraints = displayVideoConstraints(RECORDING_CANDIDATES[0]);
    expect(constraints).toEqual({
      width: { max: RECORDING_CANDIDATES[0].maxWidth },
      height: { max: RECORDING_CANDIDATES[0].maxHeight },
      frameRate: { ideal: RECORDING_CANDIDATES[0].frameRate, max: RECORDING_CANDIDATES[0].frameRate },
    });
    expect(JSON.stringify(constraints)).not.toMatch(/min|exact/);
  });
});

describe("pickRecordingFormat", () => {
  it("takes the first candidate the browser can record, in the table's order", () => {
    const first = RECORDING_CANDIDATES[0];
    expect(pickRecordingFormat(false, () => true)?.candidate).toBe(first);
    const rest = RECORDING_CANDIDATES.slice(1);
    const second = pickRecordingFormat(false, (type) => !type.includes(first.videoCodec));
    expect(second?.candidate).toBe(rest[0]);
  });

  it("names NO audio codec with the microphone off", () => {
    const format = pickRecordingFormat(false, chromeLinux);
    expect(format?.audio).toBe("none");
    expect(format?.mimeType).not.toMatch(/opus|mp4a/);
    expect(format?.mimeType).toBe(`video/${format?.candidate.container};codecs=${format?.candidate.videoCodec}`);
    expect(recorderOptions(format!)).not.toHaveProperty("audioBitsPerSecond");
  });

  it("names the microphone's codec with it on: AAC in MP4 where the browser records it, else Opus", () => {
    const mp4 = RECORDING_CANDIDATES.find((c) => c.container === "mp4")!;
    expect(pickRecordingFormat(true, () => true, [mp4])).toMatchObject({ audio: "aac", mimeType: `video/mp4;codecs=${mp4.videoCodec},mp4a.40.2` });
    expect(pickRecordingFormat(true, chromeLinux, [mp4])).toMatchObject({ audio: "opus", mimeType: `video/mp4;codecs=${mp4.videoCodec},opus` });
    const webm = RECORDING_CANDIDATES.find((c) => c.container === "webm")!;
    expect(pickRecordingFormat(true, () => true, [webm])).toMatchObject({ audio: "opus", mimeType: `video/webm;codecs=${webm.videoCodec},opus` });
    expect(recorderOptions(pickRecordingFormat(true, chromeLinux)!).audioBitsPerSecond).toBeGreaterThan(0);
  });

  it("records VP9 in WebM where the browser records everything (Chrome, the Jetson's Chromium)", () => {
    expect(pickRecordingFormat(false, chromeLinux)).toMatchObject({ audio: "none", mimeType: "video/webm;codecs=vp9" });
    const withMic = pickRecordingFormat(true, chromeLinux);
    expect(withMic).toMatchObject({ audio: "opus", mimeType: "video/webm;codecs=vp9,opus" });
    expect(recorderOptions(withMic!)).toMatchObject({ videoBitsPerSecond: 4_000_000, audioBitsPerSecond: 128_000 });
  });

  it("moves on to H.264 in MP4 where the browser records no VP9 (Safari)", () => {
    const safari = (type: string) => type.startsWith("video/mp4;codecs=avc1");
    expect(pickRecordingFormat(false, safari)).toMatchObject({ audio: "none", mimeType: "video/mp4;codecs=avc1.640028" });
    expect(pickRecordingFormat(true, safari)).toMatchObject({ audio: "aac", mimeType: "video/mp4;codecs=avc1.640028,mp4a.40.2" });
  });

  it("answers null when the browser can record none of them", () => {
    expect(pickRecordingFormat(false, () => false)).toBeNull();
    // Video alone is not enough when the microphone was asked for.
    expect(pickRecordingFormat(true, only("video/webm;codecs=vp8"))).toBeNull();
  });

  it("counts a browser that throws for a type as a no for that type", () => {
    const format = pickRecordingFormat(false, (type) => {
      if (type.startsWith("video/mp4")) throw new Error("unknown type");
      return true;
    });
    expect(format?.candidate.container).toBe("webm");
  });

  it("hands MediaRecorder the candidate's bitrates and keyframe interval", () => {
    const candidate: RecordingCandidate = { ...RECORDING_CANDIDATES[0], videoBitsPerSecond: 1234, audioBitsPerSecond: 56, keyFrameIntervalMs: 789 };
    const format = pickRecordingFormat(true, chromeLinux, [candidate])!;
    expect(recorderOptions(format)).toEqual({
      mimeType: format.mimeType,
      videoBitsPerSecond: 1234,
      audioBitsPerSecond: 56,
      videoKeyFrameIntervalDuration: 789,
    });
  });
});
