import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/** /setup-api/call/wake-word: the models it hands out, and the owner's recordings. */

const box = vi.hoisted(() => ({ root: "", data: "", store: new Map<string, unknown>() }));
const owner = vi.fn();
vi.mock("@/lib/owner-session", () => ({ hasOwnerSession: (...a: unknown[]) => owner(...a) }));
vi.mock("@/lib/config-store", async () => {
  const { mkdtempSync: make } = await import("node:fs");
  const { tmpdir: tmp } = await import("node:os");
  box.root = make(`${tmp()}/wake-word-`);
  box.data = `${box.root}/data`;
  return { CONFIG_ROOT: box.root, DATA_DIR: box.data, get: async (key: string) => box.store.get(key), set: async (key: string, value: unknown) => { box.store.set(key, value); } };
});

import { DELETE, GET, PATCH, POST, PUT } from "@/app/setup-api/call/wake-word/route";
import { WAKE_FEATURES } from "@/lib/call/wake-detector";
import { WAKE_PHRASES } from "@/lib/call/wake-phrases";
import { WAKE_WORD_ENABLED_ENV, wakeWordEnabled } from "@/lib/call/wake-word-switch";
import { WAKE_MODEL_SHA256, WAKE_SAMPLE_MAX_BYTES, WAKE_SAMPLES_MAX } from "@/lib/call/wake-store";

/** What the repository holds. */
const shipped = (file = "") => join(process.cwd(), "config", "wake-word", file);
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const models = () => join(box.root, "config", "wake-word");
const root = () => join(box.data, "wake-word");
const voice = (phrase = "hey_mycroft") => join(root(), "voice", phrase);
const status = async (query = "") => (await call(GET, "GET", query)).json();
const choose = (phrase: string) => call(PATCH, "PATCH", `?phrase=${encodeURIComponent(phrase)}`);
const call = (handler: (request: Request) => Promise<Response>, method: string, query = "", body?: BodyInit, headers: Record<string, string> = {}) =>
  handler(new Request(`https://box.example/setup-api/call/wake-word${query}`, { method, body, headers: { host: "box.example", origin: "https://box.example", ...headers } }));
/** A recording as Settings sends it: made for what the box holds now, or for `voice`. */
const record = async (kind: string, pcm: BodyInit = sound(), voice?: string) =>
  call(POST, "POST", `?kind=${kind}&voice=${encodeURIComponent(voice ?? (await status()).voice)}`, pcm);
const sound = (seconds = 3) => new Uint8Array(seconds * 32_000).fill(7);
/** A training names its phrase. */
const MYCROFT = "?phrase=Hey+Mycroft";
const CHECK = { weights: Array(WAKE_FEATURES).fill(0.5), bias: -1, threshold: 0.7 };

const FILES = { mel: "melspectrogram.onnx", embedding: "speech_embedding.onnx", "Hey Mycroft": "hey_mycroft.onnx", "Hey Jarvis": "hey_jarvis.onnx", "Hey Rhasspy": "hey_rhasspy.onnx" };
/** A box as the trial script and an owner had left it, before the models came with ClawBox. */
function setUpByHand(word: string) {
  mkdirSync(join(root(), "word"), { recursive: true });
  for (const name of ["melspectrogram.onnx", "embedding_model.onnx", `word/${word}.onnx`]) writeFileSync(join(root(), name), "trial");
  mkdirSync(voice(word), { recursive: true });
  for (const name of ["phrase-1.pcm", "phrase-2.pcm", "other-3.pcm"]) writeFileSync(join(voice(word), name), name);
  writeFileSync(join(voice(word), "check.json"), JSON.stringify(CHECK));
}

