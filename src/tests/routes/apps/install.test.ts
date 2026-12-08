import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("child_process", () => ({
  execFile: vi.fn(),
}));

vi.mock("util", () => ({
  promisify: vi.fn().mockReturnValue(vi.fn().mockResolvedValue({ stdout: "", stderr: "" })),
}));

vi.mock("fs/promises", () => ({
  default: {
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("fs", () => ({
  existsSync: vi.fn().mockReturnValue(false),
  readdirSync: vi.fn().mockReturnValue([]),
}));

// Inline implementations, not chained .mockResolvedValue: the config's
// `mockReset: true` wipes chained values before every test while a vi.fn(impl)
// keeps its implementation, and these factories only run once per file.
// A per-PROCESS data root, and here it is not a precaution: `/tmp/test-data`
// was the root of FOUR suites that run in parallel, each wiping it in its own
// `beforeEach`. The same suffix `vitest.config.ts` already gives
// `CLAWBOX_ROOT` and `OPENCLAW_HOME`, for the same reason.
vi.mock("@/lib/config-store", () => ({
  DATA_DIR: `/tmp/test-data-${process.pid}`,
  CONFIG_ROOT: `/tmp/test-data-${process.pid}`,
  getAll: vi.fn(async () => ({})),
  setMany: vi.fn(async () => undefined),
}));

// The real class, stubbed: the route branches on `instanceof`, so the error the
// mocked openclawSkillRoot() throws must be the one the route imports.
const { ConfigUnreadable } = vi.hoisted(() => ({
  ConfigUnreadable: class OpenclawConfigUnreadableError extends Error {
    readonly code = "config_unreadable";
    constructor() {
      super("openclaw.json could not be read");
      this.name = "OpenclawConfigUnreadableError";
    }
  },
}));

vi.mock("@/lib/openclaw-config", () => ({
  openclawSkillRoot: vi.fn(() => "/home/clawbox/.openclaw/workspace/skills"),
  findOpenclawBin: vi.fn(() => "/usr/local/bin/openclaw"),
  openclawSkillsAgentArgs: vi.fn(async () => []),
  readConfig: vi.fn(async () => ({})),
  OpenclawConfigUnreadableError: ConfigUnreadable,
}));

vi.mock("@/lib/openclaw-skill-info", () => ({
  refreshSkillsCache: vi.fn(),
}));

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const CLAWHUB = "https://clawhub.ai/api/v1/skills/";
const STORE_DETAIL = "https://clawbox.com/api/store/apps/";
const STORE_ICONS = "https://clawbox.com/store/icons/";

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => Promise.resolve(body),
    arrayBuffer: () => Promise.resolve(new ArrayBuffer(4)),
  };
}

const AMBIGUOUS = {
  code: "AMBIGUOUS_SKILL_SLUG",
  slug: "weather",
  matches: [
    { ownerHandle: "steipete", slug: "weather", ref: "@steipete/weather", url: "https://clawhub.ai/steipete/skills/weather" },
    { ownerHandle: "thcjp", slug: "weather", ref: "@thcjp/weather", url: "https://clawhub.ai/thcjp/skills/weather" },
  ],
};

/** The store's icon for an app: a PNG (signature and a little after it), fresh per request. */
const pngIcon = () =>
  new Response(Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(8)]), { status: 200 });

