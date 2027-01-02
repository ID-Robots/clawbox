/**
 * POST /setup-api/apps/uninstall for a ClawBox app the Store installed: its
 * project folder, with what the app saved in it, goes to the box's 30-day trash
 * — only a folder carrying the Store's receipt for that id, never the owner's
 * own folder of the same name — and a folder that will not move stops the
 * uninstall before anything is deleted.
 *
 * Real temp filesystem: the claim is about what is left on disk.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "clawbox-uninstall-store-"));
const PREVIOUS_ROOT = process.env.CLAWBOX_ROOT;
process.env.CLAWBOX_ROOT = ROOT;
const PROJECTS = path.join(ROOT, "projects");
const SKILLS_ROOT = path.join(ROOT, "openclaw-workspace", "skills");

vi.mock("@/lib/openclaw-config", () => ({
  openclawSkillRoot: vi.fn(() => SKILLS_ROOT),
  clearSkillEntry: vi.fn(async () => false),
  OpenclawConfigUnreadableError: class OpenclawConfigUnreadableError extends Error {
    readonly code = "config_unreadable";
  },
}));
vi.mock("@/lib/openclaw-skill-info", () => ({ refreshSkillsCache: vi.fn() }));
vi.mock("@/lib/kv-store", () => ({ kvDelete: vi.fn() }));
const setPreferences = vi.hoisted(() => vi.fn());
vi.mock("@/lib/preference-store", () => ({ setPreferences }));
vi.mock("@/lib/config-store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/config-store")>();
  return {
    ...actual,
    getAll: vi.fn(async () => ({
      "pref:installed_apps": ["hello-app"],
      "pref:installed_meta": { "hello-app": { name: "Hello App", color: "#f97316", iconUrl: "", webappUrl: "/setup-api/webapps?app=hello-app" } },
    })),
  };
});
vi.mock("@/lib/coding-agent", () => ({ getDefaultDirectory: vi.fn(async () => PROJECTS) }));
// The assistant's tool, over the real route: its HTTP client is the only stand-in.
vi.mock("../../../../mcp/lib/api", async () => {
  const { ApiError, matchRule } = await import("../../../../mcp/lib/errors");
  return {
    apiGet: vi.fn(async () => ({ installed_apps: ["hello-app"] })),
    apiPost: vi.fn(async (_path: string, body: { appId: string }, opts?: { rules?: Parameters<typeof matchRule>[1] }) => {
      const res = await POST(post(body.appId));
      if (res.ok) return await res.json();
      const err = new ApiError(res.status, await res.text());
      throw matchRule(err, opts?.rules) ?? err;
    }),
    API_BASE: "http://127.0.0.1:80",
    CLAWBOX_ROOT: "/home/clawbox/clawbox",
  };
});

import { registerDesktopTools } from "../../../../mcp/tools/desktop";
import type { McpContext } from "../../../../mcp/lib/context";
import { captureRegistrar } from "@/tests/helpers/mcp-registrar";

const SHELF = path.join(PROJECTS, ".deleted-projects", "apps");
const DAY_MS = 24 * 60 * 60_000;

function post(appId: string): Request {
  return new Request("http://localhost/setup-api/apps/uninstall", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ appId }) });
}

function storeFolder(id: string, receipt: boolean): string {
  const dir = path.join(PROJECTS, id);
  fs.mkdirSync(path.join(dir, ".clawbox"), { recursive: true });
  fs.writeFileSync(path.join(dir, "clawbox.json"), JSON.stringify({ name: "Hello App" }));
  if (receipt) {
    fs.writeFileSync(path.join(dir, ".clawbox", "store-app.json"), JSON.stringify({ source: "clawbox", slug: id, version: "1.0.0", sha256: "a".repeat(64), installedAt: "2026-10-01T00:00:00.000Z" }));
  }
  fs.writeFileSync(path.join(dir, "notes.db"), "what I saved");
  fs.writeFileSync(path.join(dir, ".env"), "TOKEN=abc", { mode: 0o600 });
  return dir;
}

/** What is left of everything the app had, when nothing may have been deleted. */
function expectUntouched(dir: string): void {
  expect(fs.readFileSync(path.join(dir, "notes.db"), "utf-8")).toBe("what I saved");
  expect(fs.existsSync(path.join(SKILLS_ROOT, "hello-app", "SKILL.md"))).toBe(true);
  expect(fs.existsSync(path.join(ROOT, "data", "webapps", "hello-app", "index.html"))).toBe(true);
  expect(setPreferences).not.toHaveBeenCalled();
}

/** A skill folder and a deployed page of the same id. */
function theRestOfTheApp(): void {
  fs.mkdirSync(path.join(SKILLS_ROOT, "hello-app"), { recursive: true });
  fs.writeFileSync(path.join(SKILLS_ROOT, "hello-app", "SKILL.md"), "# hello");
  fs.mkdirSync(path.join(ROOT, "data", "webapps", "hello-app"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "data", "webapps", "hello-app", "index.html"), "<p>hi</p>");
}

