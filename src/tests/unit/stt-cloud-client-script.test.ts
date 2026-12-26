import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn, spawnSync } from "child_process";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

// scripts/stt-cloud-client.py — the channel half of ClawBox AI transcription
// (TASK-3997). OpenClaw runs it as a CLI row for every voice note, reads the
// transcript from stdout, and goes on to the next row on any non-zero exit. Run
// for real here against a mock proxy on loopback: what it sends, and when it
// sends nothing.

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const SCRIPT = path.resolve(process.cwd(), "scripts/stt-cloud-client.py");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;
const TOKEN = "claw_test_secret";
const VOICE = Buffer.concat([Buffer.from("OggS"), Buffer.alloc(2048, 7)]);

let dir: string;
let server: http.Server;
let base: string;
let seen: { url?: string; auth?: string; body: string }[];
let answer: (res: http.ServerResponse) => void;

const json = (status: number, body: unknown, headers = {}) => (res: http.ServerResponse) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "stt-cloud-client-"));
  fs.writeFileSync(path.join(dir, "voice.ogg"), VOICE);
  seen = [];
  answer = json(200, { text: " гласова бележка " });
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("latin1") });
      answer(res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/ai`;
  store({});
  gateway({ deepseek: { baseUrl: base, apiKey: TOKEN } });
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(dir, { recursive: true, force: true });
});

/** The device store: an object, or raw bytes for one that cannot be read. */
function store(value: unknown): void {
  fs.writeFileSync(path.join(dir, "config.json"), typeof value === "string" ? value : JSON.stringify(value));
}

function gateway(providers: unknown, profiles: unknown = { "deepseek:default": { provider: "deepseek", mode: "api_key" } }): void {
  fs.writeFileSync(path.join(dir, "openclaw.json"), JSON.stringify({ models: { providers }, auth: { profiles } }));
}

/** Async, so the mock proxy in this same process can answer while it runs. */
function run(script = SCRIPT, file = "voice.ogg", env: Record<string, string> = {}): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("python3", ["-I", script, path.join(dir, file)], {
      env: {
        PATH: process.env.PATH ?? "",
        CLAWBOX_DEVICE_STORE: path.join(dir, "config.json"),
        OPENCLAW_CONFIG_PATH: path.join(dir, "openclaw.json"),
        NODE_ENV: "test",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    child.on("close", (status) => {
      // Whatever happened, the token is in nothing the gateway could log.
      expect(stdout + stderr).not.toContain(TOKEN);
      expect(child.spawnargs.join(" ")).not.toContain(TOKEN);
      resolve({ status: status ?? -1, stdout, stderr });
    });
  });
}

/** A failure the core reads as "try the next row": non-zero, and nothing on stdout. */
async function expectFailure(reason: RegExp, script = SCRIPT): Promise<void> {
  const r = await run(script);
  expect(r.status).toBe(1);
  expect(r.stdout).toBe("");
  expect(r.stderr).toMatch(reason);
}

describe.skipIf(!hasPython3)("stt-cloud-client.py", () => {
  it("posts the voice note with this box's token to its own proxy and prints the transcript", async () => {
    const r = await run();
    expect(r).toEqual({ status: 0, stdout: "гласова бележка\n", stderr: "" });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/api/ai/audio/transcriptions");
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
    expect(seen[0].body).toContain('name="model"\r\n\r\ngpt-4o-mini-transcribe\r\n');
    expect(seen[0].body).toContain('name="file"; filename="voice.ogg"\r\nContent-Type: audio/ogg\r\n');
  });

  it("names an Ogg voice note .ogg whatever its file is called: the proxy refuses .oga and .opus", async () => {
    for (const file of ["file_12.oga", "voice.opus", "voice"]) {
      fs.writeFileSync(path.join(dir, file), VOICE);
      expect((await run(SCRIPT, file)).status).toBe(0);
      expect(seen.at(-1)?.body).toContain('filename="voice.ogg"\r\nContent-Type: audio/ogg\r\n');
    }
    fs.writeFileSync(path.join(dir, "note.mp3"), Buffer.alloc(64, 7));
    await run(SCRIPT, "note.mp3");
    expect(seen.at(-1)?.body).toContain('filename="note.mp3"\r\nContent-Type: audio/mpeg\r\n');
  });

  it("sends nothing while the local-only AI lock is on, or its setting cannot be read", async () => {
    for (const locked of [{ ai_cloud_lock: true }, { ai_cloud_lock: "pinned" }, { local_only_mode: true }, "{ torn", "[]"]) {
      store(locked);
      await expectFailure(/local-only AI is on.*nothing was sent/);
    }
    expect(seen).toHaveLength(0);
    store({ ai_cloud_lock: false });
    expect((await run()).status).toBe(0);
  });

  it("reads a missing store as unlocked, as the web server does", async () => {
    fs.rmSync(path.join(dir, "config.json"));
    expect((await run()).status).toBe(0);
  });

  it("sends nothing without a ClawBox AI token, an owner's own DeepSeek key included", async () => {
    gateway({});
    await expectFailure(/no ClawBox AI credential; nothing was sent/);
    gateway({ deepseek: { baseUrl: base, apiKey: "sk-owner" } });
    store({ clawai_token: TOKEN });
    await expectFailure(/no ClawBox AI credential; nothing was sent/);
    expect(seen).toHaveLength(0);
  });

  it("sends nothing while openclaw.json cannot be read, a token in the store or not", async () => {
    store({ clawai_token: TOKEN });
    fs.writeFileSync(path.join(dir, "openclaw.json"), "{ torn");
    const r = await run(SCRIPT, "voice.ogg", { CLAWBOX_AI_PROXY_URL: base });
    expect(r).toMatchObject({ status: 1, stdout: "" });
    expect(r.stderr).toMatch(/openclaw.json could not be read; nothing was sent/);
    expect(seen).toHaveLength(0);
  });

  it("sends the store's token to the address the box is set to", async () => {
    gateway({});
    store({ clawai_token: TOKEN });
    expect((await run(SCRIPT, "voice.ogg", { CLAWBOX_AI_PROXY_URL: base })).status).toBe(0);
    expect(seen[0].auth).toBe(`Bearer ${TOKEN}`);
  });

  it("sends nothing for a sign-in not recorded as a key, as the microphone does", async () => {
    for (const profiles of [{}, { "deepseek:default": { provider: "deepseek", mode: "oauth" } }]) {
      gateway({ deepseek: { baseUrl: base, apiKey: TOKEN } }, profiles);
      await expectFailure(/not recorded as a key; nothing was sent/);
    }
    expect(seen).toHaveLength(0);
  });

  it("hands a loopback address to no proxy of the environment", async () => {
    const proxied: string[] = [];
    const proxy = http.createServer((req, res) => { proxied.push(req.url ?? ""); res.writeHead(502).end(); });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const http_proxy = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
    const r = await run(SCRIPT, "voice.ogg", { http_proxy });
    proxy.closeAllConnections();
    await new Promise<void>((resolve) => proxy.close(() => resolve()));
    expect(proxied).toEqual([]);
    expect(r.status).toBe(0);
  });

  it("sends nothing to another machine over plain http", async () => {
    gateway({ deepseek: { baseUrl: "http://proxy.example/api/ai", apiKey: TOKEN } });
    await expectFailure(/not https; nothing was sent/);
  });

  it("fails on a refusal, an answer that is no transcript, or a redirect, which it does not follow", async () => {
    answer = json(401, { error: { message: `bad key ${TOKEN}` } });
    await expectFailure(/HTTP 401/);
    answer = json(200, { nope: true });
    await expectFailure(/no transcript/);
    seen = [];
    answer = json(302, {}, { location: `${base}/elsewhere` });
    await expectFailure(/HTTP 302/);
    expect(seen).toHaveLength(1);
  });

  it("fails on a proxy that does not answer in time", async () => {
    // The shipped file with a short clock; everything else in it is as it ships.
    const quick = path.join(dir, "quick.py");
    const source = fs.readFileSync(SCRIPT, "utf-8");
    expect(source).toContain("TIMEOUT_S = 110 ");
    fs.writeFileSync(quick, source.replace("TIMEOUT_S = 110 ", "TIMEOUT_S = 0.3 "));
    answer = () => {};
    await expectFailure(/no transcript from ClawBox AI/, quick);
  });

  it("keeps a token that no header can carry out of its error", async () => {
    gateway({ deepseek: { baseUrl: base, apiKey: `${TOKEN}\nX: y` } });
    await expectFailure(/no transcript from ClawBox AI \(ValueError\)/);
    expect(seen).toHaveLength(0);
  });
});