/** What each upstream answers; unset hosts answer a network failure. */
function upstream(answers: { clawhub?: unknown; store?: unknown; icon?: unknown }) {
  mockFetch.mockImplementation(async (url: string) => {
    if (url.startsWith(CLAWHUB)) {
      if (answers.clawhub === undefined) throw new Error("fetch failed");
      return answers.clawhub;
    }
    if (url.startsWith(STORE_DETAIL)) {
      if (answers.store === undefined) throw new Error("fetch failed");
      return answers.store;
    }
    if (url.startsWith(STORE_ICONS)) {
      if (answers.icon === undefined) throw new Error("fetch failed");
      // A body is read once: an icon answer may be a factory for a fresh one.
      return typeof answers.icon === "function" ? answers.icon() : answers.icon;
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function install(body: unknown) {
  return new Request("http://localhost/setup-api/apps/install", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("/setup-api/apps/install", () => {
  let POST: (req: Request) => Promise<Response>;
  let exec: ReturnType<typeof vi.fn>;
  let writeFile: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    const { promisify } = await import("util");
    exec = vi.fn().mockResolvedValue({ stdout: "installed", stderr: "" });
    vi.mocked(promisify).mockReturnValue(exec as never);
    const fsMod = await import("fs/promises");
    vi.mocked(fsMod.default.mkdir).mockResolvedValue(undefined as never);
    writeFile = vi.mocked(fsMod.default.writeFile).mockResolvedValue(undefined);
    const { openclawSkillRoot } = await import("@/lib/openclaw-config");
    vi.mocked(openclawSkillRoot).mockReturnValue("/home/clawbox/.openclaw/workspace/skills");
    upstream({
      clawhub: jsonResponse(200, { skill: { slug: "test-app" }, owner: { handle: "someone" } }),
      store: jsonResponse(200, { slug: "test-app", name: "Test App", category: "developer", developer: "someone" }),
      icon: pngIcon,
    });
    const mod = await import("@/app/setup-api/apps/install/route");
    POST = mod.POST;
  });

  /** The ref the CLI was handed. */
  function installedRef(): string | undefined {
    const call = exec.mock.calls[0];
    return call ? (call[1] as string[])[2] : undefined;
  }

  it("installs an app successfully under the publisher ClawHub names", async () => {
    const res = await POST(install({ appId: "test-app" }));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.appId).toBe("test-app");
    expect(body.ref).toBe("@someone/test-app");
    // The CLI takes `@owner/slug` now; a bare slug fails for every slug more
    // than one publisher uses.
    expect(exec).toHaveBeenCalledWith(
      "/usr/local/bin/openclaw",
      ["skills", "install", "@someone/test-app", "--force"],
      expect.anything(),
    );
  });

  // Regression, measured on a box with four agents: `openclaw skills install`
  // refuses with "Multiple agents are configured…" BEFORE it looks at the ref,
  // so every install failed there. The agent is named after the ref and before
  // --force, and only when the config holds more than one.
  it("names the agent the CLI refuses to guess, and only then", async () => {
    const { openclawSkillsAgentArgs } = await import("@/lib/openclaw-config");
    await POST(install({ appId: "test-app" }));
    expect(exec.mock.calls[0][1]).toEqual(["skills", "install", "@someone/test-app", "--force"]);

    vi.mocked(openclawSkillsAgentArgs).mockResolvedValue(["--agent", "main"]);
    await POST(install({ appId: "test-app" }));
    const last = exec.mock.calls[exec.mock.calls.length - 1][1];
    expect(last).toEqual(["skills", "install", "@someone/test-app", "--agent", "main", "--force"]);
  });

  it("does not pass --acknowledge-clawhub-risk: a review-required release is the owner's call", async () => {
    await POST(install({ appId: "test-app" }));
    expect((exec.mock.calls[0][1] as string[])).not.toContain("--acknowledge-clawhub-risk");
  });

  it("rejects invalid appId", async () => {
    const res = await POST(install({ appId: "../hack" }));
    expect(res.status).toBe(400);
  });

  it("rejects missing appId", async () => {
    const res = await POST(install({}));
    expect(res.status).toBe(400);
  });

  it("keeps the leading-dash guard on both id shapes", async () => {
    expect((await POST(install({ appId: "-x" }))).status).toBe(400);
    expect((await POST(install({ appId: "@owner/-x" }))).status).toBe(400);
    expect((await POST(install({ appId: "@-owner/x" }))).status).toBe(400);
  });

  // The bound every surface that has to NAME an app already applies —
  // `zInstalledAppId` (mcp/lib/schema.ts), apps/skill-info, the webapps route,
  // the icon route. This door had none, so it could install a skill the desktop
  // could not open, skill-info could not answer for and no icon could load.
  // apps/uninstall deliberately does NOT apply it: it has to be able to remove
  // one of those if a box is already holding it.
  it("refuses a slug longer than every other surface can name", async () => {
    expect((await POST(install({ appId: "a".repeat(65) }))).status).toBe(400);
    expect((await POST(install({ appId: `@owner/${"a".repeat(65)}` }))).status).toBe(400);
    expect((await POST(install({ appId: "a".repeat(64) }))).status).toBe(200);
  });

  it("accepts a @owner/slug ref and keys everything local by the bare slug", async () => {
    const res = await POST(install({ appId: "@steipete/weather" }));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.appId).toBe("weather");
    expect(installedRef()).toBe("@steipete/weather");
    // No ClawHub lookup when the caller already named the publisher.
    expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith(CLAWHUB))).toBe(false);
    const { setMany } = await import("@/lib/config-store");
    expect(vi.mocked(setMany).mock.calls[0][0]).toMatchObject({ "pref:installed_apps": ["weather"] });
  });

  it("accepts an owner field and refuses one that is not a handle", async () => {
    let res = await POST(install({ appId: "weather", owner: "steipete" }));
    expect(res.status).toBe(200);
    expect(installedRef()).toBe("@steipete/weather");

    res = await POST(install({ appId: "weather", owner: "not a handle" }));
    expect(res.status).toBe(400);
    res = await POST(install({ appId: "@steipete/weather", owner: "thcjp" }));
    expect(res.status).toBe(400);
  });

  it("answers 404 not_found when ClawHub has no such skill, without running the CLI", async () => {
    upstream({ clawhub: jsonResponse(404, "Skill not found"), store: jsonResponse(404, null), icon: jsonResponse(404, null) });
    const res = await POST(install({ appId: "zz-not-a-real-skill" }));
    const body = await res.json();
    expect(res.status).toBe(404);
    expect(body).toMatchObject({ ok: false, code: "not_found", appId: "zz-not-a-real-skill" });
    expect(body.error).toContain("zz-not-a-real-skill");
    expect(exec).not.toHaveBeenCalled();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("answers 409 ambiguous with the publishers when the slug has several and the store names none", async () => {
    upstream({
      clawhub: jsonResponse(409, AMBIGUOUS),
      store: jsonResponse(200, { slug: "weather", name: "Weather", developer: "ClawHub Community" }),
      icon: pngIcon,
    });
    const res = await POST(install({ appId: "weather" }));
    const body = await res.json();
    expect(res.status).toBe(409);
    expect(body).toMatchObject({ ok: false, code: "ambiguous", appId: "weather" });
    // The lookup normalises ClawHub's rows to the documented { ownerHandle,
    // ref, url } shape; whatever else ClawHub sends does not pass through.
    expect(body.matches).toEqual(AMBIGUOUS.matches.map(({ ownerHandle, ref, url }) => ({ ownerHandle, ref, url })));
    expect(exec).not.toHaveBeenCalled();
  });

  it("settles an ambiguous slug by the store listing's developer, never by the first match", async () => {
    upstream({
      clawhub: jsonResponse(409, AMBIGUOUS),
      store: jsonResponse(200, { slug: "weather", name: "Weather", developer: "THCJP" }),
      icon: pngIcon,
    });
    const res = await POST(install({ appId: "weather" }));
    expect(res.status).toBe(200);
    expect(installedRef()).toBe("@thcjp/weather");
  });

  it("falls back to the bare slug when the ClawHub lookup itself is unreachable", async () => {
    upstream({ store: jsonResponse(200, { slug: "test-app", name: "Test App" }), icon: pngIcon });
    const res = await POST(install({ appId: "test-app" }));
    expect(res.status).toBe(200);
    expect(installedRef()).toBe("test-app");
  });

  it("reports a CLI 'Skill not found' as a non-retryable 404, not 'please try again'", async () => {
    exec.mockRejectedValue(new Error("Command failed: /usr/local/bin/openclaw skills install @someone/test-app --force\nClawHub /api/v1/skills/test-app/install failed (404): Skill not found"));
    const res = await POST(install({ appId: "test-app" }));
    const body = await res.json();
    expect(res.status).toBe(404);
    expect(body.ok).toBe(false);
    expect(body.clawhub).toMatchObject({ success: false, code: "not_found", retryable: false, rateLimited: false });
    expect(body.clawhub.error).not.toMatch(/try again/i);
    expect(body.clawhub.error).not.toContain("/usr/local/bin");
  });

  it("maps a blocked or review-required release honestly and does not retry it", async () => {
    exec.mockRejectedValue(new Error("Install cancelled; rerun with --acknowledge-clawhub-risk to continue after reviewing the warning."));
    let body = await (await POST(install({ appId: "test-app" }))).json();
    expect(body.clawhub).toMatchObject({ code: "review_required", retryable: false });
    expect(body.clawhub.error).toContain("openclaw skills install @someone/test-app --acknowledge-clawhub-risk");

    exec.mockRejectedValue(new Error("ClawHub blocked this release; install was not started."));
    body = await (await POST(install({ appId: "test-app" }))).json();
    expect(body.clawhub).toMatchObject({ code: "blocked", retryable: false });
  });

  it("maps a ClawHub 5xx and a killed subprocess as retryable", async () => {
    exec.mockRejectedValue(new Error("ClawHub /api/v1/skills/test-app/install failed (503): unavailable"));
    let res = await POST(install({ appId: "test-app" }));
    expect(res.status).toBe(502);
    expect((await res.json()).clawhub).toMatchObject({ code: "upstream", retryable: true });

    exec.mockRejectedValue(Object.assign(new Error("Command failed: openclaw"), { killed: true, signal: "SIGTERM" }));
    res = await POST(install({ appId: "test-app" }));
    expect(res.status).toBe(504);
    expect((await res.json()).clawhub).toMatchObject({ code: "timeout", retryable: true });
  });

  it("refuses a config it could not read as retryable, not as a device without OpenClaw", async () => {
    // openclawAppsGuard() only proves the ACTIVE HARNESS is openclaw, so a
    // momentarily unreadable openclaw.json — the in-place `openclaw config
    // set` rewrite, an EACCES — reaches this route on exactly the boxes that
    // have skills. It used to answer "This device has no OpenClaw skills
    // directory to install into": untrue, and without the `ok:false`/`code`/
    // `retryable` every other failure of this route carries, so the Store
    // could not tell the owner to try again.
    const { openclawSkillRoot } = await import("@/lib/openclaw-config");
    vi.mocked(openclawSkillRoot).mockImplementation(() => { throw new ConfigUnreadable(); });

    const res = await POST(install({ appId: "test-app" }));

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      ok: false,
      code: "config_unreadable",
      retryable: true,
      appId: "test-app",
    });
    expect(exec).not.toHaveBeenCalled();
  });

  it("downloads the icon only after the install succeeded", async () => {
    exec.mockRejectedValue(new Error("ClawHub /api/v1/skills/test-app/install failed (404): Skill not found"));
    await POST(install({ appId: "test-app" }));
    expect(writeFile).not.toHaveBeenCalled();
    expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith(STORE_ICONS))).toBe(false);

    exec.mockResolvedValue({ stdout: "installed", stderr: "" });
    const body = await (await POST(install({ appId: "test-app" }))).json();
    expect(body.iconSaved).toBe(true);
    expect(writeFile).toHaveBeenCalledTimes(1);
  });

  it("records the store's developer in the installed meta, as a UI install does", async () => {
    await POST(install({ appId: "test-app" }));
    const { setMany } = await import("@/lib/config-store");
    const written = vi.mocked(setMany).mock.calls[0][0] as Record<string, Record<string, unknown>>;
    expect(written["pref:installed_meta"]["test-app"]).toMatchObject({ name: "Test App", developer: "someone" });
  });

  it("handles icon download failure gracefully", async () => {
    upstream({
      clawhub: jsonResponse(200, { owner: { handle: "someone" } }),
      store: jsonResponse(200, { slug: "test-app", name: "Test App" }),
      icon: jsonResponse(404, null),
    });
    const res = await POST(install({ appId: "test-app" }));
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.iconSaved).toBe(false);
  });

  it("does not save a 200 icon answer that is not a PNG, or one larger than an icon", async () => {
    // The icon route serves the saved file as image/png from then on, so an
    // error page answered 200 would be the app's icon for good.
    for (const icon of [
      () => new Response("<html><body>Not found</body></html>", { status: 200 }),
      () => new Response(new Uint8Array(16), { status: 200, headers: { "Content-Length": String(1024 * 1024 + 1) } }),
    ]) {
      writeFile.mockClear();
      upstream({
        clawhub: jsonResponse(200, { owner: { handle: "someone" } }),
        store: jsonResponse(200, { slug: "test-app", name: "Test App" }),
        icon,
      });
      const body = await (await POST(install({ appId: "test-app" }))).json();
      expect(body.ok).toBe(true);
      expect(body.iconSaved).toBe(false);
      expect(writeFile).not.toHaveBeenCalled();
    }
  });

  // TASK-3160: a Store plugin installs the OpenClaw way, by its package.
  describe("plugins", () => {
    const plugin = (ref: unknown) => install({ appId: "openclaw-whatsapp-plugin", kind: "plugin", ref });

    it("runs `openclaw plugins install <package>` with no consent or force flag, and skips the skill lookup", async () => {
      const { readConfig } = await import("@/lib/openclaw-config");
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: { whatsapp: { enabled: true } } } });
      exec.mockResolvedValue({ stdout: "Installed plugin: whatsapp", stderr: "" });
      const res = await POST(plugin("@openclaw/whatsapp"));
      const body = await res.json();
      expect(res.status).toBe(200);
      expect(body).toMatchObject({ ok: true, appId: "openclaw-whatsapp-plugin", ref: "@openclaw/whatsapp", kind: "plugin" });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0][1]).toEqual(["plugins", "install", "@openclaw/whatsapp"]);
      expect(mockFetch.mock.calls.some(([url]) => String(url).startsWith(CLAWHUB))).toBe(false);
    });

    it("records the package in the installed meta, which apps/uninstall removes it by", async () => {
      await POST(plugin("@openclaw/whatsapp"));
      const { setMany } = await import("@/lib/config-store");
      const written = vi.mocked(setMany).mock.calls[0][0] as Record<string, Record<string, unknown>>;
      expect(written["pref:installed_meta"]["openclaw-whatsapp-plugin"]).toMatchObject({ kind: "plugin", ref: "@openclaw/whatsapp" });
      expect(written["pref:installed_apps"]).toEqual(["openclaw-whatsapp-plugin"]);
    });

    it.each([
      ["a missing ref", undefined],
      ["upper case", "@OpenClaw/whatsapp"],
      ["a flag", "--force"],
      ["a leading dash", "-x"],
      ["a path", "../evil"],
      ["a source prefix", "npm:evil"],
      ["two scopes", "@a/b/c"],
      ["a version selector", "@openclaw/whatsapp@1.0.0"],
      ["a git url", "git:github.com/x/y"],
    ])("rejects %s as the plugin ref without running the CLI", async (_label, ref) => {
      const res = await POST(plugin(ref));
      expect(res.status).toBe(400);
      expect(exec).not.toHaveBeenCalled();
    });

    it("accepts an unscoped package and refuses an unknown kind", async () => {
      expect((await POST(plugin("lossless-claw"))).status).toBe(200);
      expect(exec.mock.calls[0][1]).toEqual(["plugins", "install", "lossless-claw"]);
      expect((await POST(install({ appId: "x", kind: "server", ref: "x" }))).status).toBe(400);
    });

    it("maps the CLI's failures the way a skill's are mapped, in a plugin's words", async () => {
      exec.mockRejectedValue(new Error("Command failed: /usr/local/bin/openclaw plugins install @openclaw/nope\nPackage not found on ClawHub."));
      let res = await POST(plugin("@openclaw/nope"));
      let body = await res.json();
      expect(res.status).toBe(404);
      expect(body.clawhub).toMatchObject({ code: "not_found", retryable: false });
      expect(body.error).toBe('ClawHub has no plugin named "@openclaw/nope".');

      exec.mockRejectedValue(new Error("Plugin capabilities require --accept-capabilities or interactive confirmation."));
      res = await POST(plugin("@openclaw/whatsapp"));
      body = await res.json();
      expect(res.status).toBe(422);
      expect(body.clawhub).toMatchObject({ code: "review_required", retryable: false });
      expect(body.error).toContain("openclaw plugins install @openclaw/whatsapp");
      expect(body.error).not.toContain("--accept-capabilities");
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("enables a plugin OpenClaw installed switched off (an earlier uninstall's marker), by its id", async () => {
      const { readConfig } = await import("@/lib/openclaw-config");
      exec.mockResolvedValue({ stdout: "Installed plugin: whatsapp\nApplied in Gateway generation 3.", stderr: "" });
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: { whatsapp: { enabled: false } } } });
      let body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(exec.mock.calls.map((c) => c[1])).toEqual([["plugins", "install", "@openclaw/whatsapp"], ["plugins", "enable", "whatsapp"]]);
      expect(body.ok).toBe(true);
      expect(body.enabled).toBeUndefined();

      // Enabled already: nothing more to run.
      exec.mockClear();
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: { whatsapp: { enabled: true } } } });
      await POST(plugin("@openclaw/whatsapp"));
      expect(exec).toHaveBeenCalledTimes(1);

      // One OpenClaw will not enable stays installed, and the answer says how to turn it on.
      exec.mockClear();
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: { whatsapp: { enabled: false } } } });
      exec.mockResolvedValueOnce({ stdout: "Installed plugin: whatsapp", stderr: "" }).mockRejectedValueOnce(new Error("requires config"));
      body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(body).toMatchObject({ ok: true, enabled: false });
      expect(body.detail).toContain("openclaw plugins enable whatsapp");
    });

    it("records the package even over meta an earlier install left", async () => {
      const { getAll, setMany } = await import("@/lib/config-store");
      vi.mocked(getAll).mockResolvedValueOnce({
        "pref:installed_apps": ["openclaw-whatsapp-plugin"],
        "pref:installed_meta": { "openclaw-whatsapp-plugin": { name: "WhatsApp", color: "#000", iconUrl: "x" } },
      });
      await POST(plugin("@openclaw/whatsapp"));
      const written = vi.mocked(setMany).mock.calls[0][0] as Record<string, Record<string, unknown>>;
      expect(written["pref:installed_meta"]["openclaw-whatsapp-plugin"]).toEqual({ name: "WhatsApp", color: "#000", iconUrl: "x", kind: "plugin", ref: "@openclaw/whatsapp" });
    });

    it("answers a plugin that is already on the box as installed, and says so when its state cannot be read", async () => {
      // Every call refuses, the plugin list as well.
      exec.mockRejectedValue(new Error("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)"));
      const res = await POST(plugin("@openclaw/whatsapp"));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({ ok: true, enabled: false });
      expect(body.detail).toContain("openclaw plugins list");
    });

    it("looks a freshly installed plugin up by its package when the output does not name it", async () => {
      exec
        .mockResolvedValueOnce({ stdout: "Applied in Gateway generation 4.", stderr: "" })
        .mockResolvedValueOnce({ stdout: JSON.stringify({ plugins: [{ id: "whatsapp", name: "@openclaw/whatsapp" }] }), stderr: "" })
        .mockResolvedValueOnce({ stdout: "", stderr: "" });
      const body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(exec.mock.calls.map((c) => c[1])).toEqual([["plugins", "install", "@openclaw/whatsapp"], ["plugins", "list", "--json"], ["plugins", "enable", "whatsapp"]]);
      expect(body).toMatchObject({ ok: true });
      expect(body.enabled).toBeUndefined();
    });

    it("enables a plugin already on the box, by the id its package is listed under", async () => {
      const { readConfig } = await import("@/lib/openclaw-config");
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: { whatsapp: { enabled: false } } } });
      // What the CLI lists: `name` is the manifest's display name, so the row is
      // found by the folder the refusal named.
      const listed = JSON.stringify({ plugins: [
        { id: "matrix", name: "Matrix", rootDir: "/home/clawbox/.openclaw/extensions/matrix" },
        { id: "whatsapp", name: "WhatsApp", rootDir: "/home/clawbox/.openclaw/extensions/whatsapp" },
      ] });
      exec
        .mockRejectedValueOnce(new Error("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)"))
        .mockResolvedValueOnce({ stdout: listed, stderr: "" })
        .mockResolvedValueOnce({ stdout: "", stderr: "" });
      let body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(exec.mock.calls.map((c) => c[1])).toEqual([["plugins", "install", "@openclaw/whatsapp"], ["plugins", "list", "--json"], ["plugins", "enable", "whatsapp"]]);
      expect(body).toMatchObject({ ok: true });
      expect(body.enabled).toBeUndefined();
      expect(body.clawhub.output).toBe("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)");

      // OpenClaw would not: installed, off, and how to turn it on.
      exec.mockReset();
      exec
        .mockRejectedValueOnce(new Error("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)"))
        .mockResolvedValueOnce({ stdout: listed, stderr: "" })
        .mockRejectedValueOnce(new Error("requires config"));
      body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(body).toMatchObject({ ok: true, enabled: false });
      expect(body.detail).toContain("openclaw plugins enable whatsapp");

      // A list that names neither its folder nor its package: not reported as switched on.
      exec.mockReset();
      exec
        .mockRejectedValueOnce(new Error("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)"))
        .mockResolvedValueOnce({ stdout: JSON.stringify({ plugins: [] }), stderr: "" });
      body = await (await POST(plugin("@openclaw/whatsapp"))).json();
      expect(body).toMatchObject({ ok: true, enabled: false });
      expect(body.detail).toContain("openclaw plugins list");
      expect(exec.mock.calls.map((c) => c[1])).not.toContainEqual(["plugins", "enable", "whatsapp"]);
    });

    it("takes the row in the refused folder over an earlier row whose name is the package", async () => {
      const { readConfig } = await import("@/lib/openclaw-config");
      vi.mocked(readConfig).mockResolvedValue({ plugins: { entries: {} } });
      const listed = JSON.stringify({ plugins: [
        { id: "wa-fork", name: "@openclaw/whatsapp", rootDir: "/home/clawbox/.openclaw/extensions/wa-fork" },
        { id: "whatsapp", name: "WhatsApp", rootDir: "/home/clawbox/.openclaw/extensions/whatsapp" },
      ] });
      exec
        .mockRejectedValueOnce(new Error("plugin already exists: /home/clawbox/.openclaw/extensions/whatsapp (delete it first)"))
        .mockResolvedValueOnce({ stdout: listed, stderr: "" })
        .mockResolvedValueOnce({ stdout: "", stderr: "" });
      await POST(plugin("@openclaw/whatsapp"));
      expect(exec.mock.calls.map((c) => c[1])).toEqual([["plugins", "install", "@openclaw/whatsapp"], ["plugins", "list", "--json"], ["plugins", "enable", "whatsapp"]]);
    });

    it("gives a plugin install three minutes (88 s on a Nano), and a skill install still one", async () => {
      exec.mockResolvedValue({ stdout: "Installed plugin: whatsapp", stderr: "" });
      await POST(plugin("@openclaw/whatsapp"));
      expect(exec.mock.calls[0][1]).toEqual(["plugins", "install", "@openclaw/whatsapp"]);
      expect(exec.mock.calls[0][2]).toMatchObject({ timeout: 180_000 });
      exec.mockClear();
      await POST(install({ appId: "test-app" }));
      const skill = exec.mock.calls.find((c) => (c[1] as string[])[0] === "skills");
      expect(skill?.[2]).toMatchObject({ timeout: 60_000 });
    });
  });
});
