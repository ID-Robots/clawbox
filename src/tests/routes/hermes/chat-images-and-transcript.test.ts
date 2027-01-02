import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { saveEnv } from "@/tests/helpers/env";
import { EventEmitter } from "events";
import fs from "fs";
import os from "os";
import path from "path";

/** Undo for the environment each case below rewrites. */
let restoreEnv: () => void = () => {};

/**
 * The Hermes chat turn, on the two things this branch added to it: an image can
 * ride along, and the exchange is written down where a refresh can find it.
 *
 * The argv assertions are the security-relevant half. Every path here becomes
 * an argv element for an agent that opens any readable absolute path it is
 * handed, so what the route REFUSES matters more than what it passes.
 */

const spawned: Array<{ bin: string; args: string[] }> = [];
let stderrBanner = "session_id: 20260810_221825_609d1e";
let stdoutReply = "hello back";
let exitCode = 0;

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
      child.emit("close", exitCode);
    }, 0);
    return child;
  },
}));

// The catalogue is consulted only for pairing checks; a null payload makes the
// route fall through to its static allowlist, which is the plain case here.
vi.mock("@/lib/hermes-model-options", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-model-options")>()),
  getModelOptions: async () => {
    throw new Error("catalogue unavailable");
  },
}));

let harness: "openclaw" | "hermes" = "hermes";
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness: async () => harness,
  HERMES_BIN: "/home/clawbox/.local/bin/hermes",
}));

// No cookie is the owner, as before; one case below speaks as a member of staff.
const session = vi.hoisted(() => ({
  who: vi.fn(async (): Promise<{ username: string; isOwner: boolean } | null> => null),
}));
vi.mock("@/lib/owner-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/owner-session")>()),
  personSession: session.who,
}));

// A member's turn runs only once the running dashboard has loaded the staff
// guard (src/lib/hermes-staff-profile.ts staffGuardLoaded): it has, here.
vi.mock("@/lib/hermes-plugin-set", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/hermes-plugin-set")>()),
  readLoadedHermesPlugins: async () => ["clawbox_staff_guard"],
}));

let root: string;
let mediaRoot: string;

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

const staged = (name: string) => path.join(mediaRoot, "chat-attachments", name);
// The last CHAT invocation, not merely the last spawn. The turn is no longer
// the only thing this route runs a `hermes` for — settling it also asks the
// config whether the box has a voice to speak the reply with — and a helper
// that just took the newest spawn started returning `config get` argv.
const lastArgs = () => {
  const chat = spawned.filter((s) => s.args.includes("-q"));
  return chat[chat.length - 1].args;
};