/** What can be in the way: each blocks the move and answers how to unblock it. */
const OBSTACLES: Array<[string, (dir: string) => () => void]> = [
  ["the trash cannot be made", () => {
    fs.writeFileSync(path.join(PROJECTS, ".deleted-projects"), "");
    return () => undefined;
  }],
  ...(process.getuid?.() === 0 ? [] : [
    ["the project folder cannot be opened", () => lock(PROJECTS)],
    ["the app's folder cannot be opened", (dir: string) => lock(dir)],
  ] as Array<[string, (dir: string) => () => void]>),
];

function lock(folder: string): () => void {
  fs.chmodSync(folder, 0o600);
  return () => fs.chmodSync(folder, 0o755);
}

function askTheAssistant() {
  const h = captureRegistrar("openclaw");
  registerDesktopTools(h.reg, {
    edition: "openclaw", install: "openclaw", appHarness: "openclaw", profile: "full",
    capabilities: { screenGrabber: null, imageConvert: false, journal: false, du: false },
    providers: [], emailCanRead: false, codingAgent: false, canGenerateImages: true,
  } as McpContext);
  return h.call("app_uninstall", { app_id: "hello-app" });
}

let POST: (req: Request) => Promise<Response>;

beforeEach(async () => {
  fs.rmSync(PROJECTS, { recursive: true, force: true });
  fs.mkdirSync(PROJECTS, { recursive: true });
  fs.rmSync(SKILLS_ROOT, { recursive: true, force: true });
  fs.rmSync(path.join(ROOT, "data", "webapps"), { recursive: true, force: true });
  setPreferences.mockReset();
  setPreferences.mockResolvedValue(undefined);
  vi.resetModules();
  POST = (await import("@/app/setup-api/apps/uninstall/route")).POST;
});

afterAll(() => {
  if (PREVIOUS_ROOT === undefined) delete process.env.CLAWBOX_ROOT;
  else process.env.CLAWBOX_ROOT = PREVIOUS_ROOT;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

describe("uninstalling a ClawBox app from the Store", () => {
  it("keeps the project folder with the saved data in the 30-day trash, as readable as it was, and says so", async () => {
    const dir = storeFolder("hello-app", true);
    const before = Date.now();
    const res = await POST(post("hello-app"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, appId: "hello-app", projectRemoved: true });
    expect(body.keptUntil).toBeGreaterThanOrEqual(before + 30 * DAY_MS);
    expect(fs.existsSync(dir)).toBe(false);
    const kept = fs.readdirSync(SHELF);
    expect(kept).toEqual([expect.stringMatching(/^hello-app--\d{8}T\d{6}Z$/)]);
    expect(fs.readFileSync(path.join(SHELF, kept[0], "notes.db"), "utf-8")).toBe("what I saved");
    expect(fs.statSync(path.join(SHELF, kept[0], ".env")).mode & 0o777).toBe(0o600);
  });

  it("keeps it the same way when the assistant's tool uninstalls, and tells the assistant", async () => {
    storeFolder("hello-app", true);
    const out = await askTheAssistant();
    if (out.isError) throw new Error(out.error.message);
    expect(out.text).toMatch(/saved data is kept for 30 days/);
    const [kept] = fs.readdirSync(SHELF);
    expect(fs.readFileSync(path.join(SHELF, kept, "notes.db"), "utf-8")).toBe("what I saved");
  });

  it("never touches the owner's folder of the same name", async () => {
    const dir = storeFolder("hello-app", false);
    const res = await POST(post("hello-app"));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body).not.toHaveProperty("projectRemoved");
    expect(fs.existsSync(path.join(dir, "clawbox.json"))).toBe(true);
  });

  it.each(OBSTACLES)("deletes nothing at all, and answers an error, when %s", async (_what, block) => {
    const dir = storeFolder("hello-app", true);
    theRestOfTheApp();
    const unblock = block(dir);
    const res = await POST(post("hello-app")).finally(unblock);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, code: "project_keep_failed", retryable: true, appId: "hello-app" });
    expect(body.error).toMatch(/nothing was deleted and the app is still installed/);
    expectUntouched(dir);
  });

  it.each(OBSTACLES)("has the assistant say so too, when %s", async (_what, block) => {
    const dir = storeFolder("hello-app", true);
    theRestOfTheApp();
    const unblock = block(dir);
    const out = await askTheAssistant().finally(unblock);
    if (!out.isError) throw new Error(out.text);
    expect(out.error.message).toMatch(/nothing was deleted and the app is still installed/);
    expectUntouched(dir);
  });
});
