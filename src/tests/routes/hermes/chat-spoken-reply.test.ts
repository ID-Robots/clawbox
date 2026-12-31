import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { EventEmitter } from "events";
import fs from "fs";
import fsp from "fs/promises";
import os from "os";
import path from "path";

/**
 * A Hermes reply gets spoken, the way an OpenClaw one already is.
 *
 * On OpenClaw the GATEWAY speaks the finished reply and pushes a second
 * message carrying the audio as an attachment part; the chat folds the two
 * together and renders one bubble with a player. Hermes has a voice of its own
 * — `POST /api/audio/speak`, which resolves the same `tts.provider` the Voice
 * tab writes — but it never speaks a reply unbidden, so nothing was ever asked
 * and a Hermes box answered in silence however well its voice was configured.
 *
 * The route asks now, and announces the clip as a `MEDIA:` line: exactly what
 * it already does for a picture the agent drew, which means `splitAssistantMedia`
 * lifts it into the same `audio` array the gateway's attachment produces and
 * the renderer needed no edition of its own. These tests pin that shape, and
 * the two ways it must fail soft.
 */

const spawned: Array<{ bin: string; args: string[] }> = [];
let stderrBanner = "session_id: 20260810_221825_609d1e";
let stdoutReply = "The lantern is green.";

vi.mock("child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("child_process")>()),
  spawn: (bin: string, args: string[]) => {
    spawned.push({ bin, args });
    const child = new EventEmitter() as EventEmitter & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      if (stdoutReply) child.stdout.emit("data", Buffer.from(stdoutReply));
      if (stderrBanner) child.stderr.emit("data", Buffer.from(stderrBanner));
      child.emit("close", 0);
    }, 0);
    return child;
  },
}));

vi.mock("@/lib/hermes-model-options", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-model-options")>()),
  getModelOptions: async () => {
    throw new Error("catalogue unavailable");
  },
}));

vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => "hermes" as const,
  HERMES_BIN: "/home/clawbox/.local/bin/hermes",
}));

/** What `hermes config get` answers — this is what decides whether we speak. */
let hermesConfig: Record<string, string> = {};
vi.mock("@/lib/hermes-config-cache", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-config-cache")>()),
  hermesConfigGetMany: async (keys: string[]) =>
    Object.fromEntries(keys.map((k) => [k, hermesConfig[k] ?? ""])),
  hermesConfigGet: async (k: string) => hermesConfig[k] ?? "",
}));

/**
 * Kokoro on the disk. The capability asks it through `hasLocalTtsEngine` — the
 * one place the stamp-AND-unit rule lives, and the same one the Voice tab's
 * own row is built from — so a box whose engine never installed promises no
 * player. Installed by default here; one case below takes it away.
 */
let ttsInstalled = true;
vi.mock("@/lib/local-models", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/local-models")>()),
  hasLocalTtsEngine: async () => ttsInstalled,
}));

/** A trial ClawBox (TASK-3380): `/etc/clawbox/trial.env` on the disk. */
let trialBox = false;
vi.mock("@/lib/trial", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/trial")>()),
  isTrialBox: async () => trialBox,
}));

/** Hermes' own speak endpoint. */
let speakCalls: Array<{ path: string; body: unknown }> = [];
let speakReply: () => Response = () => new Response("", { status: 500 });
vi.mock("@/lib/hermes-dashboard-auth", () => ({
  dashboardFetch: async (apiPath: string, init?: RequestInit) => {
    speakCalls.push({ path: apiPath, body: init?.body ? JSON.parse(String(init.body)) : null });
    return speakReply();
  },
  HERMES_DASHBOARD_UNIT: "clawbox-hermes-dashboard.service",
  DASHBOARD_WS_ORIGIN: "ws://127.0.0.2:9119",
}));

let restoreEnv: () => void = () => {};
let root: string;
let ttsScript: string;

/** A clip big enough to be audio rather than a bare container header. */
const WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4096, 1)]);

