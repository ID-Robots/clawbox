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
import { WAKE_WORD_ENABLED_ENV, wakeWordEnabled } from "@/lib/call/wake-word-switch";
import { wakePhraseOf, WAKE_SAMPLE_MAX_BYTES, WAKE_SAMPLES_MAX } from "@/lib/call/wake-store";

const root = () => join(box.data, "wake-word");
const voice = () => join(root(), "voice", "hey_mycroft_v0.1");
const call = (handler: (request: Request) => Promise<Response>, method: string, query = "", body?: BodyInit, headers: Record<string, string> = {}) =>
  handler(new Request(`https://box.example/setup-api/call/wake-word${query}`, { method, body, headers: { host: "box.example", origin: "https://box.example", ...headers } }));
/** A recording as Settings sends it: made for what the box holds now, or for `voice`. */
const record = async (kind: string, pcm: BodyInit = sound(), voice?: string) =>
  call(POST, "POST", `?kind=${kind}&voice=${voice ?? (await (await call(GET, "GET")).json()).voice}`, pcm);
const sound = (seconds = 3) => new Uint8Array(seconds * 32_000).fill(7);
const CHECK = { weights: Array(WAKE_FEATURES).fill(0.5), bias: -1, threshold: 0.7 };

function install() {
  mkdirSync(join(root(), "word"), { recursive: true });
  writeFileSync(join(root(), "melspectrogram.onnx"), "mel");
  writeFileSync(join(root(), "embedding_model.onnx"), "embedding");
  writeFileSync(join(root(), "word", "hey_mycroft_v0.1.onnx"), "word");
}

beforeEach(() => { vi.stubEnv(WAKE_WORD_ENABLED_ENV, "1"); owner.mockReset().mockResolvedValue(true); install(); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(root(), { recursive: true, force: true }); });

describe("the flag", () => {
  it("is on for exactly 1", () => {
    for (const value of [undefined, "", "0", "true", "yes", "on", "2"]) expect(wakeWordEnabled({ [WAKE_WORD_ENABLED_ENV]: value }), value).toBe(false);
    expect(wakeWordEnabled({ [WAKE_WORD_ENABLED_ENV]: "1" })).toBe(true);
  });

  it("off: 404 for every method, and the recordings stay", async () => {
    expect((await record("phrase")).status).toBe(200);
    const kept = readdirSync(voice());
    expect(kept).toHaveLength(1);
    vi.stubEnv(WAKE_WORD_ENABLED_ENV, "");
    for (const [method, handler] of [["GET", GET], ["POST", POST], ["PUT", PUT], ["DELETE", DELETE]] as const) {
      expect((await call(handler, method, "?kind=phrase&model=word", method === "POST" || method === "PUT" ? "x" : undefined)).status, method).toBe(404);
    }
    expect(readdirSync(voice())).toEqual(kept);
  });
});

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

  it("may be kept by the browser as the version they are, and are not mixed with another one", async () => {
    const { version } = await (await call(GET, "GET")).json();
    const cached = async () => (await call(GET, "GET", `?model=word&v=${encodeURIComponent(version)}`)).headers.get("cache-control");
    expect(await cached()).toContain("immutable");
    writeFileSync(join(root(), "word", "hey_mycroft_v0.1.onnx"), "another word");
    expect((await call(GET, "GET", `?model=mel&v=${encodeURIComponent(version)}`)).status).toBe(409);
  });

  it.each(["melspectrogram.onnx", "embedding_model.onnx", "word"])("without %s there is no wake phrase", async (missing) => {
    rmSync(join(root(), missing), { recursive: true });
    expect((await (await call(GET, "GET")).json()).phrase).toBeNull();
  });

  it("another word file is another phrase, with no recordings of its own yet", async () => {
    await record("phrase", sound());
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
    expect((await record("phrase", sound())).status).not.toBe(200);
    expect(readdirSync(root()).sort()).toEqual(["embedding_model.onnx", "melspectrogram.onnx", "word"]);
  });
});

