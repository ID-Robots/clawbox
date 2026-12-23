/**
 * The owner's OpenAI access for coding runs (src/lib/coding-openai.ts), against
 * real files in a temporary box: the key in the device secret store, the
 * ChatGPT sign-in in the coding agent's own Codex home, the limit in the
 * config — and the Codex device flow, with the CLI replaced by a child that
 * prints what codex-cli 0.154.0 printed for `login --device-auth`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "events";
import { PassThrough } from "stream";
import fs from "fs";
import os from "os";
import path from "path";
import type { ChildProcess } from "child_process";
import { saveEnv } from "@/tests/helpers/env";

type Lib = typeof import("@/lib/coding-openai");

// Which runtime the box is on: the shared ChatGPT sign-in is OpenClaw's (TASK-3850).
const getActiveHarness = vi.hoisted(() => vi.fn(async () => "openclaw"));
vi.mock("@/lib/harness", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness")>()),
  getActiveHarness,
}));

/** A placeholder in the shape of an OpenAI project key — not a real credential. */
const KEY = "sk-proj-unit-test-placeholder-0123456789";

let lib: Lib;
let root: string;
let home: string;
let restore: () => void;

/** What `codex login --device-auth` prints, colours and all (captured; the code replaced). */
const DEVICE_OUTPUT = [
  "",
  "Welcome to Codex [v\u001b[90m0.154.0\u001b[0m]",
  "\u001b[90mOpenAI's command-line coding agent\u001b[0m",
  "",
  "Follow these steps to sign in with ChatGPT using device code authorization:",
  "",
  "1. Open this link in your browser and sign in to your account",
  "   \u001b[94mhttps://auth.openai.com/codex/device\u001b[0m",
  "",
  "2. Enter this one-time code \u001b[90m(expires in 15 minutes)\u001b[0m",
  "   \u001b[94mAB1C-DEFGH\u001b[0m",
  "",
].join("\n");

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  pid: undefined;
  exitCode: number | null;
  signalCode: string | null;
  kill: ReturnType<typeof vi.fn>;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as FakeChild;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.pid = undefined;
  child.exitCode = null;
  child.signalCode = null;
  child.kill = vi.fn(() => {
    child.signalCode = "SIGTERM";
    return true;
  });
  return child;
}

