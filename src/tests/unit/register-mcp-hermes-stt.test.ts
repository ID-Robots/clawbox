import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync, spawnSync } from "child_process";
import fs from "fs";
import http from "http";
import type { AddressInfo } from "net";
import os from "os";
import path from "path";

import { saveEnv, testEnv } from "@/tests/helpers/env";

// Starts real processes (bash, python3, node). See test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/**
 * TASK-3994: a voice note sent to a Hermes box on Telegram, WhatsApp or Discord.
 * scripts/register-mcp.sh names the `clawbox` command provider in Hermes' own
 * `stt` config, and scripts/hermes-stt.mjs is what that provider runs.
 */

const REPO = path.resolve(__dirname, "../../..");
const have = (bin: string, args: string[]) => spawnSync(bin, args, { stdio: "ignore" }).status === 0;
const CAN_RUN = process.platform !== "win32" && have("bash", ["-c", "true"]) && have("python3", ["-c", "import yaml"]);

let home: string;
let root: string;
const config = () => path.join(home, ".hermes", "config.yaml");

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-stt-home-"));
  root = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-stt-root-"));
  for (const dir of [path.join(home, ".hermes"), path.join(root, "mcp"), path.join(root, "data"), path.join(root, "scripts")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.writeFileSync(path.join(root, "mcp", "clawbox-mcp.ts"), "// stand-in\n");
  for (const bin of ["fake-bun", "fake-hermes"]) fs.writeFileSync(path.join(home, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  fs.writeFileSync(path.join(home, "edition.env"), "CLAWBOX_EDITION=hermes\n");
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

(CAN_RUN ? describe : describe.skip)("register-mcp.sh and Hermes' speech to text", () => {
  /** One web-server start over this `stt` block; answers the block it leaves. */
  function start(stt?: unknown) {
    if (stt !== undefined) fs.writeFileSync(config(), JSON.stringify({ model: { default: "m" }, stt }));
    const r = spawnSync("bash", [path.join(REPO, "scripts", "register-mcp.sh")], {
      encoding: "utf-8",
      env: testEnv({
        PATH: process.env.PATH ?? "", HOME: home, CLAWBOX_ROOT: root, HERMES_CONFIG: config(),
        HERMES_BIN: path.join(home, "fake-hermes"), BUN_BIN: path.join(home, "fake-bun"), NODE_BIN: "/usr/bin/node",
        CLAWBOX_EDITION_FILE: path.join(home, "edition.env"),
      }),
    });
    expect(r.status, r.stderr).toBe(0);
    return JSON.parse(execFileSync("python3", ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1])).get('stt')))", config()], { encoding: "utf-8" }));
  }
  const store = (value: unknown) => fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify(value));
  const ownKey = () => fs.writeFileSync(path.join(home, ".hermes", ".env"), "# OPENAI_API_KEY=\nGROQ_API_KEY=gsk_x\n");
  const OURS = () => ({ type: "command", command: `/usr/bin/node ${root}/scripts/hermes-stt.mjs http://127.0.0.1:80 {input_path}` });

  it("points Hermes' template at the box's own route, and changes nothing at the next start", () => {
    const template = { enabled: true, local: { model: "base" }, language: "en", openai: { model: "whisper-1" } };
    const first = start(template);
    expect(first).toEqual({ ...template, provider: "clawbox", providers: { clawbox: OURS() } });
    const written = fs.statSync(config()).mtimeMs;
    expect(start()).toEqual(first);
    expect(fs.statSync(config()).mtimeMs).toBe(written);
  });

  it.each([
    ["a provider", { provider: "groq", language: "de" }],
    ["the Nous gateway", { use_gateway: true }],
    ["a speech server without a provider", { openai: { base_url: "http://127.0.0.1:9000/v1" } }],
  ])("leaves %s chosen in Hermes alone", (_label, stt) => {
    store({ clawai_token: "claw_x" });
    expect(start(stt)).toEqual(stt);
  });

  it("leaves a transcription key of the owner's working while ClawBox has no engine, and takes over once it has", () => {
    ownKey();
    expect(start({ enabled: true })).toEqual({ enabled: true });
    store({ clawai_token: "claw_x" });
    expect(start().provider).toBe("clawbox");
    store({ clawai_token: "claw_x", clawai_credential_refused_at: 1 });
    expect(start().provider).toBeUndefined();
  });

  it.each([
    [".env", "GROQ_API_KEY = gsk_x\n"],
    ["auth.json", JSON.stringify({ credential_pool: { "openai-api": [{ id: "a" }] } }, null, 2)],
  ])("finds the owner's key where Hermes does (%s)", (file, text) => {
    fs.writeFileSync(path.join(home, ".hermes", file), text);
    expect(start({ enabled: true })).toEqual({ enabled: true });
  });

  it.each(["hermes-agent/venv", "installs/ab12/environments/gen-1/venv"])("leaves a faster-whisper installed in Hermes (%s) working while ClawBox has no engine", (env) => {
    fs.mkdirSync(path.join(home, ".hermes", env, "lib/python3.14/site-packages/faster_whisper"), { recursive: true });
    expect(start({ enabled: true })).toEqual({ enabled: true });
    store({ clawai_token: "claw_x" });
    expect(start().provider).toBe("clawbox");
  });

  it("does not take a half-removed Whisper for an engine", () => {
    ownKey();
    const add = (file: string) => {
      fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
      fs.writeFileSync(path.join(home, file), "");
    };
    add(".config/systemd/user/whisper-server.service");
    expect(start({ enabled: true }).provider).toBeUndefined();
    add(".openclaw/workspace/scripts/stt-client.py");
    expect(start().provider).toBe("clawbox");
  });

  it("does not leave a cloud key to Hermes under the local-only AI lock", () => {
    ownKey();
    store({ ai_cloud_lock: true });
    expect(start({ enabled: true }).provider).toBe("clawbox");
  });

  describe("once the web server is running", () => {
    let restoreEnv: () => void;
    const stt = () => JSON.parse(execFileSync("python3", ["-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1])).get('stt')))", config()], { encoding: "utf-8" }));

    beforeEach(() => {
      const env = {
        HOME: home, CLAWBOX_ROOT: root, HERMES_CONFIG: config(), HERMES_BIN: path.join(home, "fake-hermes"), BUN_BIN: path.join(home, "fake-bun"),
        NODE_BIN: "/usr/bin/node", CLAWBOX_EDITION_FILE: path.join(home, "edition.env"),
      };
      restoreEnv = saveEnv(...Object.keys(env));
      Object.assign(process.env, env);
      fs.copyFileSync(path.join(REPO, "scripts", "register-mcp.sh"), path.join(root, "scripts", "register-mcp.sh"));
      vi.resetModules();
      ownKey();
    });
    afterEach(() => {
      restoreEnv();
      vi.restoreAllMocks();
    });

    it("applies the local-only AI lock when it is stored, both ways", async () => {
      const { writeCloudAiLock } = await import("@/lib/ai-cloud-lock");
      expect(start({ enabled: true }).provider).toBeUndefined();
      await writeCloudAiLock({ locked: true, pinned: false });
      expect(stt()).toEqual({ enabled: true, provider: "clawbox", providers: { clawbox: OURS() } });
      await writeCloudAiLock({ locked: false, pinned: false });
      expect(stt().provider).toBeUndefined();
    });

    it("keeps every other setting ClawBox saves in Hermes' config meanwhile", async () => {
      const { writeCloudAiLock } = await import("@/lib/ai-cloud-lock");
      const { patchHermesConfig, readHermesConfigValue } = await import("@/lib/hermes-config-yaml");
      start({ enabled: true });
      let stored = false;
      const lock = writeCloudAiLock({ locked: true, pinned: false }).then(() => { stored = true; });
      const keys: string[] = [];
      while (!stored) {
        keys.push(`lab.k${keys.length}`);
        await patchHermesConfig({ set: { [keys[keys.length - 1]]: "true" } });
        await new Promise((done) => setTimeout(done, 5));
      }
      await lock;
      expect(stt().provider).toBe("clawbox");
      for (const key of keys) expect(await readHermesConfigValue(key), key).toBe("true");
    });

    it("leaves the installed plugins alone", async () => {
      const { writeCloudAiLock } = await import("@/lib/ai-cloud-lock");
      const plugins = ["clawbox_email_directives", "clawbox_local_lean", "clawbox_staff_guard", "clawbox_spend_cap"];
      fs.cpSync(path.join(REPO, "scripts", "hermes-plugins"), path.join(root, "scripts", "hermes-plugins"), { recursive: true });
      fs.cpSync(path.join(REPO, "config"), path.join(root, "config"), { recursive: true });
      start({ enabled: true });
      const installed = (name: string) => path.join(home, ".hermes", "plugins", name, "plugin.yaml");
      for (const name of plugins) fs.appendFileSync(installed(name), "# the copy of the last start\n");
      await writeCloudAiLock({ locked: true, pinned: false });
      expect(stt().provider).toBe("clawbox");
      for (const name of plugins) expect(fs.readFileSync(installed(name), "utf-8"), name).toContain("# the copy of the last start");
    });

    it("goes back to the owner's key when ClawBox AI refuses the box's sign-in", async () => {
      store({ clawai_token: "claw_x" });
      expect(start({ enabled: true }).provider).toBe("clawbox");
      const { clawaiCredentialGeneration, noteClawaiCredentialRefused } = await import("@/lib/harness/credentials");
      await noteClawaiCredentialRefused(401, clawaiCredentialGeneration());
      await vi.waitFor(() => expect(stt().provider).toBeUndefined(), { timeout: 15_000 });
    });

    it("applies an engine that was installed or linked", async () => {
      const { reconcileChannelAudio } = await import("@/lib/stt-channel");
      expect(start({ enabled: true }).provider).toBeUndefined();
      store({ clawai_token: "claw_x" });
      await reconcileChannelAudio({ trigger: "whisper-install" });
      expect(stt().provider).toBe("clawbox");
    });

    it("never replaces a provider the owner set in Hermes", async () => {
      const { writeCloudAiLock } = await import("@/lib/ai-cloud-lock");
      const { reconcileChannelAudio } = await import("@/lib/stt-channel");
      const own = { provider: "groq", language: "de" };
      start(own);
      await writeCloudAiLock({ locked: true, pinned: false });
      expect(stt()).toEqual(own);
      await writeCloudAiLock({ locked: false, pinned: false });
      store({ clawai_token: "claw_x" });
      await reconcileChannelAudio({ trigger: "provider" });
      expect(stt()).toEqual(own);
    });

    it("stores the lock when Hermes' config cannot be written, and says where voice notes go", async () => {
      const said = vi.spyOn(console, "error").mockImplementation(() => {});
      const { isCloudAiLocked, writeCloudAiLock } = await import("@/lib/ai-cloud-lock");
      const { reconcileChannelAudio } = await import("@/lib/stt-channel");
      fs.writeFileSync(config(), "stt: [unclosed");
      await writeCloudAiLock({ locked: true, pinned: false });
      expect(await isCloudAiLocked()).toBe(true);
      expect(said.mock.calls.flat().join("\n")).toContain("until the next web-server start a channel voice note is transcribed where it was before");
      // The Whisper install reports it: its task's own line.
      await expect(reconcileChannelAudio({ trigger: "whisper-install" })).rejects.toThrow("Hermes config");
    });
  });
});

