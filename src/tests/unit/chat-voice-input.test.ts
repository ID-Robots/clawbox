import { describe, expect, it } from "vitest";
import {
  LEVEL_EVERY_MS,
  MAX_RECORDING_MS,
  NO_SPEECH_MS,
  RECORDING_MIME_CANDIDATES,
  classifyCaptureAvailability,
  classifyCaptureError,
  createSpeechWatch,
  describeTranscribeFailure,
  formatRecordingClock,
  pickRecordingMimeType,
  recordingFileName,
  SEND_AFTER_QUIET_MS,
} from "@/lib/chat-voice-input";

// The logic behind the microphone button in the mascot chat composer. TASK-381.

describe("describeTranscribeFailure", () => {
  it("passes through a message written for a person", () => {
    expect(describeTranscribeFailure({ error: "The recording is too long" }))
      .toBe("The recording is too long");
  });

  it("refuses a message carrying an absolute path", () => {
    // Errors are the classic way internals reach a customer's screen.
    expect(describeTranscribeFailure({ error: "ENOENT: /home/clawbox/.openclaw/tmp/x.webm" })).toBeNull();
  });

  it("refuses a message carrying a URL", () => {
    expect(describeTranscribeFailure({ error: "POST https://clawbox.com/api/ai/audio/transcriptions failed" })).toBeNull();
  });

  it("refuses a message carrying anything token-shaped", () => {
    expect(describeTranscribeFailure({ error: "Bearer claw_abc123 was rejected" })).toBeNull();
    expect(describeTranscribeFailure({ error: "key sk-livekey is invalid" })).toBeNull();
  });

  it("refuses a stack frame", () => {
    expect(describeTranscribeFailure({ error: "TypeError\n    at POST (route.ts:12)" })).toBeNull();
  });

  it("returns null for anything that is not a message at all", () => {
    expect(describeTranscribeFailure(null)).toBeNull();
    expect(describeTranscribeFailure({})).toBeNull();
    expect(describeTranscribeFailure({ error: 42 })).toBeNull();
    expect(describeTranscribeFailure({ error: "  " })).toBeNull();
  });
});

describe("pickRecordingMimeType", () => {
  it("prefers WebM/Opus, which the proxy takes without re-encoding", () => {
    // Verified against the live ClawBox AI endpoint on 2026-08-21: it accepts
    // exactly what Chrome's MediaRecorder produces, so the box converts nothing.
    expect(pickRecordingMimeType(() => true)).toBe("audio/webm;codecs=opus");
  });

  it("falls back to a format the browser does support", () => {
    // Safari has no WebM at all and answers with MP4/AAC.
    expect(pickRecordingMimeType((type) => type === "audio/mp4")).toBe("audio/mp4");
  });

  it("lets the browser choose when it supports none of the candidates", () => {
    expect(pickRecordingMimeType(() => false)).toBe("");
  });

  it("keeps looking when a browser throws instead of answering", () => {
    expect(pickRecordingMimeType((type) => {
      if (type.includes("webm")) throw new Error("not a type I know");
      return type === "audio/mp4";
    })).toBe("audio/mp4");
  });

  it("offers WebM before the others, since that is the box's own browser", () => {
    expect(RECORDING_MIME_CANDIDATES[0]).toContain("webm");
  });
});

describe("recordingFileName", () => {
  it("matches the extension to the container the proxy will sniff", () => {
    expect(recordingFileName("audio/webm;codecs=opus")).toBe("recording.webm");
    expect(recordingFileName("audio/mp4")).toBe("recording.mp4");
    expect(recordingFileName("audio/ogg;codecs=opus")).toBe("recording.ogg");
  });

  it("defaults to webm when the browser named no type", () => {
    expect(recordingFileName("")).toBe("recording.webm");
  });
});

