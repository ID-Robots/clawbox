import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** /setup-api/call/wake-word: the models it hands out, and the owner's recordings. */

const box = vi.hoisted(() => ({ data: "" }));
const owner = vi.fn();
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: (...a: unknown[]) => owner(...a) }));
vi.mock("@/lib/config-store", async () => {
  const { mkdtempSync: make } = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  box.data = make(`${tmp()}/wake-word-`);
  return { DATA_DIR: box.data };
});

import { DELETE, GET, POST, PUT } from "@/app/setup-api/call/wake-word/route";
import { WAKE_FEATURES } from "@/lib/call/wake-detector";
import { wakePhraseOf, WAKE_SAMPLE_MAX_BYTES, WAKE_SAMPLES_MAX } from "@/lib/call/wake-store";

const root = () => join(box.data, "wake-word");
const voice = () => join(root(), "voice", "hey_mycroft_v0.1");
const call = (handler: (request: Request) => Promise<Response>, method: string, query = "", body?: BodyInit, headers: Record<string, string> = {}) =>
  handler(new Request(`https://box.example/setup-api/call/wake-word${query}`, { method, body, headers: { host: "box.example", origin: "https://box.example", ...headers } }));
const sound = (seconds = 3) => new Uint8Array(seconds * 32_000).fill(7);
const CHECK = { weights: Array(WAKE_FEATURES).fill(0.5), bias: -1, threshold: 0.7 };

function install() {
  mkdirSync(join(root(), "word"), { recursive: true });
  writeFileSync(join(root(), "melspectrogram.onnx"), "mel");
  writeFileSync(join(root(), "embedding_model.onnx"), "embedding");
  writeFileSync(join(root(), "word", "hey_mycroft_v0.1.onnx"), "word");
}

beforeEach(() => { owner.mockReset().mockResolvedValue(true); install(); });
afterEach(() => rmSync(root(), { recursive: true, force: true }));

describe("who may", () => {
  it.each([["GET", GET], ["POST", POST], ["PUT", PUT], ["DELETE", DELETE]] as const)("%s is the owner's, from this ClawBox's own page", async (method, handler) => {
    const body = method === "POST" || method === "PUT" ? "x" : undefined;
    owner.mockResolvedValue(false);
    expect((await call(handler, method, "", body)).status).toBe(403);
    owner.mockResolvedValue(true);
    expect((await call(handler, method, "", body, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect(readdirSync(root())).not.toContain("voice");
  });
});

describe("the models", () => {
  it("name the phrase, and are handed out one by one", async () => {
    const status = await (await call(GET, "GET")).json();
    expect(status).toMatchObject({ phrase: "Hey Mycroft", samples: [], check: null });
    for (const which of ["mel", "embedding", "word"]) expect(await (await call(GET, "GET", `?model=${which}`)).text()).toBe(which);
  });

  it.each(["melspectrogram.onnx", "embedding_model.onnx", "word"])("without %s there is no wake phrase", async (missing) => {
    rmSync(join(root(), missing), { recursive: true });
    expect((await (await call(GET, "GET")).json()).phrase).toBeNull();
  });

  it("another word file is another phrase, with no recordings of its own yet", async () => {
    await call(POST, "POST", "?kind=phrase", sound());
    rmSync(join(root(), "word", "hey_mycroft_v0.1.onnx"));
    writeFileSync(join(root(), "word", "hey_mikey.onnx"), "word");
    expect(await (await call(GET, "GET")).json()).toMatchObject({ phrase: "Hey Mikey", samples: [] });
  });

  it("are named by their file", () => {
    expect(wakePhraseOf("alexa_v0.1.onnx")).toBe("Alexa");
    expect(wakePhraseOf("hey-mikey_v2.onnx")).toBe("Hey Mikey");
  });

  it("and a name that would lead out of the folder is none", async () => {
    rmSync(join(root(), "word", "hey_mycroft_v0.1.onnx"));
    for (const name of ["..onnx", "...onnx"]) writeFileSync(join(root(), "word", name), "word");
    expect((await call(POST, "POST", "?kind=phrase", sound())).status).not.toBe(200);
    expect(readdirSync(root()).sort()).toEqual(["embedding_model.onnx", "melspectrogram.onnx", "word"]);
  });
});

describe("the owner's recordings", () => {
  it("are kept for them alone, trained from, and gone with everything learned from them", async () => {
    const pcm = sound();
    const added = await (await call(POST, "POST", "?kind=phrase", pcm)).json();
    await call(POST, "POST", "?kind=other", sound(10));
    expect(added.samples).toEqual([{ id: expect.stringMatching(/^phrase-\d+$/), kind: "phrase" }]);
    const back = await call(GET, "GET", `?sample=${added.samples[0].id}`);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(pcm);
    expect(back.headers.get("cache-control")).toBe("no-store");

    expect((await (await call(PUT, "PUT", "", JSON.stringify(CHECK))).json()).check).toEqual(CHECK);
    for (const name of readdirSync(voice())) expect(statSync(join(voice(), name)).mode & 0o077).toBe(0);
    expect(statSync(voice()).mode & 0o077).toBe(0);

    expect(await (await call(DELETE, "DELETE")).json()).toMatchObject({ phrase: "Hey Mycroft", samples: [], check: null });
    expect(readdirSync(root())).not.toContain("voice");
    // A tab that was still learning from them comes too late.
    expect((await call(PUT, "PUT", "", JSON.stringify(CHECK))).status).toBe(400);
    expect(readdirSync(root())).not.toContain("voice");
  });

  it("are limited in length and number: the oldest makes room", async () => {
    expect((await call(POST, "POST", "?kind=phrase", new Uint8Array(WAKE_SAMPLE_MAX_BYTES + 2))).status).toBe(413);
    expect((await call(POST, "POST", "?kind=phrase", new Uint8Array(100))).status).toBe(400);
    expect((await call(POST, "POST", "?kind=phrase", new Uint8Array(40_001))).status).toBe(400);
    expect((await call(POST, "POST", "?kind=secret", sound())).status).toBe(400);
    const first = (await (await call(POST, "POST", "?kind=phrase", sound(1))).json()).samples[0].id;
    let last = { samples: [] as { id: string }[] };
    for (let i = 0; i < WAKE_SAMPLES_MAX; i += 1) last = await (await call(POST, "POST", "?kind=phrase", sound(1))).json();
    expect(last.samples).toHaveLength(WAKE_SAMPLES_MAX);
    expect(last.samples.map((one) => one.id)).not.toContain(first);
  });

  it("are read by an id and never by a path", async () => {
    const secret = mkdtempSync(join(tmpdir(), "wake-secret-"));
    writeFileSync(join(secret, "x.pcm"), "secret");
    for (const id of ["../../../word/hey_mycroft_v0.1", "phrase-1/../check", `${secret}/x`, "phrase-1", ""]) {
      expect((await call(GET, "GET", `?sample=${encodeURIComponent(id)}`)).status).toBe(404);
    }
    rmSync(secret, { recursive: true });
  });

  it("a training that is not one is not saved", async () => {
    expect((await call(PUT, "PUT", "", "not json")).status).toBe(400);
    expect((await call(PUT, "PUT", "", JSON.stringify({ ...CHECK, weights: [1] }))).status).toBe(400);
    expect((await call(PUT, "PUT", "", "x".repeat(200_000))).status).toBe(413);
  });
});
