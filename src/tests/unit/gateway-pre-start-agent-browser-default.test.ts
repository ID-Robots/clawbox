import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";

// Starts a real process (python3): see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

// The Agent Browser ON where nothing has decided it (TASK-3481): a new,
// factory-reset or trial box gets the real config Settings' "on" writes —
// tools.profile full + web search on — at its gateway start, and a box where
// the owner's switch was ever flipped, either way, keeps it. Run out of the
// SHIPPED script.

const SCRIPT = path.resolve(process.cwd(), "scripts/gateway-pre-start.sh");
const hasPython3 = spawnSync("python3", ["--version"], { stdio: "ignore" }).status === 0;

function region(): string {
  const src = readFileSync(SCRIPT, "utf-8");
  const start = src.indexOf("# The Agent Browser, ON where nothing has decided it (TASK-3481).");
  const end = src.indexOf("# --- end agent browser default ---", start);
  if (start < 0 || end < 0) throw new Error("Agent Browser default not found in gateway-pre-start.sh");
  return src.slice(start, end);
}

const REGION = hasPython3 ? region() : "";
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "agent-browser-default-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

type Config = Record<string, unknown>;

/** `store`: the device store's JSON (an object, raw text, or null for no file). */
function run(cfg: Config, store: Config | string | null = {}): { cfg: Config; changed: boolean; log: string } {
  const file = path.join(dir, "openclaw.json");
  writeFileSync(file, JSON.stringify(cfg));
  const storeFile = path.join(dir, "config.json");
  if (store !== null) writeFileSync(storeFile, typeof store === "string" ? store : JSON.stringify(store));
  const program = [
    "import json, os, sys",
    "cfg = json.load(open(sys.argv[1]))",
    "changed = False",
    REGION,
    "print(json.dumps({'cfg': cfg, 'changed': changed}))",
  ].join("\n");
  const lines = execFileSync("python3", ["-c", program, file], {
    encoding: "utf-8",
    env: { ...process.env, CLAWBOX_DEVICE_STORE: storeFile },
  }).trim().split("\n");
  return { ...JSON.parse(lines[lines.length - 1]), log: lines.slice(0, -1).join("\n") };
}

const ON = { profile: "full", web: { search: { enabled: true } } };

describe.skipIf(!hasPython3)("gateway-pre-start.sh — the Agent Browser on by default", () => {
  it("writes the switch's ON on a new box: no tools block, no device store yet", () => {
    const { cfg, changed, log } = run({ gateway: { mode: "local" } }, null);
    expect(changed).toBe(true);
    expect(cfg.tools).toEqual(ON);
    expect(cfg.gateway).toEqual({ mode: "local" });
    expect(log).toContain("Turned the Agent Browser on");
  });

  it("adds to a tools block that has other keys but no profile, keeping them", () => {
    const { cfg, changed } = run({ tools: { toolSearch: { enabled: false }, web: { fetch: { enabled: true } } } }, { setup_complete: true });
    expect(changed).toBe(true);
    expect(cfg.tools).toEqual({ toolSearch: { enabled: false }, profile: "full", web: { fetch: { enabled: true }, search: { enabled: true } } });
  });

  it("keeps a web-search setting already there", () => {
    const { cfg } = run({ tools: { web: { search: { enabled: false, provider: "brave" } } } });
    expect(cfg.tools).toEqual({ profile: "full", web: { search: { enabled: false, provider: "brave" } } });
  });

  it("is idempotent", () => {
    const first = run({});
    const second = run(first.cfg);
    expect(second.changed).toBe(false);
    expect(second.cfg).toEqual(first.cfg);
  });

  it("keeps the owner's OFF: tools.profile coding", () => {
    const saved = { tools: { profile: "coding" } };
    expect(run(saved, { "sqlite-kv:browser:integration-enabled": "false" })).toMatchObject({ cfg: saved, changed: false });
    expect(run(saved, {})).toMatchObject({ cfg: saved, changed: false });
  });

  it("keeps any profile already written, whatever it is", () => {
    for (const profile of ["full", "minimal", "messaging", ""]) {
      const saved = { tools: { profile } };
      expect(run(saved), profile).toMatchObject({ cfg: saved, changed: false });
    }
  });

  it("keeps a stored answer of the switch even where tools.profile is gone", () => {
    for (const value of ["false", "true"]) {
      const saved = { tools: { toolSearch: { enabled: false } } };
      expect(run(saved, { "sqlite-kv:browser:integration-enabled": value }), value).toMatchObject({ cfg: saved, changed: false });
    }
  });

  it("never overrules a device store it cannot read", () => {
    expect(run({}, "{ not json").changed).toBe(false);
    expect(run({}, "[]").changed).toBe(false);
  });

  it("survives a malformed tools block without aborting pre-start", () => {
    expect(run({ tools: "x" }).changed).toBe(false);
    expect(run({ tools: ["a"] }).changed).toBe(false);
    const { cfg } = run({ tools: { web: "x" } });
    expect(cfg.tools).toEqual({ profile: "full", web: "x" });
  });
});