function installCodexBinary(): void {
  fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
  fs.writeFileSync(path.join(home, ".local", "bin", "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
}

function writeAuth(content: unknown): void {
  fs.mkdirSync(lib.codexHome(), { recursive: true });
  fs.writeFileSync(path.join(lib.codexHome(), "auth.json"), JSON.stringify(content));
}

const readConfig = () => JSON.parse(fs.readFileSync(path.join(root, "data", "config.json"), "utf8")) as Record<string, unknown>;

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT", "SESSION_SECRET", "HOME");
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-openai-")));
  home = path.join(root, "home");
  fs.mkdirSync(path.join(root, "data"), { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.writeFileSync(path.join(root, "data", ".session-secret"), "5e".repeat(32), { mode: 0o600 });
  fs.writeFileSync(path.join(root, "data", "config.json"), JSON.stringify({ clawai_token: "keep_me" }));
  process.env.CLAWBOX_ROOT = root;
  process.env.SESSION_SECRET = "ab".repeat(32);
  process.env.HOME = home;
  vi.resetModules();
  (await import("@/lib/project-secrets"))._resetSecretKeyCacheForTests();
  lib = await import("@/lib/coding-openai");
});

afterEach(() => {
  lib._resetCodexLoginForTests();
  lib._setCodexSpawnForTests(null);
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("the key's shape", () => {
  it("takes OpenAI's key shapes and nothing pasted into the wrong field", () => {
    expect(lib.looksLikeOpenAIKey(KEY)).toBe(true);
    expect(lib.looksLikeOpenAIKey("sk-svcacct-abcdefghijklmnopqrstuvwxyz")).toBe(true);
    expect(lib.looksLikeOpenAIKey("sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).toBe(false);
    expect(lib.looksLikeOpenAIKey("sk-short")).toBe(false);
    expect(lib.looksLikeOpenAIKey("sk-proj-has a space in it 0123456789")).toBe(false);
    expect(lib.looksLikeOpenAIKey("password1234567890123456")).toBe(false);
  });
});

describe("the key, in the device secret store", () => {
  it("is stored encrypted, beside the other providers' credentials and never in the config", async () => {
    await lib.setOpenAIKey(KEY);
    expect(await lib.readOpenAIKey()).toBe(KEY);
    expect(JSON.stringify(readConfig())).not.toContain(KEY);
    expect(readConfig().clawai_token).toBe("keep_me");
    expect(fs.readFileSync(path.join(root, "data", "secrets.json"), "utf8")).not.toContain(KEY);
    // A device row: outside every owner surface, so no route or MCP verb lists it.
    const secrets = await import("@/lib/project-secrets");
    expect((await secrets.listSecrets()).some((s) => s.name === "OPENAI_API_KEY")).toBe(false);
  });

  it("makes OpenAI connected by key, and its removal disconnects it", async () => {
    await lib.setOpenAIKey(KEY);
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, hasKey: true, source: "key", status: "connected" });
    await lib.clearOpenAIKey();
    expect(await lib.readOpenAIKey()).toBeNull();
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: false, hasKey: false, source: null, status: "disconnected" });
  });

  it("refuses what is not a key, and writes nothing", async () => {
    await expect(lib.setOpenAIKey("sk-ant-api03-abcdefghijklmnopqrstuvwxyz")).rejects.toThrow(/OpenAI API key/);
    expect(await lib.readOpenAIKey()).toBeNull();
  });
});

describe("the ChatGPT sign-in, in the coding agent's own Codex home", () => {
  it("lives under the box's data folder, never in ~/.codex", () => {
    expect(lib.codexHome()).toBe(path.join(root, "data", "coding-agent-codex"));
    expect(lib.codexHome().startsWith(path.join(home, ".codex"))).toBe(false);
  });

  it("is read off Codex's own auth.json there", async () => {
    expect(lib.hasCodexLogin()).toBe(false);
    writeAuth({ tokens: { access_token: "a", refresh_token: "r" } });
    expect(lib.hasCodexLogin()).toBe(true);
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, hasLogin: true, source: "chatgpt" });
    writeAuth({ tokens: null, OPENAI_API_KEY: null });
    expect(lib.hasCodexLogin()).toBe(false);
    fs.writeFileSync(path.join(lib.codexHome(), "auth.json"), "{not json");
    expect(lib.hasCodexLogin()).toBe(false);
  });

  it("is never read from the owner's own ~/.codex", async () => {
    fs.mkdirSync(path.join(home, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "a", refresh_token: "r" } }));
    expect(lib.hasCodexLogin()).toBe(false);
    expect((await lib.getOpenAIConnection()).connected).toBe(false);
  });

  it("comes second to a saved key", async () => {
    writeAuth({ tokens: { access_token: "a", refresh_token: "r" } });
    await lib.setOpenAIKey(KEY);
    expect(await lib.getOpenAIConnection()).toMatchObject({ hasKey: true, hasLogin: true, source: "key" });
  });
});

