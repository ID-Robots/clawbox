/**
 * Names, ids and limits of the screen recorder (TASK-2995): what the routes
 * rebuild before a path is made, and the numbers the upload is paced by.
 */
import { describe, expect, it } from "vitest";
import { MAX_SCREENSHOT_BYTES } from "@/lib/screenshot/files";
import {
  MAX_RECORDING_BYTES,
  MAX_RECORDING_PIECE_BYTES,
  RECORDING_SIZE_STOP_BYTES,
  RECORDING_TIMESLICE_MS,
  parseByteRange,
  recordingContainerOf,
  recordingFileName,
  recordingUrl,
  safeRecordingName,
  safeUploadId,
  sniffRecordingContainer,
} from "@/lib/screenshot/recording-files";

describe("recordingFileName", () => {
  it("is sortable and carries the container's extension", () => {
    const date = new Date(2026, 11, 2, 9, 5, 7);
    expect(recordingFileName(date, "webm")).toBe("Recording_2026-12-02_09-05-07.webm");
    expect(recordingFileName(date, "mp4")).toBe("Recording_2026-12-02_09-05-07.mp4");
    expect(safeRecordingName(recordingFileName(date, "mp4"))).toBe("Recording_2026-12-02_09-05-07.mp4");
  });
});

describe("safeRecordingName", () => {
  it("rebuilds a plain name from its alphabet", () => {
    for (const name of ["Recording_2026-12-02_09-05-07.webm", "a.mp4", "Recording_2026-12-02_09-05-07-2.mp4"]) {
      expect(safeRecordingName(name)).toBe(name);
    }
    // The extension is matched without case and written in its own.
    expect(safeRecordingName("Clip.WEBM")).toBe("Clip.webm");
  });

  it("refuses everything that could leave the folder or pass for another file", () => {
    for (const name of [
      "../x.webm", "a/b.webm", "a\\b.webm", ".webm", "..webm", ".hidden.webm", "a..webm", "a.b.webm", "a .webm",
      "a.webm ", "-rf.webm", "a\0.webm", "a.png", "a", "", "é.webm", `${"a".repeat(101)}.webm`,
    ]) {
      expect(safeRecordingName(name), JSON.stringify(name)).toBeNull();
    }
    for (const value of [null, undefined, 3, {}, ["a.webm"]]) expect(safeRecordingName(value)).toBeNull();
  });

  it("knows the container from the extension", () => {
    expect(recordingContainerOf("a.webm")).toBe("webm");
    expect(recordingContainerOf("a.mp4")).toBe("mp4");
    expect(recordingContainerOf("a.mkv")).toBeNull();
  });
});

describe("safeUploadId", () => {
  it("takes exactly 32 lower-case hex digits", () => {
    const id = "0123456789abcdef0123456789abcdef";
    expect(safeUploadId(id)).toBe(id);
    for (const bad of [id.toUpperCase(), id.slice(1), `${id}0`, `../${id.slice(3)}`, `${id.slice(0, 31)}g`, null, 7]) {
      expect(safeUploadId(bad), String(bad)).toBeNull();
    }
  });
});

describe("sniffRecordingContainer", () => {
  it("reads WebM by its EBML magic and MP4 by its ftyp box", () => {
    expect(sniffRecordingContainer(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x9f]))).toBe("webm");
    expect(sniffRecordingContainer(new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]))).toBe("mp4");
    expect(sniffRecordingContainer(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull();
    expect(sniffRecordingContainer(new Uint8Array([0x1a, 0x45]))).toBeNull();
  });
});

describe("limits", () => {
  it("keeps every upload piece under the proxy's 10 MiB cut, as a saved screenshot is", () => {
    expect(MAX_RECORDING_PIECE_BYTES).toBeLessThan(10 * 1024 * 1024);
    expect(MAX_RECORDING_PIECE_BYTES).toBeLessThanOrEqual(MAX_SCREENSHOT_BYTES);
  });

  it("stops the recorder for size with room for what it hands over after the stop", () => {
    expect(RECORDING_SIZE_STOP_BYTES).toBeLessThan(MAX_RECORDING_BYTES);
    // One timeslice at a generous 20 Mb/s fits in the margin.
    expect(MAX_RECORDING_BYTES - RECORDING_SIZE_STOP_BYTES).toBeGreaterThan((20_000_000 / 8) * (RECORDING_TIMESLICE_MS / 1000));
  });
});

describe("parseByteRange", () => {
  it("reads a single range, an open end and a suffix", () => {
    expect(parseByteRange("bytes=8-15", 64)).toEqual({ start: 8, end: 15 });
    expect(parseByteRange("bytes=60-", 64)).toEqual({ start: 60, end: 63 });
    expect(parseByteRange("bytes=-4", 64)).toEqual({ start: 60, end: 63 });
    expect(parseByteRange("bytes=32-9999", 64)).toEqual({ start: 32, end: 63 });
  });

  it("answers the whole file (null) for anything it does not implement", () => {
    for (const header of [null, "bytes=0-1,4-5", "items=0-1", "bytes=abc-def", "bytes=-", "bytes=99-100", "bytes=9-3"]) {
      expect(parseByteRange(header, 64), String(header)).toBeNull();
    }
    expect(parseByteRange("bytes=-4", 0)).toBeNull();
  });
});

describe("recordingUrl", () => {
  it("names the file in the query, encoded, with download and version when asked", () => {
    expect(recordingUrl("a.webm")).toBe("/setup-api/screenshots/recordings/file?name=a.webm");
    expect(recordingUrl("a b.webm", { download: true, version: 5 })).toBe("/setup-api/screenshots/recordings/file?name=a+b.webm&download=1&v=5");
  });
});