beforeEach(() => {
  vi.stubEnv(WAKE_WORD_ENABLED_ENV, "1");
  owner.mockReset().mockResolvedValue(true);
  box.store.clear();
  cpSync(shipped(), models(), { recursive: true });
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(box.root, { recursive: true, force: true }); });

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
    for (const [method, handler] of [["GET", GET], ["POST", POST], ["PUT", PUT], ["PATCH", PATCH], ["DELETE", DELETE]] as const) {
      expect((await call(handler, method, "?kind=phrase&model=word&phrase=Hey+Jarvis", method === "POST" || method === "PUT" ? "x" : undefined)).status, method).toBe(404);
    }
    expect(readdirSync(voice())).toEqual(kept);
    expect(box.store.size).toBe(0);
  });
});

describe("who may", () => {
  it.each([["GET", GET], ["POST", POST], ["PUT", PUT], ["PATCH", PATCH], ["DELETE", DELETE]] as const)("%s is the owner's, from this ClawBox's own page", async (method, handler) => {
    const body = method === "POST" || method === "PUT" ? "x" : undefined;
    owner.mockResolvedValue(false);
    expect((await call(handler, method, "", body)).status).toBe(403);
    owner.mockResolvedValue(true);
    expect((await call(handler, method, "", body, { origin: "https://elsewhere.example" })).status).toBe(403);
    expect(readdirSync(box.root)).toEqual(["config"]);
  });
});

describe("the models", () => {
  it("come with ClawBox as they were cleared, with their credits, and no others", () => {
    const held = Object.fromEntries(readdirSync(shipped()).map((name) => [name, sha256(readFileSync(shipped(name)))]));
    // The box goes by this list: a file that is not on it as it is counts as damaged.
    expect({ "CREDITS.md": held["CREDITS.md"], ...WAKE_MODEL_SHA256 }).toEqual(held);
    expect(held).toEqual({
      "CREDITS.md": "c6fe6c0bc17f5e0ff19a2c6b63b85635d74b24de1db25893c4dcb268251599c3",
      "hey_jarvis.onnx": "0e025e969884bee57f1ad355dd0d1858803f147b890f0d2472489fec4a00fabf",
      "hey_mycroft.onnx": "0411e72f52914400deb23d1816f3ca567f54ef7ef2d82b31cad8872866816ecd",
      "hey_rhasspy.onnx": "1327d76deff084b6abb94b3d3e7c65d665b82c82e6c148a9bf251f0a89b76387",
      "melspectrogram.onnx": "e67e26ab4af7b0b87381a6a780ed64740ab7a390aa8e200499494cdc2bab5f7c",
      "speech_embedding.onnx": "2eccd562a5c4b291f7245071f67b9a4adfec2969551ce55337b902c023b4d1c6",
    });
  });

  it("are there for every phrase with nothing in data/wake-word", async () => {
    expect(await status()).toMatchObject({ phrase: "Hey Mycroft", version: expect.any(String), samples: [], check: null });
    for (const phrase of WAKE_PHRASES) {
      for (const [which, file] of [["mel", FILES.mel], ["embedding", FILES.embedding], ["word", FILES[phrase]]]) {
        const answer = await call(GET, "GET", `?model=${which}&phrase=${phrase}`);
        expect(sha256(new Uint8Array(await answer.arrayBuffer())), file).toBe(WAKE_MODEL_SHA256[file]);
      }
    }
    expect((await call(GET, "GET", "?model=word&phrase=Alexa")).status).toBe(400);
    expect(readdirSync(box.root)).toEqual(["config"]);
  });

  it("may be kept by the browser as the version they are, and are not mixed with another one", async () => {
    const { version } = await status();
    const cached = async () => (await call(GET, "GET", `?model=word&v=${encodeURIComponent(version)}`)).headers.get("cache-control");
    expect(await cached()).toContain("immutable");
    writeFileSync(join(models(), "hey_mycroft.onnx"), "another word");
    expect((await call(GET, "GET", `?model=mel&v=${encodeURIComponent(version)}`)).status).toBe(409);
  });

  it.each(["mel", "embedding", "Hey Mycroft"] as const)("with %s missing the box says so, and has the phrase again once it is back", async (missing) => {
    rmSync(join(models(), FILES[missing]));
    expect(await status()).toMatchObject({ phrase: "Hey Mycroft", version: null });
    copyFileSync(shipped(FILES[missing]), join(models(), FILES[missing]));
    expect((await status()).version).toEqual(expect.any(String));
  });

  it.each(["mel", "embedding", "Hey Jarvis"] as const)("with %s damaged the box says the same, whatever the file still answers, and refuses the phrase", async (which) => {
    const file = join(models(), FILES[which]);
    const query = `?model=${which === "Hey Jarvis" ? "word" : which}&phrase=Hey+Jarvis`;
    const { version } = await status("?phrase=Hey+Jarvis");
    const { size, mtime } = statSync(file);
    writeFileSync(file, readFileSync(file).fill(0, size >> 1, (size >> 1) + 65_536));
    expect(await status("?phrase=Hey+Jarvis")).toMatchObject({ phrase: "Hey Jarvis", version: null });
    expect((await call(GET, "GET", query)).status).toBe(404);
    expect((await choose("Hey Jarvis")).status).toBe(409);
    // By size and time still the one that was found whole: it is not handed out all the same.
    utimesSync(file, mtime, mtime);
    expect((await choose("Hey Jarvis")).status).toBe(409);
    expect((await call(GET, "GET", `${query}&v=${encodeURIComponent(version)}`)).status).toBe(404);
    expect(await status()).toMatchObject({ phrase: "Hey Mycroft" });
    copyFileSync(shipped(FILES[which]), file);
    expect((await choose("Hey Jarvis")).status).toBe(200);
    expect((await call(GET, "GET", query)).status).toBe(200);
  });
});