describe("the owner's recordings", () => {
  it("are kept for them alone, trained from, and gone with everything learned from them", async () => {
    const pcm = sound();
    const added = await (await record("phrase", pcm)).json();
    const { samples } = await (await record("other", sound(10))).json();
    const trained = JSON.stringify({ ...CHECK, samples: samples.map((one: { id: string }) => one.id) });
    expect(added.samples).toEqual([{ id: expect.stringMatching(/^phrase-\d+$/), kind: "phrase" }]);
    const back = await call(GET, "GET", `?sample=${added.samples[0].id}`);
    expect(new Uint8Array(await back.arrayBuffer())).toEqual(pcm);
    expect(back.headers.get("cache-control")).toBe("no-store");

    expect((await (await call(PUT, "PUT", "", trained)).json()).check).toEqual(CHECK);
    for (const name of readdirSync(voice())) expect(statSync(join(voice(), name)).mode & 0o077).toBe(0);
    expect(statSync(voice()).mode & 0o077).toBe(0);

    expect(await (await call(DELETE, "DELETE")).json()).toMatchObject({ phrase: "Hey Mycroft", samples: [], check: null });
    expect(readdirSync(root())).not.toContain("voice");
    // A tab that was still learning from them comes too late.
    expect((await call(PUT, "PUT", "", trained)).status).toBe(400);
    expect(readdirSync(root())).not.toContain("voice");
  });

  it("a training from deleted recordings is not saved, new recordings or not", async () => {
    const { samples } = await (await record("phrase", sound())).json();
    await call(DELETE, "DELETE");
    const { samples: anew } = await (await record("phrase", sound())).json();
    const save = (from: { id: string }[]) => call(PUT, "PUT", "", JSON.stringify({ ...CHECK, samples: from.map((one) => one.id) }));
    expect((await save([...samples, ...anew])).status).toBe(400);
    expect((await save([])).status).toBe(400);
    expect((await call(PUT, "PUT", "", JSON.stringify(CHECK))).status).toBe(400);
    expect(readdirSync(voice())).not.toContain("check.json");
    expect((await save(anew)).status).toBe(200);
  });

  it("a recording that began before the delete is not taken after it", async () => {
    const { voice: before } = await (await record("phrase")).json();
    expect((await record("phrase", sound(), before)).status).toBe(200);
    await call(DELETE, "DELETE");
    expect((await record("phrase", sound(), before)).status).toBe(409);
    expect((await call(POST, "POST", "?kind=phrase", sound())).status).toBe(409);
    expect(readdirSync(root())).not.toContain("voice");
    expect((await record("phrase")).status).toBe(200);
  });

  it("a recording made for one phrase is not taken for another", async () => {
    const { voice: before } = await (await record("phrase")).json();
    rmSync(join(root(), "word", "hey_mycroft_v0.1.onnx"));
    writeFileSync(join(root(), "word", "hey_mikey.onnx"), "word");
    expect((await record("phrase", sound(), before)).status).toBe(409);
    expect(await (await record("phrase")).json()).toMatchObject({ phrase: "Hey Mikey", samples: [{ kind: "phrase" }] });
  });

  it("two browsers at once: every recording and every training is whole, and the limit holds", async () => {
    const answers = await Promise.all(Array.from({ length: WAKE_SAMPLES_MAX + 5 }, () => record("phrase", sound(1))));
    expect(answers.every((one) => one.status === 200)).toBe(true);
    const { samples } = await (await call(GET, "GET")).json();
    expect(samples).toHaveLength(WAKE_SAMPLES_MAX);
    const ids = samples.map((one: { id: string }) => one.id);
    const saves = await Promise.all([0.1, 0.2, 0.3].map((bias) => call(PUT, "PUT", "", JSON.stringify({ ...CHECK, bias, samples: ids }))));
    expect(saves.map((one) => one.status)).toEqual([200, 200, 200]);
    expect((await (await call(GET, "GET")).json()).check.bias).toBe(0.3);
    expect(readdirSync(voice()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("are limited in length and number: the oldest makes room", async () => {
    expect((await record("phrase", new Uint8Array(WAKE_SAMPLE_MAX_BYTES + 2))).status).toBe(413);
    expect((await record("phrase", new Uint8Array(100))).status).toBe(400);
    expect((await record("phrase", new Uint8Array(40_001))).status).toBe(400);
    expect((await record("secret", sound())).status).toBe(400);
    const first = (await (await record("phrase", sound(1))).json()).samples[0].id;
    let last = { samples: [] as { id: string }[] };
    for (let i = 0; i < WAKE_SAMPLES_MAX; i += 1) last = await (await record("phrase", sound(1))).json();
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