describe("classifyCaptureError", () => {
  it("calls a refused permission a permission problem", () => {
    // The user's next step is the browser's site settings.
    const err = new Error("denied");
    err.name = "NotAllowedError";
    expect(classifyCaptureError(err)).toBe("permission");
  });

  it("treats an insecure-context refusal as a permission problem too", () => {
    const err = new Error("insecure");
    err.name = "SecurityError";
    expect(classifyCaptureError(err)).toBe("permission");
  });

  it("calls a missing device unsupported", () => {
    // Different advice entirely: plug a microphone in.
    const err = new Error("no device");
    err.name = "NotFoundError";
    expect(classifyCaptureError(err)).toBe("unsupported");
  });

  it("does not throw on something that is not an Error", () => {
    expect(classifyCaptureError("nope")).toBe("unsupported");
  });
});

describe("formatRecordingClock", () => {
  it("counts seconds, then minutes", () => {
    expect(formatRecordingClock(0)).toBe("0:00");
    expect(formatRecordingClock(4_200)).toBe("0:04");
    expect(formatRecordingClock(65_000)).toBe("1:05");
    expect(formatRecordingClock(600_000)).toBe("10:00");
  });

  it("never renders a negative clock from a jumped system time", () => {
    expect(formatRecordingClock(-5_000)).toBe("0:00");
  });
});

describe("MAX_RECORDING_MS", () => {
  it("cuts a capture off at ten minutes", () => {
    // Pinned to the number, because the tests that exercise the deadline
    // import this constant and would stay green at any value at all — a zero
    // would end every capture the instant it started and none of them would
    // notice. The value is a compromise between two failures: ten minutes of
    // Opus at the bitrate MediaRecorder picks is around a tenth of the route's
    // 25 MB ceiling, far enough under it that no browser's default can upload
    // its way into a 413, and long enough that no dictation a person actually
    // speaks gets cut off mid-sentence.
    expect(MAX_RECORDING_MS).toBe(10 * 60 * 1000);
  });
});

describe("classifyCaptureAvailability", () => {
  // TASK-470. `http://<ip>/` and `http://clawbox.local/` — the ordinary way a
  // customer reaches their box on the LAN — are not secure contexts, so the
  // browser deletes `navigator.mediaDevices` outright. Telling that owner
  // "this browser cannot record audio" sends them to check a browser that is
  // working perfectly, and no permission they grant can ever help.
  it("blames the insecure origin when the capture API is missing there", () => {
    expect(classifyCaptureAvailability({
      secureContext: false,
      hasMediaDevices: false,
      hasMediaRecorder: true,
    })).toBe("insecure");
  });

  it("still blames the browser when a SECURE origin has no capture API", () => {
    // Same missing API, different cause: on https or localhost the origin is
    // not the problem, so the old message is the honest one.
    expect(classifyCaptureAvailability({
      secureContext: true,
      hasMediaDevices: false,
      hasMediaRecorder: true,
    })).toBe("unsupported");
  });

  it("reports unsupported when MediaRecorder is missing on a secure origin", () => {
    expect(classifyCaptureAvailability({
      secureContext: true,
      hasMediaDevices: true,
      hasMediaRecorder: false,
    })).toBe("unsupported");
  });

  it("allows capture when the browser has both halves", () => {
    expect(classifyCaptureAvailability({
      secureContext: true,
      hasMediaDevices: true,
      hasMediaRecorder: true,
    })).toBe("ok");
  });

  it("does not refuse a working insecure-origin browser it cannot explain", () => {
    // Belt and braces: if a browser ever DID expose capture on an insecure
    // origin, the availability check must not be what takes it away.
    expect(classifyCaptureAvailability({
      secureContext: false,
      hasMediaDevices: true,
      hasMediaRecorder: true,
    })).toBe("ok");
  });
});