describe("the phrase", () => {
  it("is the owner's choice of the three, kept in the box's own store", async () => {
    expect(await (await choose("Hey Jarvis")).json()).toMatchObject({ phrase: "Hey Jarvis" });
    expect([...box.store]).toEqual([["call_wake_phrase", "Hey Jarvis"]]);
    expect((await status()).phrase).toBe("Hey Jarvis");
    for (const none of ["Alexa", "", "../hey_mycroft"]) expect((await choose(none)).status).toBe(400);
    expect((await status()).phrase).toBe("Hey Jarvis");
  });

  it("stays what it was when the other one's model is not on the box", async () => {
    await choose("Hey Jarvis");
    rmSync(join(models(), "hey_rhasspy.onnx"));
    expect((await choose("Hey Rhasspy")).status).toBe(409);
    expect((await status()).phrase).toBe("Hey Jarvis");
  });

  it.each([["hey_mycroft_v0.1", "Hey Mycroft"], ["hey_jarvis_v0.1", "Hey Jarvis"]])("of a box set up by hand with %s goes on, with its recordings and its training", async (word, phrase) => {
    setUpByHand(word);
    const before = readdirSync(root(), { recursive: true });
    const held = await status();
    expect(held).toMatchObject({ phrase, samples: [{ id: "phrase-1" }, { id: "phrase-2" }, { id: "other-3" }], check: CHECK });
    expect(await (await call(GET, "GET", "?sample=phrase-2")).text()).toBe("phrase-2.pcm");
    // The models are ours, not those that were put there.
    expect(sha256(new Uint8Array(await (await call(GET, "GET", "?model=mel")).arrayBuffer()))).toBe(WAKE_MODEL_SHA256[FILES.mel]);
    expect(readdirSync(root(), { recursive: true })).toEqual(before);
    expect((await (await record("phrase")).json()).samples).toHaveLength(4);
    expect(readdirSync(join(root(), "voice"))).toEqual([word]);
  });

  it("is one of ours on a box set up by hand for a phrase that is not offered, and those recordings stay", async () => {
    setUpByHand("alexa_v0.1");
    expect(await status()).toMatchObject({ phrase: "Hey Mycroft", samples: [], check: null });
    await call(DELETE, "DELETE");
    expect(readdirSync(voice("alexa_v0.1"))).toHaveLength(4);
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

    expect((await (await call(PUT, "PUT", MYCROFT, trained)).json()).check).toEqual(CHECK);
    for (const name of readdirSync(voice())) expect(statSync(join(voice(), name)).mode & 0o077).toBe(0);
    expect(statSync(voice()).mode & 0o077).toBe(0);

    expect(await (await call(DELETE, "DELETE")).json()).toMatchObject({ phrase: "Hey Mycroft", samples: [], check: null });
    expect(readdirSync(join(root(), "voice"))).toEqual([]);
    // A tab that was still learning from them comes too late.
    expect((await call(PUT, "PUT", MYCROFT, trained)).status).toBe(400);
    expect(readdirSync(join(root(), "voice"))).toEqual([]);
  });

  it("a training from deleted recordings is not saved, new recordings or not", async () => {
    const { samples } = await (await record("phrase", sound())).json();
    await call(DELETE, "DELETE");
    const { samples: anew } = await (await record("phrase", sound())).json();
    const save = (from: { id: string }[]) => call(PUT, "PUT", MYCROFT, JSON.stringify({ ...CHECK, samples: from.map((one) => one.id) }));
    expect((await save([...samples, ...anew])).status).toBe(400);
    expect((await save([])).status).toBe(400);
    expect((await call(PUT, "PUT", MYCROFT, JSON.stringify(CHECK))).status).toBe(400);
    expect(readdirSync(voice())).not.toContain("check.json");
    expect((await save(anew)).status).toBe(200);
  });

  it("a recording that began before the delete is not taken after it", async () => {
    const { voice: before } = await (await record("phrase")).json();
    expect((await record("phrase", sound(), before)).status).toBe(200);
    await call(DELETE, "DELETE");
    expect((await record("phrase", sound(), before)).status).toBe(409);
    expect((await call(POST, "POST", "?kind=phrase", sound())).status).toBe(409);
    expect(readdirSync(join(root(), "voice"))).toEqual([]);
    expect((await record("phrase")).status).toBe(200);
  });

  it("a recording goes on when those of another phrase are deleted meanwhile", async () => {
    await choose("Hey Jarvis");
    await record("phrase");
    await choose("Hey Mycroft");
    const { voice: began } = await status();
    await call(DELETE, "DELETE", "?phrase=Hey+Jarvis");
    for (let i = 1; i <= 10; i += 1) expect((await (await record("phrase", sound(1), began)).json()).samples).toHaveLength(i);
    expect((await status("?phrase=Hey+Jarvis")).samples).toEqual([]);
  });

  it("and the training are each phrase's own: another phrase begins without, and the first has them again", async () => {
    const train = async () => {
      const { phrase, samples } = await status();
      return (await call(PUT, "PUT", `?phrase=${phrase}`, JSON.stringify({ ...CHECK, samples: samples.map((one: { id: string }) => one.id) }))).status;
    };
    await record("phrase");
    await record("other");
    expect(await train()).toBe(200);
    const mycroft = await status();
    await choose("Hey Jarvis");
    expect(await status()).toMatchObject({ phrase: "Hey Jarvis", samples: [], check: null });
    await record("phrase");
    expect(readdirSync(voice("hey_jarvis"))).toHaveLength(1);
    // A recording and a training that began before the choice are still the first one's.
    const late = await (await record("phrase", sound(), mycroft.voice)).json();
    expect(late).toMatchObject({ phrase: "Hey Mycroft", check: CHECK });
    expect(late.samples).toHaveLength(3);
    expect((await status()).samples).toHaveLength(1);
    // Deleted are only those of the phrase that is asked for.
    await call(DELETE, "DELETE", "?phrase=Hey+Jarvis");
    expect((await status()).samples).toEqual([]);
    await choose("Hey Mycroft");
    expect(await status()).toMatchObject({ samples: late.samples, check: CHECK });
  });

  it("two browsers at once: every recording and every training is whole, and the limit holds", async () => {
    const answers = await Promise.all(Array.from({ length: WAKE_SAMPLES_MAX + 5 }, () => record("phrase", sound(1))));
    expect(answers.every((one) => one.status === 200)).toBe(true);
    const { samples } = await (await call(GET, "GET")).json();
    expect(samples).toHaveLength(WAKE_SAMPLES_MAX);
    const ids = samples.map((one: { id: string }) => one.id);
    const saves = await Promise.all([0.1, 0.2, 0.3].map((bias) => call(PUT, "PUT", MYCROFT, JSON.stringify({ ...CHECK, bias, samples: ids }))));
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
    for (const id of ["../../../config/wake-word/hey_mycroft", "phrase-1/../check", `${secret}/x`, "phrase-1", ""]) {
      expect((await call(GET, "GET", `?sample=${encodeURIComponent(id)}`)).status).toBe(404);
    }
    rmSync(secret, { recursive: true });
  });

  it("a training that is not one is not saved", async () => {
    expect((await call(PUT, "PUT", MYCROFT, "not json")).status).toBe(400);
    expect((await call(PUT, "PUT", MYCROFT, JSON.stringify({ ...CHECK, weights: [1] }))).status).toBe(400);
    expect((await call(PUT, "PUT", MYCROFT, "x".repeat(200_000))).status).toBe(413);
    expect((await call(PUT, "PUT", "", JSON.stringify(CHECK))).status).toBe(400);
  });
});

