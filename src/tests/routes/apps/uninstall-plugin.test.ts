import { describe, expect, it, vi, beforeEach } from "vitest";

// TASK-3160: a Store plugin is removed the OpenClaw way, by the package
// apps/install recorded in its installed meta.

// Only execFile is replaced: other modules the route loads use the rest.
vi.mock("child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("child_process")>()), execFile: vi.fn() }));

vi.mock("fs/promises", () => ({
  default: {
    rm: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
    readFile: vi.fn().mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" })),
  },
}));

vi.mock("@/lib/openclaw-config", () => ({
  openclawSkillRoot: vi.fn().mockReturnValue("/home/clawbox/.openclaw/workspace/skills"),
  findOpenclawBin: vi.fn(() => "/usr/local/bin/openclaw"),
  clearSkillEntry: vi.fn().mockResolvedValue(false),
  OpenclawConfigUnreadableError: class OpenclawConfigUnreadableError extends Error {
    readonly code = "config_unreadable";
  },
}));

vi.mock("@/lib/openclaw-skill-info", () => ({ refreshSkillsCache: vi.fn() }));
vi.mock("@/lib/kv-store", () => ({ kvDelete: vi.fn() }));
// A web app server registered under the same id, when a test says so.
vi.mock("@/lib/app-proxy", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/app-proxy")>()), registeredServer: vi.fn() }));
vi.mock("@/lib/app-server-start", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/app-server-start")>()), stopServerApp: vi.fn() }));

// No Store app on this box: these uninstalls never look in a real project folder.
vi.mock("@/lib/coding-agent", () => ({ getDefaultDirectory: vi.fn(async () => null) }));
vi.mock("@/lib/config-store", () => {
  const getAll = vi.fn().mockResolvedValue({});
  return {
    DATA_DIR: `/tmp/test-data-${process.pid}`,
    getAll,
    // The tri-state read of the same store.
    getKnown: vi.fn(async (key: string) => ({ value: ((await getAll()) as Record<string, unknown> | undefined)?.[key], known: true })),
    setMany: vi.fn().mockResolvedValue(undefined),
  };
});

const PLUGIN_META = { name: "WhatsApp", color: "#000", iconUrl: "x", kind: "plugin", ref: "@openclaw/whatsapp" };

describe("/setup-api/apps/uninstall — a Store plugin", () => {
  let POST: (req: Request) => Promise<Response>;
  // What the CLI was run with, and how it answers: a failure is an Error.
  let exec: ReturnType<typeof vi.fn<(bin: string, args: string[], opts: unknown) => Promise<string>>>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    exec = vi.fn<(bin: string, args: string[], opts: unknown) => Promise<string>>().mockResolvedValue("Uninstalled plugin");
    const { execFile } = await import("child_process");
    vi.mocked(execFile).mockImplementation(((bin: string, args: string[], opts: unknown, cb: (err: Error | null, stdout?: string, stderr?: string) => void) => {
      exec(bin, args, opts).then((out) => cb(null, out, ""), (err: Error) => cb(err));
    }) as never);
    // promisify(execFile) answers { stdout, stderr }, as the real one does.
    Object.assign(vi.mocked(execFile), { [Symbol.for("nodejs.util.promisify.custom")]: (bin: string, args: string[], opts: unknown) => exec(bin, args, opts).then((stdout) => ({ stdout, stderr: "" })) });
    const { openclawSkillRoot, findOpenclawBin, clearSkillEntry } = await import("@/lib/openclaw-config");
    vi.mocked(openclawSkillRoot).mockReturnValue("/home/clawbox/.openclaw/workspace/skills");
    vi.mocked(clearSkillEntry).mockResolvedValue(false);
    vi.mocked(findOpenclawBin).mockReturnValue("/usr/local/bin/openclaw");
    const fsMod = await import("fs/promises");
    vi.mocked(fsMod.default.rm).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    vi.mocked(fsMod.default.readFile).mockRejectedValue(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
    const { getAll, setMany } = await import("@/lib/config-store");
    vi.mocked(getAll).mockResolvedValue({
      "pref:installed_apps": ["openclaw-whatsapp-plugin"],
      "pref:installed_meta": { "openclaw-whatsapp-plugin": PLUGIN_META },
    });
    vi.mocked(setMany).mockResolvedValue(undefined);
    vi.mocked((await import("@/lib/app-proxy")).registeredServer).mockResolvedValue(null);
    vi.mocked((await import("@/lib/app-server-start")).stopServerApp).mockResolvedValue({ ok: true, stopped: true, holder: null });
    POST = (await import("@/app/setup-api/apps/uninstall/route")).POST;
  });

  const uninstall = (appId: string) => POST(new Request("http://localhost/setup-api/apps/uninstall", {
    method: "POST",
    body: JSON.stringify({ appId }),
  }));

  it("runs `openclaw plugins uninstall <package> --force`, then drops the desktop entry", async () => {
    const res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(200);
    // Not "no skill of that name on disk": a plugin has no skill half to report on.
    expect(await res.json()).toMatchObject({ ok: true, skillRemoved: null });
    expect(exec).toHaveBeenCalledWith(
      "/usr/local/bin/openclaw",
      ["plugins", "uninstall", "@openclaw/whatsapp", "--force"],
      expect.anything(),
    );
    const { setMany } = await import("@/lib/config-store");
    const written = vi.mocked(setMany).mock.calls.map(([u]) => u as Record<string, unknown>);
    expect(written.some((u) => Array.isArray(u["pref:installed_apps"]) && (u["pref:installed_apps"] as string[]).length === 0)).toBe(true);
  });

  describe("a package the core refuses as untracked", () => {
    const UNTRACKED = new Error('Plugin "@openclaw/whatsapp" is not associated with a tracked package install.');
    // What the CLI lists: `name` is the manifest's display name, and the row
    // whose folder holds the package's package.json is the plugin.
    const list = (...ids: string[]) => JSON.stringify({ plugins: [
      { id: "diffs", name: "@openclaw/whatsapp", rootDir: "/home/clawbox/.openclaw/extensions/diffs", origin: "global" },
      ...ids.map((id) => ({ id, name: "WhatsApp", rootDir: `/home/clawbox/.openclaw/extensions/${id}`, origin: "global" })),
    ] });
    const calls = () => exec.mock.calls.map((c) => c[1]);

    beforeEach(async () => {
      const fsMod = await import("fs/promises");
      vi.mocked(fsMod.default.readFile).mockImplementation((async (file: string) => {
        if (file === "/home/clawbox/.openclaw/extensions/whatsapp/package.json") return JSON.stringify({ name: "@openclaw/whatsapp" });
        if (file === "/home/clawbox/.openclaw/extensions/diffs/package.json") return JSON.stringify({ name: "@openclaw/diffs" });
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }) as never);
    });

    it("removes it by its id, and drops the entry once the core no longer lists it", async () => {
      exec.mockRejectedValueOnce(UNTRACKED).mockResolvedValueOnce(list("whatsapp")).mockResolvedValueOnce("Uninstalled plugin").mockResolvedValueOnce(list());
      const res = await uninstall("openclaw-whatsapp-plugin");
      expect(res.status).toBe(200);
      expect(calls()).toEqual([
        ["plugins", "uninstall", "@openclaw/whatsapp", "--force"],
        ["plugins", "list", "--json"],
        ["plugins", "uninstall", "whatsapp", "--force"],
        ["plugins", "list", "--json"],
      ]);
      const { setMany } = await import("@/lib/config-store");
      expect(setMany).toHaveBeenCalled();
    });

    it("keeps the entry and says so when the plugin is still listed, or the list cannot be read", async () => {
      const { setMany } = await import("@/lib/config-store");
      exec.mockRejectedValueOnce(UNTRACKED).mockResolvedValueOnce(list("whatsapp")).mockResolvedValueOnce("Uninstalled plugin").mockResolvedValueOnce(list("whatsapp"));
      let res = await uninstall("openclaw-whatsapp-plugin");
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ ok: false, code: "plugin_remove_failed", retryable: true });

      exec.mockReset();
      exec.mockRejectedValueOnce(UNTRACKED).mockRejectedValueOnce(new Error("Gateway busy"));
      res = await uninstall("openclaw-whatsapp-plugin");
      expect(res.status).toBe(503);
      expect(setMany).not.toHaveBeenCalled();
    });

    it("treats it as gone when no plugin on the box is that package", async () => {
      exec.mockRejectedValueOnce(UNTRACKED).mockResolvedValueOnce(list());
      const res = await uninstall("openclaw-whatsapp-plugin");
      expect(res.status).toBe(200);
      expect(calls()).not.toContainEqual(["plugins", "uninstall", "diffs", "--force"]);
    });

    it("keeps the entry when a listed plugin may be that package and its id cannot be told", async () => {
      const { setMany } = await import("@/lib/config-store");
      // Its package.json cannot be read, and its display name is not the package.
      const unreadable = JSON.stringify({ plugins: [{ id: "whatsapp", name: "WhatsApp", rootDir: "/home/clawbox/.openclaw/extensions/wa", origin: "global" }] });
      // The package's own row, with no id the CLI could take.
      const idless = JSON.stringify({ plugins: [{ name: "WhatsApp", rootDir: "/home/clawbox/.openclaw/extensions/whatsapp", origin: "global" }] });
      for (const rows of [unreadable, idless]) {
        exec.mockReset();
        exec.mockRejectedValueOnce(UNTRACKED).mockResolvedValueOnce(rows);
        const res = await uninstall("openclaw-whatsapp-plugin");
        expect(res.status).toBe(503);
        expect(await res.json()).toMatchObject({ ok: false, code: "plugin_remove_failed", retryable: true });
        expect(calls()).toEqual([["plugins", "uninstall", "@openclaw/whatsapp", "--force"], ["plugins", "list", "--json"]]);
      }
      expect(setMany).not.toHaveBeenCalled();
    });
  });

  it("stops no server of the same id when the core refuses the plugin, and says what went when the server will not stop", async () => {
    const { registeredServer } = await import("@/lib/app-proxy");
    const { stopServerApp } = await import("@/lib/app-server-start");
    vi.mocked(registeredServer).mockResolvedValue({ port: 4321, directory: null });
    exec.mockRejectedValueOnce(new Error("Gateway busy"));
    let res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "plugin_remove_failed", retryable: true });
    expect(stopServerApp).not.toHaveBeenCalled();

    vi.mocked(stopServerApp).mockResolvedValue({ ok: false, detail: "port still held" });
    res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ ok: false, code: "server_stop_failed", retryable: true });
    expect(body.error).toContain("nothing but the plugin @openclaw/whatsapp was removed");
    const { setMany } = await import("@/lib/config-store");
    expect(setMany).not.toHaveBeenCalled();
  });

  it("removes nothing when the config is unreadable and a web app shares its id with a plugin, or may", async () => {
    const { openclawSkillRoot, OpenclawConfigUnreadableError } = await import("@/lib/openclaw-config");
    vi.mocked(openclawSkillRoot).mockImplementation(() => { throw new OpenclawConfigUnreadableError("EACCES"); });
    const { getAll, getKnown, setMany } = await import("@/lib/config-store");
    vi.mocked(getAll).mockResolvedValue({
      "pref:installed_apps": ["openclaw-whatsapp-plugin"],
      "pref:installed_meta": { "openclaw-whatsapp-plugin": { ...PLUGIN_META, webappUrl: "/setup-api/webapps?app=openclaw-whatsapp-plugin" } },
    });
    let res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "config_unreadable", retryable: true });

    vi.mocked(getKnown).mockResolvedValueOnce({ value: undefined, known: false });
    res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);

    const fsMod = await import("fs/promises");
    expect(fsMod.default.rm).not.toHaveBeenCalled();
    expect(setMany).not.toHaveBeenCalled();
    expect(exec).not.toHaveBeenCalled();

    // A plain web app stays removable.
    vi.mocked(getAll).mockResolvedValue({
      "pref:installed_apps": ["my-page"],
      "pref:installed_meta": { "my-page": { name: "My page", color: "#000", iconUrl: "x", webappUrl: "/setup-api/webapps?app=my-page" } },
    });
    res = await uninstall("my-page");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, skillHalfChecked: false });
  });

  it("removes nothing when the core refuses, and says so as retryable", async () => {
    exec.mockRejectedValue(new Error("Gateway busy"));
    const res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "plugin_remove_failed", retryable: true });
    const { setMany } = await import("@/lib/config-store");
    expect(setMany).not.toHaveBeenCalled();
  });

  it("removes nothing when the installed meta cannot be read, and says so as retryable", async () => {
    const { getKnown, setMany } = await import("@/lib/config-store");
    vi.mocked(getKnown).mockResolvedValue({ value: undefined, known: false });
    const res = await uninstall("openclaw-whatsapp-plugin");
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ ok: false, code: "config_unreadable", retryable: true });
    expect(exec).not.toHaveBeenCalled();
    const fsMod = await import("fs/promises");
    expect(fsMod.default.rm).not.toHaveBeenCalled();
    expect(setMany).not.toHaveBeenCalled();
  });

  it("runs no plugin command for a skill, or for a recorded ref that is not a package name", async () => {
    await uninstall("some-skill");
    const { getAll } = await import("@/lib/config-store");
    vi.mocked(getAll).mockResolvedValue({ "pref:installed_meta": { evil: { ...PLUGIN_META, ref: "--all" } } });
    await uninstall("evil");
    expect(exec).not.toHaveBeenCalled();
  });
});