describe("the gateway's ChatGPT sign-in, shared from Settings → Providers (TASK-3850)", () => {
  /** The copy scripts/codex-auth-mirror.js writes: an access token alone, in Codex's host-held mode. */
  const SHARED = { auth_mode: "chatgptAuthTokens", OPENAI_API_KEY: null, tokens: { id_token: "shared-id", access_token: "shared-access", refresh_token: "", account_id: "acct-shared" } };
  const OWN = { OPENAI_API_KEY: null, tokens: { id_token: "own-id", access_token: "own-access", refresh_token: "own-refresh", account_id: "acct-own" } };
  const authFile = () => path.join(lib.codexHome(), "auth.json");
  const share = async (on: boolean) => (await import("@/lib/config-store")).set(lib.OPENAI_SHARED_SIGNIN_CONFIG_KEY, on);

  beforeEach(() => {
    getActiveHarness.mockReset().mockResolvedValue("openclaw");
  });

  it("comes last: a saved key first, then the Coding Agent's own ChatGPT sign-in, then the shared one", async () => {
    await share(true);
    writeAuth(SHARED);
    expect(lib.hasCodexLogin()).toBe(false);
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, hasKey: false, hasLogin: false, source: "shared" });

    writeAuth(OWN);
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, hasLogin: true, source: "chatgpt" });

    await lib.setOpenAIKey(KEY);
    expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, hasKey: true, source: "key" });
  });

  it("is not used while the share is undecided or switched off, nor on Hermes", async () => {
    writeAuth(SHARED);
    expect((await lib.getOpenAIConnection()).connected).toBe(false);
    await share(false);
    expect((await lib.getOpenAIConnection()).connected).toBe(false);
    await share(true);
    getActiveHarness.mockResolvedValue("hermes");
    expect((await lib.getOpenAIConnection()).connected).toBe(false);
  });

  it("is left alone by the card's own sign-out: no codex logout, nothing removed", async () => {
    fs.mkdirSync(path.join(home, ".local", "bin"), { recursive: true });
    fs.writeFileSync(path.join(home, ".local", "bin", "codex"), `#!/bin/sh\necho "$@" > "${home}/codex-called"\n`, { mode: 0o755 });
    writeAuth(SHARED);
    const before = fs.readFileSync(authFile(), "utf8");

    await lib.signOutCodex();

    expect(fs.readFileSync(authFile(), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(home, "codex-called"))).toBe(false);
  });

  it("is left undecided by the provider switch until the one-time adoption has answered", async () => {
    await lib.setSharedChatGPT(false, { onceDecided: true });
    await lib.setSharedChatGPT(true, { onceDecided: true });
    expect(readConfig()).not.toHaveProperty(lib.OPENAI_SHARED_SIGNIN_CONFIG_KEY);
    await share(true);
    await lib.setSharedChatGPT(false, { onceDecided: true });
    expect(readConfig()[lib.OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(false);
  });

  describe("switched off (sign-out or switch-off in Providers), through the real mirror script", () => {
    let restoreOpenclaw: () => void;
    beforeEach(() => {
      // The script, where the web server runs it from; the gateway's state in this temp HOME, never the machine's.
      restoreOpenclaw = saveEnv("OPENCLAW_HOME_DIR", "OPENCLAW_STATE_DIR");
      process.env.OPENCLAW_HOME_DIR = path.join(home, ".openclaw");
      process.env.OPENCLAW_STATE_DIR = path.join(home, ".openclaw");
      fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
      fs.copyFileSync(path.resolve(process.cwd(), "scripts/codex-auth-mirror.js"), path.join(root, "scripts", "codex-auth-mirror.js"));
    });
    afterEach(() => restoreOpenclaw());

    it("removes only the shared copy", async () => {
      await share(true);
      writeAuth(SHARED);
      await lib.setSharedChatGPT(false);
      expect(fs.existsSync(authFile())).toBe(false);
      expect(fs.readdirSync(lib.codexHome())).toEqual([]);
      expect(readConfig()[lib.OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(false);
      expect((await lib.getOpenAIConnection()).connected).toBe(false);
    });

    it("removes the shared copy even when config.json cannot store the OFF, and hands the failure to the caller", async () => {
      await share(true);
      writeAuth(SHARED);
      // A directory where the store writes its temp file: every config write fails (EISDIR).
      fs.mkdirSync(path.join(root, "data", "config.json.tmp"));

      await expect(lib.setSharedChatGPT(false)).rejects.toThrow(/EISDIR/);

      expect(fs.existsSync(authFile())).toBe(false);
      expect(readConfig()[lib.OPENAI_SHARED_SIGNIN_CONFIG_KEY]).toBe(true);
      expect((await lib.getOpenAIConnection()).connected).toBe(false);
    });

    it("removes the shared copy when config.json cannot even be read, and still leaves an own login alone", async () => {
      writeAuth(SHARED);
      fs.writeFileSync(path.join(root, "data", "config.json"), "{ not json");

      await expect(lib.setSharedChatGPT(false)).rejects.toThrow();
      expect(fs.existsSync(authFile())).toBe(false);
      expect(fs.readdirSync(lib.codexHome())).toEqual([]);

      writeAuth(OWN);
      const before = fs.readFileSync(authFile(), "utf8");
      await expect(lib.setSharedChatGPT(false)).rejects.toThrow();
      expect(fs.readFileSync(authFile(), "utf8")).toBe(before);
    });

    it("leaves the Coding Agent's own auth.json exactly as it was", async () => {
      await share(true);
      writeAuth(OWN);
      const before = fs.readFileSync(authFile(), "utf8");
      await lib.setSharedChatGPT(false);
      expect(fs.readFileSync(authFile(), "utf8")).toBe(before);
      expect(await lib.getOpenAIConnection()).toMatchObject({ connected: true, source: "chatgpt" });
    });
  });
});

describe("limited", () => {
  it("reads limited while the limit a run met is still ahead, and connected after", async () => {
    await lib.setOpenAIKey(KEY);
    const now = Date.now();
    await lib.noteOpenAILimit(now + 60_000, now);
    expect(await lib.getOpenAIConnection(now)).toMatchObject({ status: "limited", limitedUntil: now + 60_000 });
    expect(await lib.openAILimitedUntil(now)).toBe(now + 60_000);
    expect(await lib.getOpenAIConnection(now + 61_000)).toMatchObject({ status: "connected", limitedUntil: null });
  });

  it("is never limited while nothing is connected, and a new key clears it", async () => {
    const now = Date.now();
    await lib.noteOpenAILimit(now + 60_000, now);
    expect(await lib.getOpenAIConnection(now)).toMatchObject({ status: "disconnected", limitedUntil: null });
    await lib.setOpenAIKey(KEY);
    expect(await lib.openAILimitedUntil(now)).toBeNull();
  });

  it("ignores a reset time already past", async () => {
    const now = Date.now();
    await lib.noteOpenAILimit(now - 1, now);
    expect(readConfig()[lib.OPENAI_LIMITED_UNTIL_CONFIG_KEY]).toBeUndefined();
  });
});

describe("codex login --device-auth", () => {
  it("is not started without the Codex CLI, and says how to install it", async () => {
    const spawned = vi.fn();
    lib._setCodexSpawnForTests(spawned as never);
    const login = await lib.startCodexLogin();
    expect(login.status).toBe("failed");
    expect(login.error).toMatch(/install\.sh --step codex_cli/);
    expect(spawned).not.toHaveBeenCalled();
  });

  it("runs in the coding agent's Codex home and answers OpenAI's page and the code", async () => {
    installCodexBinary();
    const child = fakeChild();
    const spawned = vi.fn(() => {
      setTimeout(() => child.stdout.write(DEVICE_OUTPUT), 10);
      return child as unknown as ChildProcess;
    });
    lib._setCodexSpawnForTests(spawned);
    const login = await lib.startCodexLogin();
    expect(login).toMatchObject({ status: "pending", verificationUrl: "https://auth.openai.com/codex/device", userCode: "AB1C-DEFGH" });
    const [bin, args, opts] = spawned.mock.calls[0] as unknown as [string, string[], { env: NodeJS.ProcessEnv; detached: boolean }];
    expect(bin).toBe(path.join(home, ".local", "bin", "codex"));
    expect(args).toEqual(["login", "--device-auth"]);
    expect(opts.env.CODEX_HOME).toBe(lib.codexHome());
    expect(opts.env.NO_COLOR).toBe("1");
    expect(opts.detached).toBe(true);

    // The owner approves on OpenAI's page; Codex writes its login and exits 0.
    writeAuth({ tokens: { access_token: "a", refresh_token: "r" } });
    child.exitCode = 0;
    child.emit("exit", 0, null);
    expect(lib.readCodexLogin(login.id)).toMatchObject({ status: "approved", error: null });
    expect((await lib.getOpenAIConnection()).source).toBe("chatgpt");
  });

  it("fails, in a scrubbed sentence, when the CLI ends without a login", async () => {
    installCodexBinary();
    const child = fakeChild();
    lib._setCodexSpawnForTests(() => {
      setTimeout(() => child.stdout.write(DEVICE_OUTPUT), 10);
      return child as unknown as ChildProcess;
    });
    const login = await lib.startCodexLogin();
    child.stderr.write("Error: device code expired; token sk-proj-leakyleakyleakyleaky0000\n");
    await new Promise((r) => setTimeout(r, 10));
    child.exitCode = 1;
    child.emit("exit", 1, null);
    const after = lib.readCodexLogin(login.id)!;
    expect(after.status).toBe("failed");
    expect(after.error).not.toContain("sk-proj");
  });

  it("ends the CLI when the owner cancels, and a second start ends the first", async () => {
    installCodexBinary();
    const first = fakeChild();
    const second = fakeChild();
    const children = [first, second];
    lib._setCodexSpawnForTests(() => {
      const child = children.shift()!;
      setTimeout(() => child.stdout.write(DEVICE_OUTPUT), 10);
      return child as unknown as ChildProcess;
    });
    const a = await lib.startCodexLogin();
    const b = await lib.startCodexLogin();
    expect(first.kill).toHaveBeenCalled();
    expect(lib.readCodexLogin(a.id)).toBeNull();
    expect(lib.cancelCodexLogin(b.id)).toBe(true);
    expect(second.kill).toHaveBeenCalled();
    expect(lib.readCodexLogin(b.id)?.status).toBe("cancelled");
  });

  it("is ended by a sign-out, which also removes Codex's stored login", async () => {
    installCodexBinary();
    writeAuth({ tokens: { access_token: "a", refresh_token: "r" } });
    await lib.signOutCodex();
    expect(lib.hasCodexLogin()).toBe(false);
  });
});