describe("hermes-stt.mjs", () => {
  /** Runs the script against a stand-in of the transcribe route. */
  async function transcribe(status: number, answer: unknown) {
    const seen = { url: "", auth: "", body: "" };
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
        Object.assign(seen, { url: `${req.method} ${req.url}`, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("latin1") });
        res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const script = path.join(root, "scripts", "hermes-stt.mjs");
    fs.copyFileSync(path.join(REPO, "scripts", "hermes-stt.mjs"), script);
    fs.writeFileSync(path.join(root, "data", ".mcp-token"), "the-bearer\n");
    const audio = path.join(root, "voice note.ogg");
    fs.writeFileSync(audio, "OggS-bytes");
    try {
      return await new Promise<{ code: number; stdout: string; stderr: string; seen: typeof seen }>((resolve) => {
        execFile(process.execPath, [script, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, audio],
          (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, stdout, stderr, seen }));
      });
    } finally {
      server.close();
    }
  }

  it("prints what the microphone's route heard", async () => {
    const r = await transcribe(200, { ok: true, text: "Полей доматите.", engine: "cloud" });
    expect(r).toMatchObject({ code: 0, stdout: "Полей доматите.", stderr: "" });
    expect(r.seen.url).toBe("POST /setup-api/chat/transcribe");
    expect(r.seen.auth).toBe("Bearer the-bearer");
    expect(r.seen.body).toContain('name="file"; filename="voice note.ogg"');
    expect(r.seen.body).toContain("OggS-bytes");
  });

  it("fails with the route's reason, so Hermes never takes an error for the transcript", async () => {
    const r = await transcribe(409, { error: "Local-only\nAI is on.", code: "cloud_ai_locked" });
    expect(r).toMatchObject({ code: 1, stdout: "", stderr: "hermes-stt: Local-only AI is on.\n" });
  });
});
