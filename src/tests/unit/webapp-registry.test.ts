import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/lib/config-store", () => ({
  // DATA_DIR is pulled in through webapp-icon, which the registry now calls to
  // draw a picture for every app that reaches the desktop.
// A per-PROCESS data root. A fixed `/tmp/<name>` is shared by every vitest
// worker on the machine and by every checkout of this repo on it — the same
// reason `vitest.config.ts` suffixes `CLAWBOX_ROOT` and `OPENCLAW_HOME`.
  DATA_DIR: `/tmp/clawbox-webapp-registry-test-${process.pid}`,
  getAll: vi.fn(),
  setMany: vi.fn(),
}));

// The icon is fire-and-forget and takes 5-15 s against ClawBox AI; this suite is
// about the preference write. Stubbed so nothing reaches the network, and so a
// pending generation cannot outlive the test that started it.
//
// Only `ensureWebappIcon` is replaced. `safeAppId` — the alphabet rebuild the
// registry now runs every id through — comes from the REAL module, because a
// stub of it would be the test asserting against its own copy of the rule
// rather than the one that ships.
vi.mock("@/lib/webapp-icon", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/webapp-icon")>()),
  ensureWebappIcon: vi.fn(async () => "skipped" as const),
}));

import { getAll, setMany } from "@/lib/config-store";
import { ICON_COLOR_SETS } from "@/lib/icon-colors";
import { ensureWebappIcon } from "@/lib/webapp-icon";
import { registerWebappInPreferences } from "@/lib/webapp-registry";
import { webappWindowLaunch, type InstalledMeta } from "@/lib/store-categories";

const mockGetAll = vi.mocked(getAll);
const mockSetMany = vi.mocked(setMany);