function spokenOk(): Response {
  return new Response(
    JSON.stringify({
      ok: true,
      mime_type: "audio/wav",
      data_url: `data:audio/wav;base64,${WAV.toString("base64")}`,
      provider: "clawbox-local",
    }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

async function post(body: Record<string, unknown>) {
  vi.resetModules();
  const { POST } = await import("@/app/setup-api/hermes/chat/route");
  return POST(
    new Request("http://localhost/setup-api/hermes/chat", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );
}

const transcript = () =>
  fs
    .readFileSync(path.join(root, "data", "chat-transcripts", "desktop.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

beforeEach(() => {
  spawned.length = 0;
  speakCalls = [];
  speakReply = spokenOk;
  ttsInstalled = true;
  trialBox = false;
  stdoutReply = "The lantern is green.";
  stderrBanner = "session_id: 20260810_221825_609d1e";
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-hermesspeak-"));
  restoreEnv = saveEnv("CLAWBOX_ROOT", "HOME", "OPENCLAW_HOME");
  process.env.CLAWBOX_ROOT = root;
  process.env.HOME = root;
  fs.mkdirSync(path.join(root, "data", "chat-media"), { recursive: true });
  // The owner's switch is ON for every test here unless one says otherwise:
  // spoken replies are OFF by default (2026-09-15), and a reply that goes
  // unspoken because nobody asked would let the voice-broken cases below pass
  // for the wrong reason.
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ voice_auto_reply: true }));
  // A box whose on-device voice is registered and selected. The command names
  // a REAL file: the capability checks the script is on disk, not merely that
  // the config names one — the same third condition the Voice tab applies.
  ttsScript = path.join(root, "clawbox-tts.sh");
  fs.writeFileSync(ttsScript, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  hermesConfig = {
    "tts.provider": "clawbox-local",
    "tts.providers.clawbox-local.type": "command",
    "tts.providers.clawbox-local.command": `${ttsScript} --text-file={input_path} -- {output_path}`,
  };
});

afterEach(() => {
  restoreEnv();
  fs.rmSync(root, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe("a Hermes reply on a box with a voice", () => {
  it("is spoken through Hermes' own endpoint", async () => {
    const res = await post({ message: "what colour" });
    expect(res.status).toBe(200);

    // Hermes' own speak API — not a chain of our own, and not the openclaw CLI.
    expect(speakCalls.map((c) => c.path)).toContain("/api/audio/speak");
    // The words, never the MEDIA: machinery around them.
    expect((speakCalls[0].body as { text: string }).text).toBe("The lantern is green.");
  });

  it("speaks the words, never the EMAIL: id — the same rule MEDIA: already gets", async () => {
    // The caption is what gets spoken, and on THIS edition ClawBox builds the
    // audio itself rather than the gateway doing it. A caption that still
    // carried its `EMAIL:` lines had the box read "EMAIL four four seven one"
    // aloud after the summary — the directive is machinery, exactly as the
    // MEDIA: line twelve lines above it is, and the rule was applied to one
    // and not the other.
    stdoutReply = "Jane sent the Wednesday plan.\nEMAIL:4471";

    const res = await post({ message: "read my last email" });
    expect(res.status).toBe(200);

    expect((speakCalls[0].body as { text: string }).text).toBe("Jane sent the Wednesday plan.");
    expect((speakCalls[0].body as { text: string }).text).not.toMatch(/EMAIL/);
    expect((speakCalls[0].body as { text: string }).text).not.toMatch(/\b4471\b/);

    // And the transcript still KEEPS the directive: the bubble's card is made
    // from it. Only the spoken copy loses it.
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.text).toContain("EMAIL:4471");
  });

  it("hands the chat a playable clip on the reply", async () => {
    await post({ message: "what colour" });

    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    // The same `audio` array an OpenClaw attachment part produces, so one
    // renderer serves both editions.
    expect(assistant.audio).toHaveLength(1);
    expect(assistant.audio[0]).toMatch(/^\/setup-api\/chat\/media\?path=/);
    // And the caption is still the caption — the directive never reaches it.
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.text).not.toMatch(/MEDIA:/);
  });

  it("writes the clip where the media route will serve it from", async () => {
    await post({ message: "what colour" });

    const dir = path.join(root, "data", "chat-media", "chat-spoken");
    const files = fs.readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/\.wav$/);
    expect(fs.statSync(path.join(dir, files[0])).size).toBe(WAV.byteLength);
  });
});

describe("the owner's spoken-replies switch, on a Hermes box", () => {
  /** Write the config store the way the switch's own writer leaves it. */
  function setSwitch(enabled: boolean) {
    fs.writeFileSync(
      path.join(root, "data", "config.json"),
      JSON.stringify({ voice_auto_reply: enabled }),
    );
  }

  it("says nothing while the switch is off", async () => {
    // THE FALSE CLAIM this exists to stop. `voice_auto_reply` is the one
    // spoken-replies switch — Settings -> Voice writes it, and since TASK-782
    // so does the chat composer's own toggle, whose words are "Replies will
    // not be spoken." On OpenClaw that is true because the same write puts the
    // gateway's `tts.auto` to `off`; on THIS edition ClawBox makes the clip
    // itself, right here, and asked only whether the box CAN speak — so every
    // reply came back with a player however firmly the owner had said no.
    setSwitch(false);
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    expect(speakCalls.map((c) => c.path)).not.toContain("/api/audio/speak");
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    // The answer is untouched: switching the voice off is not switching the
    // chat off.
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });

  it("says nothing on a box that was never asked — the switch is off by default", async () => {
    // No `voice_auto_reply` in the store at all (the owner's ruling,
    // 2026-09-15): the box speaks nothing until the owner turns it on.
    fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({}));
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    expect(speakCalls.map((c) => c.path)).not.toContain("/api/audio/speak");
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });

  it("speaks again when the switch is on", async () => {
    // The other half, so "says nothing" cannot pass by breaking the voice.
    setSwitch(true);
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    expect(speakCalls.map((c) => c.path)).toContain("/api/audio/speak");
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.audio).toHaveLength(1);
  });
});

describe("a Hermes reply in a voice call", () => {
  it("comes back as text alone with the switch on: the call speaks it itself", async () => {
    const res = await post({ message: "what colour", callerSpeaks: true });

    expect(res.status).toBe(200);
    expect(speakCalls.map((c) => c.path)).not.toContain("/api/audio/speak");
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });

  it("knows it was said in an open call and what closes one; the chat keeps only the words said", async () => {
    const prompt = () => spawned.at(-1)!.args[spawned.at(-1)!.args.indexOf("-q") + 1];
    await post({ message: "you may disconnect us", callerSpeaks: true });
    expect(prompt()).toMatch(/^\[Said aloud .*call_end.*\]\n\nyou may disconnect us$/);
    expect(transcript().filter((m) => m.role === "user").pop().text).toBe("you may disconnect us");
    await post({ message: "and now?", callerSpeaks: true, rangAbout: "The backup has failed." });
    expect(prompt()).toMatch(/^\[Said aloud .*\]\n\n\[You rang the owner.*"The backup has failed\."\. Asked what the call is about, answer from that line at once.*\]\n\nand now\?$/);
    // A screen shared in the call (TASK-4113), and how it is seen.
    await post({ message: "what is this?", callerSpeaks: true, sharesScreen: true });
    expect(prompt()).toMatch(/^\[Said aloud .*\]\n\n\[.*call_screen.*no longer want it seen, end the sharing.*\]\n\nwhat is this\?$/);
    expect(transcript().filter((m) => m.role === "user").pop().text).toBe("what is this?");
    await post({ message: "you may disconnect us" });
    expect(prompt()).toBe("you may disconnect us");
  });
});

describe("a Hermes reply on a trial ClawBox (TASK-3380)", () => {
  it("comes back as text alone with the switch on: no clip, and no call to the voice", async () => {
    // The route cannot tell a typed question from a spoken one, and on a
    // trial box a typed question gets a typed answer. The chat asks for a
    // SPOKEN question's clip itself, as it does on OpenClaw.
    trialBox = true;
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    expect(speakCalls.map((c) => c.path)).not.toContain("/api/audio/speak");
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });
});

describe("a Hermes reply that cannot be spoken", () => {
  it("still answers, silently, when the voice refuses", async () => {
    // FALSE FAILURE is the risk here: losing the answer because the voice was
    // busy would be a far worse trade than losing the audio.
    speakReply = () => new Response("nope", { status: 503 });
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });

  it("never claims a clip the endpoint did not actually send", async () => {
    // FALSE SUCCESS: `ok: true` carrying a container header and nothing else.
    speakReply = () =>
      new Response(
        JSON.stringify({ ok: true, mime_type: "audio/wav", data_url: "data:audio/wav;base64,UklGRg==" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    await post({ message: "what colour" });

    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.audio).toBeUndefined();
  });
});

describe("a speak endpoint that answers with far too much", () => {
  it("refuses the body instead of buffering it into the box's memory", async () => {
    // Neither the character cap on the reply nor the abort deadline limits a
    // peer that returns a huge body quickly, and this path runs on EVERY
    // reply. `res.json()` would buffer all of it on a Jetson.
    const huge = "A".repeat(20 * 1024 * 1024);
    speakReply = () =>
      new Response(
        JSON.stringify({ ok: true, mime_type: "audio/wav", data_url: `data:audio/wav;base64,${huge}` }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    // The reply still lands; only the oversized clip is dropped.
    expect(assistant.text).toBe("The lantern is green.");
    expect(assistant.audio).toBeUndefined();
  });
});

describe("a Hermes box whose voice script is gone", () => {
  it("promises no player when the command the config names is not on disk", () => {
    // The panel's third condition: `providerConfigured && commandPresent &&
    // engineInstalled`. A box whose clawbox-tts.sh went missing while the
    // Kokoro stamp and unit remain would otherwise have the chat promising a
    // player while the Voice tab said the box is not wired to use its voice.
    fs.rmSync(ttsScript, { force: true });
    return post({ message: "what colour" }).then(async (res) => {
      expect(res.status).toBe(200);
      expect(speakCalls).toHaveLength(0);
      const assistant = transcript().filter((m) => m.role === "assistant").pop();
      expect(assistant.audio).toBeUndefined();
    });
  });
});

describe("a Hermes box whose Kokoro never installed", () => {
  it("promises no player, matching what the Voice tab says about the same box", () => {
    // install.sh registers and SELECTS clawbox-local regardless of Kokoro's
    // own verdict, and a board that declines the engine is a documented,
    // non-fatal state. Asking the config alone said yes on exactly that box:
    // the chat promised a player and every turn produced nothing, while the
    // Voice tab read the same box as not installed.
    ttsInstalled = false;
    return post({ message: "what colour" }).then(async (res) => {
      expect(res.status).toBe(200);
      expect(speakCalls).toHaveLength(0);
      const assistant = transcript().filter((m) => m.role === "assistant").pop();
      expect(assistant.audio).toBeUndefined();
    });
  });
});

describe("a clip directory whose mode cannot be enforced", () => {
  it("drops the clip rather than writing into a directory it could not lock down", () => {
    // `mkdir` does not re-mode a directory that already exists, so this chmod
    // is the only thing between a tree created earlier at the umask default
    // and a listing of the timing, count and size of every reply the box
    // spoke. Swallowing its failure and writing anyway was the hole; a silent
    // reply is the right trade against it.
    const chmod = vi.spyOn(fsp, "chmod").mockRejectedValue(new Error("EPERM"));
    return post({ message: "what colour" }).then(async (res) => {
      expect(res.status).toBe(200);
      const assistant = transcript().filter((m) => m.role === "assistant").pop();
      expect(assistant.text).toBe("The lantern is green.");
      expect(assistant.audio).toBeUndefined();
      chmod.mockRestore();
    });
  });
});

describe("a turn of a call whose conversation was cleared since", () => {
  it("is refused: nothing is asked of the agent, and no transcript comes back", async () => {
    const store = await import("@/lib/harness/transcript-store");
    const clears = store.transcriptClears("desktop");
    expect((await post({ message: "what colour", callerSpeaks: true, clears })).status).toBe(200);
    const asked = spawned.length;
    await (await import("@/lib/harness/transcript-store")).clearTranscript("desktop");

    const late = await post({ message: "said before the restart", callerSpeaks: true, clears });
    expect(late.status).toBe(409);
    expect((await late.json()).code).toBe("conversation_cleared");
    expect(spawned).toHaveLength(asked);
    expect(fs.existsSync(path.join(root, "data", "chat-transcripts", "desktop.jsonl"))).toBe(false);
    // A typed message names no number and goes to the fresh conversation.
    expect((await post({ message: "typed after it" })).status).toBe(200);
  });

  it("is stopped when the clearing comes just as it is let in, and leaves no line behind", async () => {
    const { transcriptClears } = await import("@/lib/harness/transcript-store");
    const { hasLiveTurn } = await import("@/lib/harness/hermes-live-turn");
    const late = post({ message: "said during the restart", callerSpeaks: true, clears: transcriptClears("desktop") });
    // After `post` has reset the modules: this test's own transcript folder.
    const { clearTranscript } = await import("@/lib/harness/transcript-store");
    await vi.waitFor(() => expect(hasLiveTurn("desktop")).toBe(true), { interval: 1, timeout: 10_000 });
    await clearTranscript("desktop");
    expect((await late).status).toBe(499);
    expect(fs.existsSync(path.join(root, "data", "chat-transcripts", "desktop.jsonl"))).toBe(false);
  });

  it("is never a command to clear it, whatever the words look like", async () => {
    const { transcriptClears } = await import("@/lib/harness/transcript-store");
    const clears = transcriptClears("desktop");
    const res = await post({ message: "/new what colour", callerSpeaks: true, clears });
    expect(await res.json()).toMatchObject({ text: "The lantern is green." });
    expect(transcriptClears("desktop")).toBe(clears);
  });
});

describe("a Hermes box with no voice configured", () => {
  it("is never asked to speak", async () => {
    // Hermes' factory `edge` is Microsoft's cloud voice, which ClawBox does not
    // offer — so this box has no voice of OURS and must not be spoken through.
    hermesConfig = { "tts.provider": "edge" };
    const res = await post({ message: "what colour" });

    expect(res.status).toBe(200);
    expect(speakCalls).toHaveLength(0);
    const assistant = transcript().filter((m) => m.role === "assistant").pop();
    expect(assistant.audio).toBeUndefined();
  });
});

describe("a Hermes box whose voice script lost its execute bit", () => {
  it("promises no player when the command the config names cannot be RUN", () => {
    // "Is the file there" is not the question Hermes asks of this path — it
    // EXECUTES it. A script that is present but not executable (a deploy that
    // copied the tree without modes, an archive restored with the bits
    // stripped) leaves the config, the Kokoro stamp and the unit all intact,
    // so every other condition says yes: the chat promises a player and every
    // turn produces nothing, which is the same false success the two
    // conditions above this one exist to close.
    fs.chmodSync(ttsScript, 0o644);
    return post({ message: "what colour" }).then(async (res) => {
      expect(res.status).toBe(200);
      expect(speakCalls).toHaveLength(0);
      const assistant = transcript().filter((m) => m.role === "assistant").pop();
      expect(assistant.text).toBe("The lantern is green.");
      expect(assistant.audio).toBeUndefined();
    });
  });
});