describe("createSpeechWatch", () => {
  /** Feeds [level, ms] stretches at the chat's own pace; answers the verdict that ended it and when. */
  function run(stretches: [number, number][], every = LEVEL_EVERY_MS) {
    const watch = createSpeechWatch();
    let at = 0;
    for (const [level, ms] of stretches) {
      for (const end = at + ms; at < end; at += every) {
        const verdict = watch(level, at);
        if (verdict !== "listening") return { verdict, at };
      }
    }
    return null;
  }

  it("sends once the quiet after speech has lasted, counted from the last word", () => {
    expect(run([[0.001, 500], [0.1, 1000], [0.001, 1500], [0.1, 1000], [0.001, 5000]]))
      .toEqual({ verdict: "send", at: 4000 - LEVEL_EVERY_MS + SEND_AFTER_QUIET_MS });
  });

  it("hears a word that was already being said when it started", () => {
    expect(run([[0.1, 400], [0.001, 5000]])?.verdict).toBe("send");
  });

  it("gives up without a word: silence, a steady hum, a knock", () => {
    for (const room of [[[0.0005, 20_000]], [[0.03, 20_000]], [[0.001, 3000], [0.3, 100], [0.001, 20_000]]] as [number, number][][]) {
      expect(run(room)).toEqual({ verdict: "noSpeech", at: NO_SPEECH_MS });
    }
  });

  // Loudness as Chrome delivered it with its noise suppression on: the noise
  // comes through at first and fades over the first second or two.
  const FAN = [0.0002, 0.0134, 0.0126, 0.0118, 0.0107, 0.0089, 0.0083, 0.0084, 0.0091, 0.008, 0.0071, 0.0077, 0.0079, 0.0065, 0.0071, 0.006, 0.0065, 0.0086, 0.0065, 0.0066, 0.0059, 0.0066, 0.0066, 0.0065, 0.0064, 0.0065, 0.0071, 0.0069, 0.007, 0.006];
  const LOUD_FAN = [0.0006, 0.0385, 0.0549, 0.041, 0.0339, 0.0325, 0.0349, 0.028, 0.0296, 0.0282, 0.0242, 0.0251, 0.0245, 0.0248, 0.0237, 0.0226, 0.0208, 0.0207, 0.0186, 0.0178, 0.0214, 0.0167, 0.0153, 0.0144, 0.0157, 0.0151, 0.0151, 0.015, 0.0129, 0.012, 0.0145, 0.0115, 0.0124, 0.0105, 0.0114, 0.0099, 0.0106, 0.0094, 0.0095, 0.01, 0.0089, 0.0068, 0.0072, 0.0078, 0.0083, 0.0067, 0.0061, 0.0063, 0.0065, 0.0057];
  // Its first burst, then a dip: as steep as a word's end.
  const BURST = [0, 0, 0, 0, 0.0428, 0.032, 0.0289, 0.0099, 0.0127, 0.0202, 0.0153, 0.0143, 0.0184, 0.0126, 0.01, 0.0103, 0.0082, 0.0064, 0.0071, 0.0085, 0.0066, 0.0064, 0.0063, 0.006];
  const WORD_OVER_FAN = [0.0246, 0.0596, 0.0407, 0.089, 0.0972, 0.0529, 0.0143, 0.009, 0.0138, 0.0128, 0.0067, 0.0072, 0.0074, 0.0063, 0.007, 0.0058, 0.006, 0.0076, 0.0054, 0.0056, 0.0052, 0.0051, 0.005, 0.0044, 0.0046, 0.0046, 0.0048, 0.0046, 0.0045, 0.0039];
  const each = (levels: number[]) => levels.map((level): [number, number] => [level, LEVEL_EVERY_MS]);

  it("takes a fan the browser is still learning to suppress for no word", () => {
    for (const room of [
      [...each(FAN), [0.006, 20_000]],
      [...each(LOUD_FAN), [0.006, 20_000]],
      [...each(BURST), [0.006, 20_000]],
      // A microphone that delivers nothing for its first moments.
      [[0, 700], ...each(FAN), [0.006, 20_000]],
    ] as [number, number][][]) {
      expect(run(room)).toEqual({ verdict: "noSpeech", at: NO_SPEECH_MS });
    }
  });

  it("hears the first word said right at the press, over that fan too", () => {
    const heard = run([...each(WORD_OVER_FAN), [0.006, 20_000]]);
    expect(heard?.verdict).toBe("send");
    expect(heard!.at).toBeLessThan(3000);
  });

  it("listens on while someone talks longer than it looks back, and ends after the last word", () => {
    for (const room of [0.001, 0.02]) {
      expect(run([[room, 1000], [0.12, 20_000], [room, 5000]]))
        .toEqual({ verdict: "send", at: 21_000 - LEVEL_EVERY_MS + SEND_AFTER_QUIET_MS });
    }
    // Louder and softer, and never quiet.
    const talk = Array.from({ length: 60 }, (_, i): [number, number] => [[0.1, 0.07, 0.12, 0.06][i % 4], 200]);
    expect(run([[0.001, 1000], ...talk, [0.001, 5000]]))
      .toEqual({ verdict: "send", at: 13_000 - LEVEL_EVERY_MS + SEND_AFTER_QUIET_MS });
  });

  it("listens on through steady talk after one loud word, wherever it falls", () => {
    for (const talk of [
      [[0.07, 7000], [0.18, 300], [0.07, 12_700]],
      [[0.07, 7000], [0.3, 1000], [0.07, 12_000]],
      [[0.18, 300], [0.07, 19_700]],
      [[0.3, 1000], [0.07, 19_000]],
      [[0.1, 8000], [0.05, 12_000]],
    ] as [number, number][][]) {
      expect(run([[0.001, 1000], ...talk])).toBeNull();
      expect(run([[0.001, 1000], ...talk, [0.001, 5000]]))
        .toEqual({ verdict: "send", at: 21_000 - LEVEL_EVERY_MS + SEND_AFTER_QUIET_MS });
    }
  });

  it("sends when a hum half as loud as the talk is left, however long the talk was", () => {
    for (const [talk, ms] of [[0.04, 1000], [0.04, 3000], [0.04, 7000], [0.04, 20_000], [0.07, 3000]]) {
      const ended = run([[0.001, 1000], [talk, ms], [0.02, 20_000]]);
      expect(ended?.verdict).toBe("send");
      // Not before the last word, and at the latest once the quiet from before is forgotten.
      expect(ended!.at).toBeGreaterThanOrEqual(1000 + ms - LEVEL_EVERY_MS + SEND_AFTER_QUIET_MS);
      expect(ended!.at).toBeLessThanOrEqual(1000 + Math.max(ms, 5000) + SEND_AFTER_QUIET_MS);
    }
  });

  it("does not take a hum that was there before the talk for more of it", () => {
    expect(run([[0.001, 1000], [0.02, 2000], [0.12, 2000], [0.02, 20_000]])?.verdict).toBe("send");
  });

  it("does not take a fan that starts while someone talks for more of it", () => {
    expect(run([[0.001, 1000], [0.1, 3000], [0.02, 20_000]])?.verdict).toBe("send");
    // Nor after a last word that was said softly.
    expect(run([[0.001, 1000], [0.1, 3000], [0.012, 300], [0.001, 500], [0.02, 20_000]])?.verdict).toBe("send");
  });

  it("hears speech over a hum, and its end", () => {
    expect(run([[0.02, 1000], [0.12, 1000], [0.02, 5000]])?.verdict).toBe("send");
  });

  it("does not end in the first moments of a word, before it can tell that it is one", () => {
    // Speech again just before the quiet has lasted, and a first word just before it gives up.
    for (const late of [LEVEL_EVERY_MS, 2 * LEVEL_EVERY_MS]) {
      const pause = SEND_AFTER_QUIET_MS - LEVEL_EVERY_MS;
      expect(run([[0.001, 500], [0.1, 1000], [0.001, pause - late + LEVEL_EVERY_MS], [0.1, 1000], [0.001, 5000]]))
        .toEqual({ verdict: "send", at: 2500 + pause - late + SEND_AFTER_QUIET_MS });
      expect(run([[0.001, NO_SPEECH_MS - late + LEVEL_EVERY_MS], [0.1, 1000], [0.001, 5000]])?.verdict).toBe("send");
    }
    // A knock there is none: it ends right after it.
    expect(run([[0.001, NO_SPEECH_MS], [0.3, 2 * LEVEL_EVERY_MS], [0.001, 5000]])).toEqual({ verdict: "noSpeech", at: NO_SPEECH_MS + 2 * LEVEL_EVERY_MS });
  });

  it("takes readings it missed for neither silence nor a pause", () => {
    expect(run([[0.001, 60_000]], 1000)).toBeNull();
  });
});