describe("registerWebappInPreferences", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSetMany.mockResolvedValue(undefined);
  });

  it("adds the app to installed_apps + installed_meta and unhides it", async () => {
    mockGetAll.mockResolvedValue({
      "pref:installed_apps": ["existing"],
      "pref:installed_meta": { existing: { name: "E" } },
      "pref:hidden_installed": ["todo"], // currently hidden
    });

    await registerWebappInPreferences("todo", "Todo App", {
      color: "#aabbcc",
      webappUrl: "/setup-api/webapps?app=todo",
    });

    expect(mockSetMany).toHaveBeenCalledTimes(1);
    const arg = mockSetMany.mock.calls[0][0] as Record<string, unknown>;
    expect(arg["pref:installed_apps"]).toEqual(["existing", "todo"]);
    expect(arg["pref:installed_meta"]).toMatchObject({
      todo: { name: "Todo App", color: "#aabbcc", iconUrl: "", webappUrl: "/setup-api/webapps?app=todo" },
    });
    // un-hidden so a re-created app reappears
    expect(arg["pref:hidden_installed"]).toEqual([]);
  });

  it("is idempotent — does not duplicate an already-installed app", async () => {
    mockGetAll.mockResolvedValue({ "pref:installed_apps": ["todo"] });

    await registerWebappInPreferences("todo", "Todo App");

    const arg = mockSetMany.mock.calls[0][0] as Record<string, unknown>;
    expect(arg["pref:installed_apps"]).toEqual(["todo"]);
  });

  // apps/uninstall removes a Store plugin by the package its meta records.
  it("keeps a Store plugin's kind and package when a webapp registers under its id", async () => {
    mockGetAll.mockResolvedValue({
      "pref:installed_apps": ["openclaw-whatsapp-plugin"],
      "pref:installed_meta": { "openclaw-whatsapp-plugin": { name: "WhatsApp", color: "#000", iconUrl: "x", kind: "plugin", ref: "@openclaw/whatsapp" } },
    });

    await registerWebappInPreferences("openclaw-whatsapp-plugin", "My Page", { iconUrl: "y" });

    const meta = (mockSetMany.mock.calls[0][0] as Record<string, Record<string, InstalledMeta>>)["pref:installed_meta"];
    expect(meta["openclaw-whatsapp-plugin"]).toMatchObject({ name: "My Page", kind: "plugin", ref: "@openclaw/whatsapp" });
  });

  it("defaults webappUrl when omitted, and gives the tile the colour its icon is drawn on", async () => {
    mockGetAll.mockResolvedValue({});

    await registerWebappInPreferences("calc", "Calculator");

    const arg = mockSetMany.mock.calls[0][0] as Record<string, unknown>;
    expect(arg["pref:installed_apps"]).toEqual(["calc"]);
    const { calc } = arg["pref:installed_meta"] as Record<string, InstalledMeta>;
    expect(calc).toMatchObject({ name: "Calculator", webappUrl: "/setup-api/webapps?app=calc" });
    expect(ICON_COLOR_SETS.vivid.map((c) => c.hex as string)).toContain(calc.color);
    expect(vi.mocked(ensureWebappIcon)).toHaveBeenCalledWith("calc", { name: "Calculator", color: calc.color, description: undefined });
  });

  it("draws an icon for an app that did not bring one", async () => {
    // Not only the apps built from HTML on this box: a project the coding agent
    // scaffolds and serves on a local port registers through here, and used to
    // land on the desktop as a bare coloured tile.
    mockGetAll.mockResolvedValue({});

    await registerWebappInPreferences("timer", "Timer", {
      color: "#dc2626",
      description: "A 25/5 pomodoro timer",
      webappUrl: "http://127.0.0.1:4173",
    });

    expect(vi.mocked(ensureWebappIcon)).toHaveBeenCalledWith("timer", {
      name: "Timer",
      color: "#dc2626",
      description: "A 25/5 pomodoro timer",
    });
  });

  it.each(["window", "iframe", "tab", false, null, 1, ["window"], { url: "https://evil.invalid" }].map(value => [value] as const))("preserves explicit owner launch %j and false public without promoting it", async (launch) => {
    mockGetAll.mockResolvedValue({ "pref:installed_meta": { timer: { launch, public: false } } });
    await registerWebappInPreferences("timer", "Timer", { manifestLaunch: "window" });
    const meta = (mockSetMany.mock.calls[0][0]["pref:installed_meta"] as Record<string, InstalledMeta>).timer;
    expect(meta).toMatchObject({ launch, public: false, manifestLaunch: "window" });
    expect(webappWindowLaunch(meta)).toBe(launch === "window" ? "window" : undefined);
  });

  it.each([true, "false", 1, {}, [true], null].map(value => [value] as const))("preserves valid public and never promotes malformed flag %j into permission", async (value) => {
    mockGetAll.mockResolvedValue({ "pref:installed_meta": { timer: { public: value } } });
    await registerWebappInPreferences("timer", "Timer");
    const meta = (mockSetMany.mock.calls[0][0]["pref:installed_meta"] as Record<string, InstalledMeta>).timer;
    if (value === true) expect(meta.public).toBe(true);
    else expect(meta).not.toHaveProperty("public");
  });

  it("replaces the manifest default on re-registration without claiming it as an owner override", async () => {
    const state: Record<string, unknown> = {};
    mockGetAll.mockImplementation(async () => state);
    mockSetMany.mockImplementation(async update => { Object.assign(state, update); });
    await registerWebappInPreferences("timer", "Timer", { manifestLaunch: "window" });
    expect(state["pref:installed_meta"]).toMatchObject({ timer: { manifestLaunch: "window" } });
    await registerWebappInPreferences("timer", "Timer");
    const meta = (state["pref:installed_meta"] as Record<string, { launch?: unknown; manifestLaunch?: "window" }>).timer;
    expect(meta).not.toHaveProperty("launch");
    expect(meta).not.toHaveProperty("manifestLaunch");
    expect(webappWindowLaunch(meta)).toBeUndefined();
  });

  it.each([undefined, Infinity, "window\n", () => "window"])("keeps an app framed when its owner flag cannot survive preference serialization (%j)", async launch => {
    mockGetAll.mockResolvedValue({ "pref:installed_meta": { timer: { launch } } });
    await registerWebappInPreferences("timer", "Timer", { manifestLaunch: "window" });
    const meta = (mockSetMany.mock.calls[0][0]["pref:installed_meta"] as Record<string, InstalledMeta>).timer;
    expect(meta).toMatchObject({ launch: "iframe", manifestLaunch: "window" });
    expect(webappWindowLaunch(JSON.parse(JSON.stringify(meta)))).toBeUndefined();
  });

  it.each([null, true, "Window", "iframe", ["window"], { launch: "window" }].map(value => [value] as const))("ignores malformed registration defaults %j", async manifestLaunch => {
    mockGetAll.mockResolvedValue({});
    await registerWebappInPreferences("timer", "Timer", { manifestLaunch: manifestLaunch as "window" });
    const meta = (mockSetMany.mock.calls[0][0]["pref:installed_meta"] as Record<string, InstalledMeta>).timer;
    expect(meta).not.toHaveProperty("manifestLaunch");
    expect(webappWindowLaunch(meta)).toBeUndefined();
  });

  it.each([10, 11])("checks owner launch nesting at the actual installed_meta depth (%i levels)", async levels => {
    let launch: unknown = "iframe";
    for (let i = 0; i < levels; i++) launch = { nested: launch };
    mockGetAll.mockResolvedValue({ "pref:installed_meta": { timer: { launch, public: false } } });
    await registerWebappInPreferences("timer", "Timer", { manifestLaunch: "window" });
    const meta = (mockSetMany.mock.calls[0][0]["pref:installed_meta"] as Record<string, InstalledMeta>).timer;
    // One extra object level is introduced by the app-id slot. Validate at
    // that depth or setPreferences prunes the entire re-registered app.
    expect(meta).toMatchObject({ name: "Timer", launch: levels === 10 ? launch : "iframe", public: false, manifestLaunch: "window" });
    expect(webappWindowLaunch(JSON.parse(JSON.stringify(meta)))).toBeUndefined();
  });

  it("leaves an app that brought its own icon alone", async () => {
    mockGetAll.mockResolvedValue({});

    await registerWebappInPreferences("timer", "Timer", { iconUrl: "https://example.test/i.png" });

    expect(vi.mocked(ensureWebappIcon)).not.toHaveBeenCalled();
  });

  it("registers before the picture exists, and never fails over one", async () => {
    // Generation takes 5-15 s against ClawBox AI. The registration must not
    // wait for it, and a refusal must not take the registration down with it.
    mockGetAll.mockResolvedValue({});
    vi.mocked(ensureWebappIcon).mockRejectedValueOnce(new Error("proxy refused"));

    await expect(registerWebappInPreferences("timer", "Timer")).resolves.toBeUndefined();
    expect(mockSetMany).toHaveBeenCalled();
  });
  it("does not let two registrations read the same base and drop one", async () => {
    // The read below and the write under it are a read-modify-write over the
    // WHOLE preference snapshot, and the store's own atomic write protects the
    // FILE, not the update. Two that interleave — a build finishing while a
    // project's "Add to desktop" lands — each read the same base and the
    // second write drops the first: measured before the lock, `aaa` and `bbb`
    // registered together left installed_meta holding only `bbb`.
    //
    // Pinned as the ORDER rather than the surviving keys, because a mock store
    // that merges hides the loss the real preference write does not.
    const order: string[] = [];
    mockGetAll.mockImplementation(async () => {
      order.push("read");
      // A real read is not instantaneous; this is the window the second
      // registration used to slip into.
      await new Promise((r) => setTimeout(r, 5));
      return {};
    });
    mockSetMany.mockImplementation(async () => { order.push("write"); });

    await Promise.all([
      registerWebappInPreferences("aaa", "A"),
      registerWebappInPreferences("bbb", "B"),
    ]);

    // read,write,read,write — never read,read,write,write.
    expect(order).toEqual(["read", "write", "read", "write"]);
  });

});