describe("POST /setup-api/hermes/chat", () => {
  beforeEach(() => {
    spawned.length = 0;
    exitCode = 0;
    stdoutReply = "hello back";
    stderrBanner = "session_id: 20260810_221825_609d1e";
    harness = "hermes";
    root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-hermeschat-"));
    restoreEnv = saveEnv("CLAWBOX_ROOT", "HOME", "OPENCLAW_HOME", "HERMES_HOME");
    process.env.CLAWBOX_ROOT = root;
    process.env.HOME = root;
    delete process.env.HERMES_HOME;
    mediaRoot = path.join(root, "data", "chat-media");
    fs.mkdirSync(path.join(mediaRoot, "chat-attachments"), { recursive: true });
    for (const name of ["one.png", "two.png", "three.png"]) {
      fs.writeFileSync(staged(name), "png");
    }
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(root, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  // ── Documents ─────────────────────────────────────────────────────────────
  //
  // 2026-10-13 smoke test: a text file could not be attached, the message went
  // out anyway, and the agent searched the disk for it. A document is now named
  // in the prompt the way the OpenClaw adapter names one, for the agent's own
  // file tools — and never on `--image`.

  it("names a staged document in the prompt, never on --image", async () => {
    fs.writeFileSync(staged("notes.txt"), "the secret word is otter");
    const res = await post({ message: "what is the secret word?", documentPaths: [staged("notes.txt")] });
    expect(res.status).toBe(200);
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    expect(prompt).toContain(`[Attached file: ${staged("notes.txt")}]`);
    expect(prompt).toContain("what is the secret word?");
    expect(args).not.toContain("--image");
    // A small text file is quoted too: the box's own small model does not
    // reliably open a path with a tool.
    expect(prompt).toContain("the secret word is otter");
    expect(prompt.indexOf("the secret word is otter")).toBeLessThan(prompt.indexOf("what is the secret word?"));
  });

  it("names a document it does not quote: too large, or not text", async () => {
    fs.writeFileSync(staged("big.txt"), "x".repeat(20 * 1024));
    fs.writeFileSync(staged("scan.pdf"), Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0x01]));
    fs.writeFileSync(staged("fake.txt"), Buffer.from([0x00, 0xff, 0xfe, 0x00]));
    await post({ message: "summarise", documentPaths: [staged("big.txt"), staged("scan.pdf"), staged("fake.txt")] });
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    for (const name of ["big.txt", "scan.pdf", "fake.txt"]) {
      expect(prompt).toContain(`[Attached file: ${staged(name)}]`);
      expect(prompt).not.toContain(`contents of ${name}`);
    }
    expect(prompt).not.toContain("xxxxxxxxxx");
    expect(prompt).toContain("Open the file at that path");
  });

  it("refuses a document path outside the staging root", async () => {
    const outside = path.join(root, "secret.txt");
    fs.writeFileSync(outside, "nope");
    await post({ message: "read it", documentPaths: [outside, "../../etc/passwd"] });
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    expect(prompt).not.toContain("Attached file");
    expect(prompt).not.toContain(outside);
  });

  it("shows the document in the transcript as the composer labels it", async () => {
    fs.writeFileSync(staged("notes.txt"), "the secret word is otter");
    await post({ message: "what is the secret word?", documentPaths: [staged("notes.txt")] });
    const user = transcript().find((entry) => entry.role === "user");
    expect(user.text).toBe("📎 notes.txt\nwhat is the secret word?");
  });

  // ── Images ────────────────────────────────────────────────────────────────

  it("puts the first image on the flag the agent documents", async () => {
    // `--image IMAGE  Optional local image path to attach to a single query`,
    // verified against the checkout on the box (1091472, 2026-08-22).
    const res = await post({ message: "what is this", imagePaths: [staged("one.png")] });
    expect(res.status).toBe(200);
    const args = lastArgs();
    expect(args).toContain("--image");
    expect(args[args.indexOf("--image") + 1]).toBe(staged("one.png"));
  });

  it("sends the extra images the way the agent resolves them — as paths in the prompt", async () => {
    // `extract_image_refs()` scans the prompt for absolute picture paths that
    // exist on disk and dedupes against `--image`. One flag, then one bare path
    // per line, is exactly what that reads.
    await post({
      message: "compare these",
      imagePaths: [staged("one.png"), staged("two.png"), staged("three.png")],
    });
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    expect(args[args.indexOf("--image") + 1]).toBe(staged("one.png"));
    expect(prompt).toContain(staged("two.png"));
    expect(prompt).toContain(staged("three.png"));
    // The first is on the flag; repeating it in the prompt would be redundant.
    expect(prompt.replace("compare these", "")).not.toContain(staged("one.png"));
  });

  it("adds no image flag at all to an ordinary turn", async () => {
    await post({ message: "hello" });
    expect(lastArgs()).not.toContain("--image");
  });

  it("refuses a path that escapes the staging tree", async () => {
    // The agent opens any readable absolute path. Escaping the tree hands it
    // the provider keys as a picture to describe.
    fs.writeFileSync(path.join(root, "secret.png"), "keys");
    await post({ message: "look", imagePaths: [path.join(root, "secret.png")] });
    const args = lastArgs();
    expect(args).not.toContain("--image");
    expect(args.join(" ")).not.toContain("secret.png");
  });

  it("drops an image that is gone rather than failing the whole turn", async () => {
    // The staging tree is swept on a retention schedule, so a file can age out
    // between being attached and being sent. `hermes --image` on a missing file
    // fails the run; the message itself is still worth delivering.
    const res = await post({ message: "still send this", imagePaths: [staged("vanished.png")] });
    expect(res.status).toBe(200);
    expect(lastArgs()).not.toContain("--image");
  });

  it("does not let a duplicate path be attached twice", async () => {
    await post({ message: "x", imagePaths: [staged("one.png"), staged("one.png")] });
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    expect(prompt).toBe("x");
  });

  it("ignores non-strings in the image list", async () => {
    const res = await post({ message: "x", imagePaths: [42, null, { path: "/x.png" }] });
    expect(res.status).toBe(200);
    expect(lastArgs()).not.toContain("--image");
  });

  // ── The transcript ────────────────────────────────────────────────────────

  it("records the question before the child is spawned and the answer after", async () => {
    await post({ message: "remember 41" });
    expect(transcript()).toEqual([
      { role: "user", text: "remember 41", timestamp: expect.any(Number) },
      // With the session it ran on, so a reloaded page resumes it.
      { role: "assistant", text: "hello back", timestamp: expect.any(Number), sessionId: "20260810_221825_609d1e" },
    ]);
  });

  it("leaves an unanswered question visibly unanswered when the turn dies", async () => {
    // Write order is what bounds the split brain: a lost turn shows a question
    // with no answer, rather than vanishing or leaving an answer to nothing.
    exitCode = 1;
    stdoutReply = "";
    stderrBanner = "HTTP 401: invalid api key";
    const res = await post({ message: "who are you" });
    expect(res.status).toBe(502);
    const rows = transcript();
    expect(rows[0]).toMatchObject({ role: "user", text: "who are you" });
    expect(rows[1]).toMatchObject({ role: "system", variant: "error" });
    expect(rows[1].text).toContain("401");
  });

  it("stores the picture as a picture, not as a MEDIA: line of text", async () => {
    // Written into the agent's OWN working directory, which is where an agent
    // with no image tool puts one. It is adopted into the chat media tree, and
    // what the transcript carries is a URL the browser can fetch — never the
    // directive, and never the device path the model wrote.
    const drawn = path.join(root, "pic.png");
    fs.writeFileSync(drawn, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    stdoutReply = `here you go\n\nMEDIA:${drawn}`;
    await post({ message: "draw" });
    const [, assistant] = transcript();
    expect(assistant.text).toBe("here you go");
    expect(assistant.media).toHaveLength(1);
    expect(assistant.media[0]).toContain("/setup-api/chat/media");
    // The COPY, under a name of ours — not the path the model named.
    expect(assistant.media[0]).toContain("chat-generated");
    expect(assistant.media[0]).not.toContain("pic.png");
  });

  it("records a picture drawn in a member's chat as theirs, and one in the owner's as nobody's", async () => {
    // TASK-2435 review: on an organisation box the media route serves a member
    // only what is recorded as theirs (src/lib/chat-media-owners.ts).
    const owners = () => {
      try {
        return JSON.parse(fs.readFileSync(path.join(root, "data", "chat-media-owners.json"), "utf8")) as Record<string, string>;
      } catch {
        return {};
      }
    };
    const drawn = path.join(root, "pic.png");
    fs.writeFileSync(drawn, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    stdoutReply = `here you go\n\nMEDIA:${drawn}`;
    await post({ message: "draw" });
    expect(owners()).toEqual({});

    session.who.mockResolvedValue({ username: "alice", isOwner: false });
    try {
      fs.writeFileSync(drawn, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      const res = await post({ message: "draw", sessionKey: "desktop-user-alice" });
      expect(res.status).toBe(200);
      const recorded = Object.entries(owners());
      expect(recorded).toHaveLength(1);
      const [file, user] = recorded[0];
      expect(user).toBe("alice");
      expect(file).toContain(`${path.sep}chat-generated${path.sep}`);
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      session.who.mockResolvedValue(null);
    }
  });

  describe("a member of staff on an organisation box", () => {
    const memberTranscript = () =>
      fs
        .readFileSync(path.join(root, "data", "chat-transcripts", "desktop-user-alice.jsonl"), "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line));

    beforeEach(async () => {
      vi.resetModules();
      await (await import("@/lib/config-store")).set("org_mode", true);
      session.who.mockResolvedValue({ username: "alice", isOwner: false });
      // The member's turn runs on their own Hermes profile, which is made only
      // where the staff guard is installed and enabled (register-mcp.sh 2c).
      const guard = path.join(root, ".hermes", "plugins", "clawbox_staff_guard");
      fs.mkdirSync(guard, { recursive: true });
      fs.writeFileSync(path.join(guard, "__init__.py"), "");
      fs.writeFileSync(path.join(root, ".hermes", "config.yaml"), "plugins:\n  enabled:\n  - clawbox_staff_guard\n");
    });
    afterEach(() => {
      session.who.mockResolvedValue(null);
    });

    it("hands the agent only files of their own chat, never another person's by its path", async () => {
      fs.writeFileSync(staged("bobs-notes.txt"), "bob's salary is 1234");
      const owners = await import("@/lib/chat-media-owners");
      owners.recordMediaOwner("alice", [staged("one.png")]);
      owners.recordMediaOwner("bob", [staged("two.png"), staged("bobs-notes.txt")]);
      // three.png carries no record: the owner's.
      const res = await post({
        message: "what are these",
        sessionKey: "desktop-user-alice",
        imagePaths: [staged("two.png"), staged("one.png"), staged("three.png")],
        documentPaths: [staged("bobs-notes.txt")],
      });
      expect(res.status).toBe(200);
      const args = lastArgs();
      expect(args[0]).toBe("--profile=clawbox-staff-alice");
      expect(args[args.indexOf("--image") + 1]).toBe(fs.realpathSync(staged("one.png")));
      const all = args.join("\n");
      for (const other of ["two.png", "three.png", "bobs-notes.txt"]) expect(all).not.toContain(other);
      expect(all).not.toContain("1234");
    });

    it("adopts no picture the model merely named, so it cannot copy someone else's into their chat", async () => {
      const elsewhere = path.join(root, "pic.png");
      fs.writeFileSync(elsewhere, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
      stdoutReply = `here you go\n\nMEDIA:${elsewhere}`;
      const res = await post({ message: "draw", sessionKey: "desktop-user-alice" });
      expect(res.status).toBe(200);
      const [, assistant] = memberTranscript();
      expect(assistant.media).toBeUndefined();
      expect(fs.existsSync(path.join(root, "data", "chat-media-owners.json"))).toBe(false);
    });
  });

  it("drops the card when the picture cannot be served, and keeps the sentence", async () => {
    // The old behaviour lifted ANY absolute path the model uttered into a card,
    // with no containment check anywhere, so a file the chat cannot read became
    // a dead thumbnail over a download button that saved 21 bytes of
    // `{"error":"Not found"}` under a `.png` name. Measured on two live boxes,
    // one linked and one not, so it was never about the link.
    //
    // No card is the honest answer. The sentence is what the customer asked for
    // and it survives intact; the device path was machinery either way.
    stdoutReply = "here you go\n\nMEDIA:/home/clawbox/never-written.png";
    await post({ message: "draw" });
    const [, assistant] = transcript();
    expect(assistant.text).toBe("here you go");
    expect(assistant.media).toBeUndefined();
  });

  it("refuses to adopt a secret store dressed up as a picture", async () => {
    // Inside the browse root, so containment alone would pass it; the Files API
    // secret guard is what stops a copy of `~/.ssh` landing in a tree the
    // browser can read.
    const secret = path.join(root, ".ssh", "id_rsa.png");
    fs.mkdirSync(path.dirname(secret), { recursive: true });
    fs.writeFileSync(secret, Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"));
    stdoutReply = `here you go\n\nMEDIA:${secret}`;
    await post({ message: "draw" });
    const [, assistant] = transcript();
    expect(assistant.text).toBe("here you go");
    expect(assistant.media).toBeUndefined();
  });

  it("records the user's own words, not the switch note written for the agent", async () => {
    await post({
      message: "[System note: switched model] two",
      displayText: "two",
    });
    expect(transcript()[0].text).toBe("two");
    // The agent still gets the note — only the transcript is narrowed.
    expect(lastArgs()[lastArgs().indexOf("-q") + 1]).toContain("[System note:");
  });

  it("records the attached picture against the question that carried it", async () => {
    await post({ message: "what is this", imagePaths: [staged("one.png")] });
    const [user] = transcript();
    expect(user.media).toHaveLength(1);
    expect(user.media[0]).toContain("/setup-api/chat/media");
  });

  // ── A file sent without words (TASK-4295) ─────────────────────────────────

  const WORDLESS = "[The user attached this without any words.]";

  it("runs a turn for a picture without words, and records the picture alone", async () => {
    const res = await post({ message: "", imagePaths: [staged("one.png")] });
    expect(res.status).toBe(200);
    const args = lastArgs();
    expect(args[args.indexOf("-q") + 1]).toBe(WORDLESS);
    expect(args[args.indexOf("--image") + 1]).toBe(staged("one.png"));
    const [user, answer] = transcript();
    expect(user.text).toBe("");
    expect(user.media).toHaveLength(1);
    expect(user.media[0]).toContain("one.png");
    expect(answer.text).toBe("hello back");
  });

  it("does the same for a document, shown by its name alone", async () => {
    fs.writeFileSync(staged("notes.txt"), "the secret word is otter");
    const res = await post({ message: "  ", documentPaths: [staged("notes.txt")] });
    expect(res.status).toBe(200);
    const prompt = lastArgs()[lastArgs().indexOf("-q") + 1];
    expect(prompt).toContain("the secret word is otter");
    expect(prompt.endsWith(WORDLESS)).toBe(true);
    expect(transcript()[0].text).toBe("📎 notes.txt");
  });

  it("does the same for several files at once", async () => {
    fs.writeFileSync(staged("notes.txt"), "the secret word is otter");
    const res = await post({ imagePaths: [staged("one.png"), staged("two.png")], documentPaths: [staged("notes.txt")] });
    expect(res.status).toBe(200);
    const args = lastArgs();
    const prompt = args[args.indexOf("-q") + 1];
    expect(args[args.indexOf("--image") + 1]).toBe(staged("one.png"));
    expect(prompt).toContain(`${WORDLESS}\n\n${staged("two.png")}`);
    expect(prompt).toContain(`[Attached file: ${staged("notes.txt")}]`);
    const [user] = transcript();
    expect(user.text).toBe("📎 notes.txt");
    expect(user.media).toHaveLength(2);
  });

  it("still refuses no words with no file, or with none that can be read", async () => {
    for (const files of [{}, { imagePaths: [], documentPaths: [] }, { imagePaths: [staged("vanished.png")] }, { documentPaths: ["../../etc/passwd"] }]) {
      const res = await post({ message: "", ...files });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: "message is required" });
    }
    expect(spawned).toHaveLength(0);
    expect(fs.existsSync(path.join(root, "data", "chat-transcripts", "desktop.jsonl"))).toBe(false);
  });

  // ── The CLI's reasoning panel ─────────────────────────────────────────────
  //
  // `display.show_reasoning` defaults to true, so `chat -q … -Q` prints the
  // model's internal monologue to STDOUT above the answer, framed in a
  // box-drawing panel. The route reads that whole stream as "the reply", so
  // every bubble opened with the monologue — and once the transcript landed,
  // every stored exchange did too.
  //
  // The frame is built in `HermesCLI.chat()` as `┌─{' Reasoning '}{'─'…}┐` /
  // `└{'─'…}┘` and printed through prompt_toolkit, which (piped) drops the ANSI
  // and ends every line with CRLF. That is what these fixtures are.

  /** Every line prompt_toolkit prints ends CRLF when the output is piped. */
  const CRLF = String.fromCharCode(13, 10);
  const PANEL_TOP = `┌─ Reasoning ${"─".repeat(45)}┐`;
  const PANEL_BOTTOM = `└${"─".repeat(58)}┘`;

  it("keeps the reasoning panel out of the reply and out of the record", async () => {
    stdoutReply = [
      PANEL_TOP,
      "The user wants the number. I should just say it.",
      PANEL_BOTTOM,
      "41.",
    ].join(CRLF);

    const res = await post({ message: "what was the number?" });
    expect(res.status).toBe(200);
    expect((await res.json()).text).toBe("41.");

    const assistant = transcript().find((row) => row.role === "assistant");
    // Stripped ONCE, server-side, so the bubble and the stored record are the
    // same text. Cleaning it in the browser would have left the monologue in
    // the transcript for good.
    expect(assistant.text).toBe("41.");
    expect(assistant.text).not.toContain("Reasoning");
  });

  it("still records something when the whole reply was a panel", async () => {
    // An answer we cannot see. Showing the monologue is poor; storing an empty
    // assistant bubble is worse — it reads as the box having said nothing.
    stdoutReply = [PANEL_TOP, "Thinking, and nothing else made it out.", PANEL_BOTTOM].join(CRLF);

    const res = await post({ message: "hello" });
    expect(res.status).toBe(200);
    expect((await res.json()).text).not.toBe("");

    const assistant = transcript().find((row) => row.role === "assistant");
    expect(assistant.text).toContain("nothing else made it out");
  });
});