describe("the desktop's offer to set it up", () => {
  const offer = async () => (await status()).setup;
  const train = async (phrase: string) => {
    await choose(phrase);
    const { samples } = await (await record("phrase")).json();
    return call(PUT, "PUT", `?phrase=${encodeURIComponent(phrase)}`, JSON.stringify({ ...CHECK, samples: samples.map((one: { id: string }) => one.id) }));
  };

  it("is made until the owner dismisses it, and the box keeps that", async () => {
    expect(await offer()).toBe(true);
    await record("phrase");
    expect(await offer()).toBe(true);
    const before = await status();
    expect((await call(PATCH, "PATCH", "?setup=over")).status).toBe(200);
    expect(await status()).toEqual({ ...before, setup: false });
  });

  it("is over with a training of any phrase, deleted later or not, and not with one that is refused", async () => {
    expect((await call(PUT, "PUT", MYCROFT, JSON.stringify(CHECK))).status).toBe(400);
    expect(await offer()).toBe(true);
    expect((await train("Hey Jarvis")).status).toBe(200);
    await choose("Hey Rhasspy");
    expect(await offer()).toBe(false);
    await call(DELETE, "DELETE", "?phrase=Hey+Jarvis");
    expect(await offer()).toBe(false);
  });

  it("is not made to a box that was trained before there was one, and changes nothing there", async () => {
    setUpByHand("hey_mycroft_v0.1");
    const files = () => readdirSync(voice("hey_mycroft_v0.1")).map((name) => [name, readFileSync(join(voice("hey_mycroft_v0.1"), name), "utf8")]);
    const before = files();
    expect(await status()).toMatchObject({ setup: false, check: CHECK });
    expect(files()).toEqual(before);
    expect(box.store.size).toBe(0);
    await call(DELETE, "DELETE");
    expect(await offer()).toBe(false);
  });

  it("is the owner's to answer, from this ClawBox's own page", async () => {
    owner.mockResolvedValue(false);
    expect((await call(PATCH, "PATCH", "?setup=over")).status).toBe(403);
    owner.mockResolvedValue(true);
    expect((await call(PATCH, "PATCH", "?setup=over", undefined, { origin: "https://evil.example" })).status).toBe(403);
    expect(await offer()).toBe(true);
  });
});