/**
 * TASK-1014 / CodeQL alert 511 (js/remote-property-injection,
 * webapp-registry.ts:73).
 *
 * The app id is written as an object KEY and read back as one. `safeAppId`
 * rebuilds it from `[A-Za-z0-9_-]`, which keeps it out of a path — but every
 * character of `__proto__` is in that alphabet, so the rebuild alone does
 * nothing to keep it out of a slot on `Object.prototype`. These pin the
 * refusal, and pin that an ordinary id is still registered unchanged.
 */
describe("app id containment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockSetMany.mockResolvedValue(undefined);
    mockGetAll.mockResolvedValue({
      "pref:installed_apps": [],
      "pref:installed_meta": {},
      "pref:hidden_installed": [],
    });
  });

  it.each(["__proto__", "constructor", "prototype"])(
    "refuses %s, which the alphabet alone would admit",
    async (reserved) => {
      await expect(registerWebappInPreferences(reserved, "Nice Try")).rejects.toThrow(/Invalid app id/);
      // Nothing was written, and nothing was drawn for it either.
      expect(mockSetMany).not.toHaveBeenCalled();
      expect(vi.mocked(ensureWebappIcon)).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a traversal", "../../etc/passwd"],
    ["a separator", "apps/evil"],
    ["an empty id", ""],
    ["a character outside the alphabet", "app$evil"],
  ])("refuses %s", async (_label, bad) => {
    await expect(registerWebappInPreferences(bad, "Nice Try")).rejects.toThrow(/Invalid app id/);
    expect(mockSetMany).not.toHaveBeenCalled();
  });

  it("leaves the prototype of the registry untouched after a refusal", async () => {
    await expect(registerWebappInPreferences("__proto__", "Nice Try")).rejects.toThrow();
    expect(({} as Record<string, unknown>).name).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, "color")).toBe(false);
  });

  it("still registers an ordinary id, and one using the whole alphabet", async () => {
    await registerWebappInPreferences("todo-list_2", "Todo");
    expect(mockSetMany).toHaveBeenCalledTimes(1);
    const arg = mockSetMany.mock.calls[0][0] as Record<string, unknown>;
    expect(arg["pref:installed_apps"]).toEqual(["todo-list_2"]);
    const meta = arg["pref:installed_meta"] as Record<string, { name: string; webappUrl: string }>;
    // An OWN property under the id, and the default URL still names it.
    expect(Object.prototype.hasOwnProperty.call(meta, "todo-list_2")).toBe(true);
    expect(meta["todo-list_2"].name).toBe("Todo");
    expect(meta["todo-list_2"].webappUrl).toBe("/setup-api/webapps?app=todo-list_2");
  });
});
