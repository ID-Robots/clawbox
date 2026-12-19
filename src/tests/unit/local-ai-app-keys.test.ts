/**
 * @vitest-environment node
 *
 * Per-app keys for the box's local AI endpoint (TASK-3509,
 * src/lib/local-ai-app-keys.ts): each app's own key, kept only as a hash,
 * counted, and revoked for good. The shared OpenClaw token is not one of them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { saveEnv } from "@/tests/helpers/env";

const SHARED_TOKEN = "f".repeat(64);

let keys: typeof import("@/lib/local-ai-app-keys");
let base: string;
let restore: () => void;

const storePath = () => path.join(base, "data", "local-ai-app-keys.json");

beforeEach(async () => {
  restore = saveEnv("CLAWBOX_ROOT", "LOCAL_AI_TOKEN");
  base = fs.mkdtempSync(path.join(os.tmpdir(), "app-keys-"));
  process.env.CLAWBOX_ROOT = base;
  process.env.LOCAL_AI_TOKEN = SHARED_TOKEN;
  vi.resetModules();
  keys = await import("@/lib/local-ai-app-keys");
});

afterEach(() => {
  restore();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("issueAppKey", () => {
  it("gives each app its own key, the same one every time, and stores only its hash", async () => {
    const key = await keys.issueAppKey("notes");
    expect(key).toMatch(/^clawbox-app-[0-9a-f]{64}$/);
    expect(await keys.issueAppKey("notes")).toBe(key);
    expect(await keys.issueAppKey("todo-list")).not.toBe(key);

    const raw = fs.readFileSync(storePath(), "utf-8");
    expect(raw).not.toContain(key!);
    const stored = JSON.parse(raw).keys.find((r: { app: string }) => r.app === "notes");
    expect(stored.keyHash).toBe(crypto.createHash("sha256").update(key!).digest("hex"));
    expect(fs.statSync(storePath()).mode & 0o777).toBe(0o600);
  });

  it("refuses an id outside the app id rule", async () => {
    await expect(keys.issueAppKey("../etc")).rejects.toThrow();
    expect(fs.existsSync(storePath())).toBe(false);
  });

  it("issues nothing, and overwrites nothing, from a store it cannot read", async () => {
    fs.mkdirSync(path.dirname(storePath()), { recursive: true });
    fs.writeFileSync(storePath(), "{ not json");
    await expect(keys.issueAppKey("notes")).rejects.toThrow();
    expect(fs.readFileSync(storePath(), "utf-8")).toBe("{ not json");
    expect(await keys.verifyAppKey("clawbox-app-anything")).toEqual({ ok: false, reason: "unavailable" });
  });

  it("treats one record it cannot read, or another store version, as an unreadable store: a revocation is never written away", async () => {
    const key = await keys.issueAppKey("notes");
    await keys.revokeAppKey("notes");
    const store = JSON.parse(fs.readFileSync(storePath(), "utf-8"));
    store.keys[0].generation = "two";
    const broken = JSON.stringify(store);
    fs.writeFileSync(storePath(), broken);

    await expect(keys.issueAppKey("notes")).rejects.toThrow();
    await expect(keys.recordAppUsage("todo-list", { requests: 1 })).rejects.toThrow();
    expect(await keys.verifyAppKey(key)).toEqual({ ok: false, reason: "unavailable" });
    expect(fs.readFileSync(storePath(), "utf-8")).toBe(broken);

    const newer = JSON.stringify({ ...JSON.parse(broken), version: 2, keys: [] });
    fs.writeFileSync(storePath(), newer);
    await expect(keys.issueAppKey("notes")).rejects.toThrow();
    expect(fs.readFileSync(storePath(), "utf-8")).toBe(newer);
  });
});

describe("verifyAppKey", () => {
  it("names the app whose key it is", async () => {
    const key = await keys.issueAppKey("notes");
    const verdict = await keys.verifyAppKey(key);
    expect(verdict).toMatchObject({ ok: true, record: { app: "notes", revokedAt: null } });
    expect(JSON.stringify(verdict)).not.toContain("keyHash");
  });

  it("refuses an unknown key, the shared OpenClaw token and the local coding token", async () => {
    await keys.issueAppKey("notes");
    const { localCodingToken } = await import("@/lib/local-anthropic-route");
    expect(await keys.verifyAppKey(`clawbox-app-${"0".repeat(64)}`)).toEqual({ ok: false, reason: "unknown" });
    expect(await keys.verifyAppKey(SHARED_TOKEN)).toEqual({ ok: false, reason: "unknown" });
    expect(await keys.verifyAppKey(localCodingToken())).toEqual({ ok: false, reason: "unknown" });
    expect(await keys.verifyAppKey("")).toEqual({ ok: false, reason: "unknown" });
  });

  it("refuses a revoked key, and revocation sticks: no fresh key at the next start", async () => {
    const key = await keys.issueAppKey("notes");
    const revoked = await keys.revokeAppKey("notes");
    expect(revoked?.revokedAt).toEqual(expect.any(String));
    expect(await keys.verifyAppKey(key)).toEqual({ ok: false, reason: "revoked" });
    expect(await keys.issueAppKey("notes")).toBeNull();

    // A restarted server (a fresh module) still finds it revoked.
    vi.resetModules();
    const again = await import("@/lib/local-ai-app-keys");
    expect(await again.issueAppKey("notes")).toBeNull();
    expect(await again.verifyAppKey(key)).toEqual({ ok: false, reason: "revoked" });
    // Another app is untouched.
    expect(await again.issueAppKey("todo-list")).toMatch(/^clawbox-app-/);
  });

  it("retires a key made under another Local AI token, though its hash is still on record", async () => {
    const old = await keys.issueAppKey("notes");
    vi.resetModules();
    process.env.LOCAL_AI_TOKEN = "e".repeat(64);
    const again = await import("@/lib/local-ai-app-keys");
    expect(await again.verifyAppKey(old)).toEqual({ ok: false, reason: "unknown" });
    // The app's next ask gets the key derived now, and that one works.
    const fresh = await again.issueAppKey("notes");
    expect(fresh).not.toBe(old);
    expect(await again.verifyAppKey(fresh)).toMatchObject({ ok: true, record: { app: "notes" } });
  });

  it("is not a key the shared token's routes accept", async () => {
    const key = await keys.issueAppKey("notes");
    const { verifyLocalAiBearer } = await import("@/lib/local-ai-token");
    expect(verifyLocalAiBearer(`Bearer ${key}`)).toBe(false);
    expect(verifyLocalAiBearer(`Bearer ${SHARED_TOKEN}`)).toBe(true);
  });
});

describe("usage, list and revoke", () => {
  it("counts requests and tokens per app, and lists them without the key or its hash", async () => {
    const key = await keys.issueAppKey("notes");
    await keys.issueAppKey("todo-list");
    // Two at once: the writes are serialized, neither count is lost.
    await Promise.all([
      keys.recordAppUsage("notes", { requests: 1 }),
      keys.recordAppUsage("notes", { requests: 1 }),
    ]);
    await keys.recordAppUsage("notes", { promptTokens: 12, completionTokens: 30 });

    const list = await keys.listAppKeys();
    const notes = list.find((r) => r.app === "notes");
    expect(notes?.usage).toMatchObject({ requests: 2, promptTokens: 12, completionTokens: 30, lastUsedAt: expect.any(String) });
    expect(list.find((r) => r.app === "todo-list")?.usage).toMatchObject({ requests: 0, lastUsedAt: null });
    const text = JSON.stringify(list);
    expect(text).not.toContain("keyHash");
    expect(text).not.toContain(key!);
  });

  it("revokes only an app that has a key", async () => {
    expect(await keys.revokeAppKey("never-asked")).toBeNull();
  });

  it("does not report a revocation done when the store's directory cannot be synced after the rename", async () => {
    await keys.issueAppKey("notes");
    const dir = path.dirname(storePath());
    const close = vi.fn(async () => undefined);
    const failingDir = {
      sync: async () => { throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" }); },
      close,
    } as unknown as fs.promises.FileHandle;
    const realOpen = fs.promises.open;
    const open = vi.spyOn(fs.promises, "open").mockImplementation(((file: fs.PathLike, flags?: string | number, mode?: fs.Mode) =>
      String(file) === dir ? Promise.resolve(failingDir) : realOpen(file, flags, mode)) as typeof fs.promises.open);
    try {
      await expect(keys.revokeAppKey("notes")).rejects.toThrow(/EIO/);
      expect(open).toHaveBeenCalledWith(dir, "r");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      open.mockRestore();
    }
    expect(fs.readdirSync(dir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("writes and syncs again when a revoke is retried after a failed directory sync, keeping the first revocation time", async () => {
    const key = await keys.issueAppKey("notes");
    const dir = path.dirname(storePath());
    let syncs = 0;
    const realOpen = fs.promises.open;
    const open = vi.spyOn(fs.promises, "open").mockImplementation((async (file: fs.PathLike, flags?: string | number, mode?: fs.Mode) => {
      if (String(file) !== dir) return realOpen(file, flags, mode);
      const handle = await realOpen(file, flags, mode);
      return Object.assign(Object.create(handle), {
        sync: async () => {
          syncs += 1;
          if (syncs === 1) throw Object.assign(new Error("EIO: i/o error, fsync"), { code: "EIO" });
          return handle.sync();
        },
        close: () => handle.close(),
      });
    }) as typeof fs.promises.open);
    try {
      await expect(keys.revokeAppKey("notes")).rejects.toThrow(/EIO/);
      // The rename went through: the revocation is visible, but not yet durable.
      const firstAt = JSON.parse(fs.readFileSync(storePath(), "utf-8")).keys[0].revokedAt as string;
      expect(firstAt).toEqual(expect.any(String));
      const again = await keys.revokeAppKey("notes");
      expect(syncs).toBe(2);
      expect(again).toMatchObject({ app: "notes", revokedAt: firstAt });
      // And a third call on a durable revocation succeeds as well.
      expect(await keys.revokeAppKey("notes")).toMatchObject({ app: "notes", revokedAt: firstAt });
      expect(syncs).toBe(3);
    } finally {
      open.mockRestore();
    }
    expect(await keys.verifyAppKey(key)).toEqual({ ok: false, reason: "revoked" });
  });
});
