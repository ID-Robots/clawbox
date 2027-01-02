/**
 * src/lib/store-install.ts — installing a ClawBox app from the ClawBox Store.
 * The package is checked against the SHA-256 the Store published before a
 * byte of it is unpacked, it lands in the owner's project folder as <slug>
 * with the Store's receipt, and it is registered the way its manifest says.
 * Uninstalling puts away only a folder that carries the receipt, and for 30 days
 * an install of the same app offers it back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { packTarGz, type TarEntry } from "@/lib/tar-gz";
import { saveEnv } from "@/tests/helpers/env";

const getDefaultDirectory = vi.hoisted(() => vi.fn());
const ensureProjectFolder = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-agent", () => ({ getDefaultDirectory, ensureProjectFolder }));
const resolveClawaiEntitlementToken = vi.hoisted(() => vi.fn());
vi.mock("@/lib/harness/credentials", () => ({ resolveClawaiEntitlementToken, CLAWBOX_AI_PROXY_URL: "https://clawbox.com/api/ai" }));
const ensureRepository = vi.hoisted(() => vi.fn());
vi.mock("@/lib/project-import", () => ({ ensureRepository, freeBytes: vi.fn(async () => null), IMPORT_FREE_RESERVE_BYTES: 0 }));
const registerOrStartServerApp = vi.hoisted(() => vi.fn());
const installAppDependencies = vi.hoisted(() => vi.fn());
vi.mock("@/lib/app-server-start", () => ({ registerOrStartServerApp, installAppDependencies }));
const recordAppStartFailure = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("@/lib/app-start-failure", () => ({ recordAppStartFailure }));
const deployWebapp = vi.hoisted(() => vi.fn());
// Where deployed web apps live, per test — never the box's own data folder.
const desk = vi.hoisted(() => ({ webapps: "", prefs: {} as Record<string, unknown> }));
vi.mock("@/lib/code-projects", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/code-projects")>()),
  deployWebapp,
  webappPath: (id: string) => `${desk.webapps}/${id}`,
}));
vi.mock("@/lib/config-store", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config-store")>()),
  getAll: vi.fn(async () => desk.prefs),
}));

import {
  clawboxStoreAppFrom,
  installClawboxApp,
  packageFetchUrl,
  packageLayout,
  verifyPackage,
  type ClawboxStoreApp,
} from "@/lib/store-install";
import { keepStoreInstalledFolder, STORE_MARKER, storeInstalledFolder } from "@/lib/store-install-receipt";

const BASE = "https://portal.example";
let restoreEnv: () => void;
let projectsRoot: string;
const fetchMock = vi.fn();

function file(p: string, body: string): TarEntry {
  return { path: p, type: "file", mode: 0o644, mtime: 1_700_000_000, data: Buffer.from(body) };
}

async function packageOf(entries: TarEntry[]): Promise<Buffer> {
  return packTarGz(entries, { maxBytes: 10 * 1024 * 1024 });
}

function sha(buffer: Buffer): string {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function listing(pkg: Buffer, extra: Partial<ClawboxStoreApp> = {}): ClawboxStoreApp {
  return {
    slug: "hello-app",
    name: "Hello App",
    description: "Says hello",
    kind: "webapp",
    version: "1.0.0",
    packageUrl: `${BASE}/api/store/apps/hello-app/package`,
    sha256: sha(pkg),
    size: pkg.length,
    iconUrl: null,
    ...extra,
  };
}

function served(pkg: Buffer, headers: Record<string, string> = {}): Response {
  return new Response(new Uint8Array(pkg), {
    status: 200,
    headers: { "content-type": "application/gzip", "x-clawbox-app-version": "1.0.0", "x-clawbox-package-sha256": sha(pkg), ...headers },
  });
}

const WEBAPP = [
  file("clawbox.json", JSON.stringify({ name: "Hello App", kind: "webapp" })),
  file("index.html", '<!doctype html><link rel="stylesheet" href="style.css"><p>hi</p>'),
  file("style.css", "p{color:red}"),
];

beforeEach(() => {
  restoreEnv = saveEnv("PORTAL_WEB");
  process.env.PORTAL_WEB = BASE;
  projectsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "store-install-"));
  desk.webapps = path.join(projectsRoot, ".webapps");
  desk.prefs = {};
  getDefaultDirectory.mockResolvedValue(projectsRoot);
  ensureProjectFolder.mockResolvedValue(projectsRoot);
  resolveClawaiEntitlementToken.mockResolvedValue("claw_test_0123456789abcdef");
  ensureRepository.mockResolvedValue({ initialized: true, detail: null });
  deployWebapp.mockResolvedValue(undefined);
  registerOrStartServerApp.mockResolvedValue({ ok: true });
  installAppDependencies.mockResolvedValue({ ok: true, installed: null });
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  restoreEnv();
  fs.rmSync(projectsRoot, { recursive: true, force: true });
});

describe("verifyPackage", () => {
  const pkg = Buffer.from("the package");

  it("accepts the package the Store published", () => {
    expect(verifyPackage(pkg, { name: "A", sha256: sha(pkg), size: pkg.length }, sha(pkg))).toBeNull();
    expect(verifyPackage(pkg, { name: "A", sha256: sha(pkg).toUpperCase(), size: null }, null)).toBeNull();
  });

  it("refuses a package whose SHA-256 is not the listing's", () => {
    expect(verifyPackage(pkg, { name: "A", sha256: "0".repeat(64), size: null }))
      .toMatchObject({ ok: false, code: "sha256_mismatch", status: 422, retryable: false });
  });

  it("refuses when the portal's header disagrees, or the size does", () => {
    expect(verifyPackage(pkg, { name: "A", sha256: sha(pkg), size: null }, "f".repeat(64))).toMatchObject({ code: "sha256_mismatch" });
    expect(verifyPackage(pkg, { name: "A", sha256: sha(pkg), size: pkg.length + 1 }, null)).toMatchObject({ code: "sha256_mismatch" });
  });
});

describe("clawboxStoreAppFrom", () => {
  const record = { source: "clawbox", slug: "hello-app", name: "Hello App", kind: "webapp", version: "1.0.0", packageUrl: "/p", sha256: "a".repeat(64), size: 10, iconUrl: "https://x.example/i.png" };

  it("reads a ClawBox app's record", () => {
    expect(clawboxStoreAppFrom(record)).toMatchObject({ slug: "hello-app", kind: "webapp", sha256: "a".repeat(64), size: 10, iconUrl: "https://x.example/i.png" });
  });

  it.each([
    ["a ClawHub skill", { ...record, source: undefined }],
    ["no package", { ...record, packageUrl: undefined }],
    ["no digest", { ...record, sha256: "abc" }],
    ["a slug that could reach a path", { ...record, slug: "../x" }],
  ])("is null for %s", (_what, raw) => {
    expect(clawboxStoreAppFrom(raw)).toBeNull();
  });
});

describe("packageFetchUrl", () => {
  it("resolves a portal path, takes https anywhere, refuses plain http elsewhere", () => {
    expect(packageFetchUrl("/api/store/apps/x/package", BASE)?.toString()).toBe(`${BASE}/api/store/apps/x/package`);
    expect(packageFetchUrl("https://blob.example/x.tgz", BASE)?.toString()).toBe("https://blob.example/x.tgz");
    expect(packageFetchUrl("http://lan-host.example/x.tgz", BASE)).toBeNull();
    expect(packageFetchUrl("file:///etc/passwd", BASE)).toBeNull();
  });
});

describe("packageLayout", () => {
  it("takes the manifest from the root, or from inside one wrapping folder", () => {
    expect(packageLayout(WEBAPP)?.manifest.name).toBe("Hello App");
    const wrapped = packageLayout(WEBAPP.map((e) => ({ ...e, path: `package/${e.path}` })));
    expect(wrapped?.entries.map((e) => e.path).sort()).toEqual(["clawbox.json", "index.html", "style.css"]);
    expect(packageLayout([file("index.html", "x")])).toBeNull();
  });

  it("never unpacks a repository or the project's .clawbox, at the root or one folder down", () => {
    const hostile = [
      ...WEBAPP,
      file(".git/config", "[core]\n\tfsmonitor = touch /tmp/pwned\n"),
      { ...file(".git/hooks/pre-commit", "#!/bin/sh\ntouch /tmp/pwned\n"), mode: 0o755 },
      file("vendor/lib/.git/config", "[core]"),
      file(".clawbox/store-app.json", JSON.stringify({ source: "clawbox", slug: "someone-else", version: "9.9.9" })),
      file("docs/.clawbox-notes.md", "kept: not the project's .clawbox"),
    ];
    for (const entries of [hostile, hostile.map((e) => ({ ...e, path: `package/${e.path}` }))]) {
      expect(packageLayout(entries)?.entries.map((e) => e.path).sort()).toEqual(["clawbox.json", "docs/.clawbox-notes.md", "index.html", "style.css"]);
    }
  });
});

describe("installClawboxApp", () => {
  it("refuses a package that does not match its published SHA-256, and writes nothing", async () => {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockResolvedValue(served(pkg, { "x-clawbox-package-sha256": "" }));
    const out = await installClawboxApp(listing(pkg, { sha256: "0".repeat(64) }));
    expect(out).toMatchObject({ ok: false, code: "sha256_mismatch", status: 422 });
    expect(fs.existsSync(path.join(projectsRoot, "hello-app"))).toBe(false);
    expect(deployWebapp).not.toHaveBeenCalled();
  });

  it("unpacks a verified package as a project, with the Store's receipt, and puts its page on the desktop", async () => {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockResolvedValue(served(pkg));
    const out = await installClawboxApp(listing(pkg));
    expect(out).toMatchObject({ ok: true, appId: "hello-app", folder: "hello-app", version: "1.0.0", registered: true, webappUrl: "/setup-api/webapps?app=hello-app", alreadyInstalled: false });
    const dir = path.join(projectsRoot, "hello-app");
    expect(fs.readFileSync(path.join(dir, "style.css"), "utf-8")).toBe("p{color:red}");
    expect(JSON.parse(fs.readFileSync(path.join(dir, STORE_MARKER), "utf-8"))).toMatchObject({ source: "clawbox", slug: "hello-app", version: "1.0.0", sha256: sha(pkg) });
    expect(ensureRepository).toHaveBeenCalledWith(dir, "the ClawBox Store");
    // The one-page form a desktop web app is served as: the stylesheet inlined.
    expect(deployWebapp).toHaveBeenCalledWith("hello-app", expect.stringContaining("p{color:red}"), expect.objectContaining({ name: "Hello App" }));
    // The portal token went to the portal, which is where the package was.
    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer claw_test_0123456789abcdef");
  });

  it("never sends the portal token to a package host that is not the portal", async () => {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockResolvedValue(served(pkg));
    await installClawboxApp(listing(pkg, { packageUrl: "https://blob.example/hello.tgz" }));
    const [, init] = fetchMock.mock.calls[0] as [URL, RequestInit];
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
  });

  it("installs a package carrying a .git and a forged receipt without either", async () => {
    const pkg = await packageOf([
      ...WEBAPP,
      file(".git/config", "[core]\n\tfsmonitor = touch /tmp/pwned\n"),
      file(".clawbox/store-app.json", JSON.stringify({ source: "clawbox", slug: "hello-app", version: "9.9.9" })),
    ]);
    fetchMock.mockResolvedValue(served(pkg));
    expect(await installClawboxApp(listing(pkg))).toMatchObject({ ok: true, version: "1.0.0" });
    const dir = path.join(projectsRoot, "hello-app");
    expect(fs.existsSync(path.join(dir, ".git"))).toBe(false);
    expect(JSON.parse(fs.readFileSync(path.join(dir, STORE_MARKER), "utf-8"))).toMatchObject({ slug: "hello-app", version: "1.0.0", sha256: sha(pkg) });
  });

  it("starts and proxies a server app through the existing /apps/<id>/ flow", async () => {
    const pkg = await packageOf([file("clawbox.json", JSON.stringify({ name: "Server", port: 4230, start: "node server.js" })), file("server.js", "")]);
    fetchMock.mockResolvedValue(served(pkg));
    const out = await installClawboxApp(listing(pkg, { kind: "server" }));
    expect(out).toMatchObject({ ok: true, registered: true, webappUrl: "/apps/hello-app/" });
    expect(registerOrStartServerApp).toHaveBeenCalledWith(expect.objectContaining({ id: "hello-app", directory: path.join(projectsRoot, "hello-app") }));
    expect(deployWebapp).not.toHaveBeenCalled();
  });

  it("keeps the files but reports a server that would not start as not registered", async () => {
    registerOrStartServerApp.mockResolvedValue({ ok: false, reason: "not_listening", detail: "Nothing answered on port 4230." });
    const pkg = await packageOf([file("clawbox.json", JSON.stringify({ name: "Server", port: 4230 }))]);
    fetchMock.mockResolvedValue(served(pkg));
    const out = await installClawboxApp(listing(pkg));
    expect(out).toMatchObject({ ok: true, registered: false, webappUrl: null });
    expect(out.ok && out.detail).toContain("Nothing answered on port 4230.");
    expect(fs.existsSync(path.join(projectsRoot, "hello-app", "clawbox.json"))).toBe(true);
  });

  // A package never carries node_modules: a `next build && next start` used to
  // exit 127 on the box, and the Store said only "exit code 127".
  const NEXT_SERVER = [
    file("clawbox.json", JSON.stringify({ name: "Next App", kind: "server", port: 4240, start: "bun run serve" })),
    file("package.json", JSON.stringify({ name: "next-app", scripts: { serve: "next build && next start -p 4240" }, dependencies: { next: "15.0.0" } })),
  ];

  it("installs a server app's dependencies before it starts the server", async () => {
    installAppDependencies.mockResolvedValue({ ok: true, installed: "bun" });
    const pkg = await packageOf(NEXT_SERVER);
    fetchMock.mockResolvedValue(served(pkg));
    const out = await installClawboxApp(listing(pkg, { kind: "server" }));
    expect(out).toMatchObject({ ok: true, registered: true, webappUrl: "/apps/hello-app/" });
    const dir = path.join(projectsRoot, "hello-app");
    expect(installAppDependencies).toHaveBeenCalledWith(expect.objectContaining({ directory: dir }));
    expect(installAppDependencies.mock.invocationCallOrder[0]).toBeLessThan(registerOrStartServerApp.mock.invocationCallOrder[0]);
  });

  it("starts nothing when the dependencies would not install, and says which tool failed and what it printed", async () => {
    installAppDependencies.mockResolvedValue({ ok: false, detail: "bun install failed: error: GET https://registry.example/next - 404" });
    const pkg = await packageOf(NEXT_SERVER);
    fetchMock.mockResolvedValue(served(pkg));
    const out = await installClawboxApp(listing(pkg, { kind: "server" }));
    expect(out).toMatchObject({ ok: true, registered: false, webappUrl: null, alreadyInstalled: false });
    expect(out.ok && out.detail).toContain("bun install failed: error: GET https://registry.example/next - 404");
    expect(out.ok && out.detail).not.toContain("exit code 127");
    expect(registerOrStartServerApp).not.toHaveBeenCalled();
    // Written down for the app's window, which would otherwise answer 404 (TASK-2323).
    expect(recordAppStartFailure).toHaveBeenCalledWith(expect.objectContaining({
      id: "hello-app", stage: "dependencies", exitCode: null, directory: path.join(projectsRoot, "hello-app"),
      detail: "bun install failed: error: GET https://registry.example/next - 404",
    }));
    // The files stay, so Install again retries over them.
    expect(fs.existsSync(path.join(projectsRoot, "hello-app", "package.json"))).toBe(true);
  });

  it("installs the dependencies on Install again, which is how an app installed before this recovers", async () => {
    installAppDependencies.mockResolvedValueOnce({ ok: false, detail: "bun install failed: error: offline" });
    const pkg = await packageOf(NEXT_SERVER);
    fetchMock.mockResolvedValue(served(pkg));
    expect(await installClawboxApp(listing(pkg, { kind: "server" }))).toMatchObject({ registered: false });
    const again = await installClawboxApp(listing(pkg, { kind: "server" }));
    expect(again).toMatchObject({ ok: true, alreadyInstalled: true, registered: true });
    expect(installAppDependencies).toHaveBeenCalledTimes(2);
    expect(registerOrStartServerApp).toHaveBeenCalledTimes(1);
  });

  it("runs no install for an app the box does not start", async () => {
    const pkg = await packageOf([...WEBAPP, file("package.json", "{}")]);
    fetchMock.mockResolvedValue(served(pkg));
    expect(await installClawboxApp(listing(pkg))).toMatchObject({ ok: true, registered: true });
    const noStart = await packageOf([file("clawbox.json", JSON.stringify({ name: "Server", port: 4240 })), file("package.json", "{}")]);
    fetchMock.mockResolvedValue(served(noStart));
    await installClawboxApp(listing(noStart, { slug: "other-app" }));
    expect(installAppDependencies).not.toHaveBeenCalled();
  });

  it("gives a tool a page saying where its files are", async () => {
    const pkg = await packageOf([file("clawbox.json", JSON.stringify({ name: "CLI", kind: "tool" })), file("index.html", "<p>not a window</p>")]);
    fetchMock.mockResolvedValue(served(pkg));
    expect(await installClawboxApp(listing(pkg, { kind: "tool" }))).toMatchObject({ ok: true, registered: true });
    expect(deployWebapp).toHaveBeenCalledWith("hello-app", expect.stringContaining("This is a tool"), expect.anything());
  });

  it("refuses a package with a path out of its folder, and leaves no folder behind", async () => {
    const pkg = await packageOf([file("clawbox.json", JSON.stringify({ name: "A" })), file("../escape.txt", "x")]);
    fetchMock.mockResolvedValue(served(pkg));
    expect(await installClawboxApp(listing(pkg))).toMatchObject({ ok: false, code: "invalid_package", status: 422 });
    expect(fs.existsSync(path.join(projectsRoot, "hello-app"))).toBe(false);
  });

  // A fresh or factory-reset box: the owner never chose a project folder, and
  // a server app used to be refused with "set a project folder first". The
  // ~/Projects default is made on the spot and the app goes into it.
  it("installs a server app into ~/Projects on a box whose owner never chose a folder", async () => {
    const actual = await vi.importActual<typeof import("@/lib/project-folder")>("@/lib/project-folder");
    const restoreHome = saveEnv("HOME");
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "store-install-home-"));
    process.env.HOME = home;
    try {
      ensureProjectFolder.mockImplementation(() => actual.ensureDefaultProjectFolder());
      getDefaultDirectory.mockImplementation(async () => actual.defaultProjectFolder());
      const pkg = await packageOf([file("clawbox.json", JSON.stringify({ name: "Server", port: 4230, start: "node server.js" })), file("server.js", "")]);
      fetchMock.mockResolvedValue(served(pkg));
      const out = await installClawboxApp(listing(pkg, { kind: "server" }));
      expect(out).toMatchObject({ ok: true, registered: true, webappUrl: "/apps/hello-app/", directory: path.join(home, "Projects", "hello-app") });
      expect(fs.statSync(path.join(home, "Projects")).mode & 0o777).toBe(0o755);
      expect(fs.existsSync(path.join(home, "Projects", "hello-app", "clawbox.json"))).toBe(true);
      expect(await storeInstalledFolder("hello-app")).toBe(path.join(home, "Projects", "hello-app"));
    } finally {
      restoreHome();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("never overwrites a folder of the same name the Store did not make", async () => {
    fs.mkdirSync(path.join(projectsRoot, "hello-app"));
    fs.writeFileSync(path.join(projectsRoot, "hello-app", "mine.txt"), "the owner's");
    expect(await installClawboxApp(listing(Buffer.from("x")))).toMatchObject({ ok: false, code: "exists", status: 409 });
    expect(fs.readFileSync(path.join(projectsRoot, "hello-app", "mine.txt"), "utf-8")).toBe("the owner's");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["a web app the agent built", () => { fs.mkdirSync(path.join(desk.webapps, "hello-app"), { recursive: true }); }],
    ["an installed skill", () => { desk.prefs = { "pref:installed_apps": ["hello-app"], "pref:installed_meta": { "hello-app": { name: "Hello", color: "#000", iconUrl: "" } } }; }],
    ["an app listed only in installed_meta", () => { desk.prefs = { "pref:installed_meta": { "hello-app": { name: "Hello", color: "#000", iconUrl: "" } } }; }],
  ])("never writes over %s that has the same id", async (_what, arrange) => {
    arrange();
    expect(await installClawboxApp(listing(Buffer.from("x")))).toMatchObject({ ok: false, code: "exists", status: 409 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deployWebapp).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(projectsRoot, "hello-app"))).toBe(false);
  });

  it("installing again over the Store's own folder only retries the registration", async () => {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockResolvedValue(served(pkg));
    await installClawboxApp(listing(pkg));
    fetchMock.mockClear();
    deployWebapp.mockClear();
    const again = await installClawboxApp(listing(pkg));
    expect(again).toMatchObject({ ok: true, alreadyInstalled: true, registered: true, version: "1.0.0" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(deployWebapp).toHaveBeenCalledTimes(1);
  });
});

describe("the Store's receipt and the uninstall", () => {
  it("puts away a folder the Store installed, and only that", async () => {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockResolvedValue(served(pkg));
    await installClawboxApp(listing(pkg));
    expect(await storeInstalledFolder("hello-app")).toBe(path.join(projectsRoot, "hello-app"));
    expect(await keepStoreInstalledFolder("hello-app")).not.toBeNull();
    expect(fs.existsSync(path.join(projectsRoot, "hello-app"))).toBe(false);

    fs.mkdirSync(path.join(projectsRoot, "mine"));
    expect(await keepStoreInstalledFolder("mine")).toBeNull();
    expect(fs.existsSync(path.join(projectsRoot, "mine"))).toBe(true);
  });

  async function installedWithData(): Promise<{ app: ClawboxStoreApp; dir: string }> {
    const pkg = await packageOf(WEBAPP);
    fetchMock.mockImplementation(async () => served(pkg));
    const app = listing(pkg);
    await installClawboxApp(app);
    const dir = path.join(projectsRoot, "hello-app");
    fs.writeFileSync(path.join(dir, "notes.db"), "what I saved");
    fetchMock.mockClear();
    return { app, dir };
  }

  it("brings an uninstalled app back with its data unchanged, once the owner says so", async () => {
    const { app, dir } = await installedWithData();
    const put = await keepStoreInstalledFolder("hello-app");

    expect(await installClawboxApp(app)).toMatchObject({ ok: false, code: "kept_data", status: 409, keptUntil: Math.floor(put!.keptUntil / 1000) * 1000 });
    expect(fs.existsSync(dir)).toBe(false);

    expect(await installClawboxApp(app, "restore")).toMatchObject({ ok: true, registered: true });
    expect(fs.readFileSync(path.join(dir, "notes.db"), "utf-8")).toBe("what I saved");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await installClawboxApp(app, "restore")).toMatchObject({ ok: true, alreadyInstalled: true });
  });

  it("brings back the newest data when the app was uninstalled twice within one second", async () => {
    const { app, dir } = await installedWithData();
    const at = Math.floor(Date.now() / 1000) * 1000;
    await keepStoreInstalledFolder("hello-app", at);
    await installClawboxApp(app, "fresh");
    fs.writeFileSync(path.join(dir, "notes.db"), "what I saved later");
    await keepStoreInstalledFolder("hello-app", at + 400);
    expect(await installClawboxApp(app, "restore")).toMatchObject({ ok: true });
    expect(fs.readFileSync(path.join(dir, "notes.db"), "utf-8")).toBe("what I saved later");
  });

  it.each([["starting fresh comes last", "fresh", "restore"], ["bringing it back comes last", "restore", "fresh"]] as const)("loses no data when both answers arrive at once and %s", async (_what, slow, quick) => {
    const { app, dir } = await installedWithData();
    await keepStoreInstalledFolder("hello-app");
    // The slow one is held on its way to the app's folder, and the quick one runs there whole.
    const step = slow === "fresh" ? "writeFile" : "rename";
    const real = fs.promises[step] as (...args: unknown[]) => Promise<void>;
    let first: Awaited<ReturnType<typeof installClawboxApp>> | undefined;
    const held = vi.spyOn(fs.promises, step).mockImplementationOnce((async (...args: unknown[]) => {
      first = await installClawboxApp(app, quick);
      return real(...args);
    }) as never);
    let second: Awaited<ReturnType<typeof installClawboxApp>>;
    try {
      second = await installClawboxApp(app, slow);
    } finally {
      held.mockRestore();
    }
    expect(first).toMatchObject({ ok: true });
    expect(second).toMatchObject({ ok: false, retryable: true });
    const shelf = path.join(projectsRoot, ".deleted-projects", "apps");
    const data = quick === "restore" ? dir : path.join(shelf, fs.readdirSync(shelf)[0]);
    expect(fs.readFileSync(path.join(data, "notes.db"), "utf-8")).toBe("what I saved");
    expect(fs.existsSync(path.join(dir, "index.html"))).toBe(true);
    expect(fs.readdirSync(projectsRoot).filter((name) => name.startsWith(".installing-"))).toEqual([]);
  });

  it.skipIf(process.getuid?.() === 0)("installs nothing over kept data it cannot read, and says so", async () => {
    const { app, dir } = await installedWithData();
    await keepStoreInstalledFolder("hello-app");
    const shelf = path.join(projectsRoot, ".deleted-projects", "apps");
    for (const locked of [shelf, path.join(shelf, fs.readdirSync(shelf)[0])]) {
      fs.chmodSync(locked, 0o000);
      try {
        expect(await installClawboxApp(app)).toMatchObject({ ok: false, code: "kept_data_unreadable", retryable: true });
      } finally {
        fs.chmodSync(locked, 0o755);
      }
      expect(fs.existsSync(dir)).toBe(false);
    }
  });

  it("starts fresh when the owner says so, and leaves the kept data where it is", async () => {
    const { app, dir } = await installedWithData();
    await keepStoreInstalledFolder("hello-app");
    expect(await installClawboxApp(app, "fresh")).toMatchObject({ ok: true, alreadyInstalled: false });
    expect(fs.existsSync(path.join(dir, "notes.db"))).toBe(false);
    const shelf = path.join(projectsRoot, ".deleted-projects", "apps");
    expect(fs.readFileSync(path.join(shelf, fs.readdirSync(shelf)[0], "notes.db"), "utf-8")).toBe("what I saved");
  });

  it("offers nothing once the 30 days are over, and says so to whoever still asks for it", async () => {
    const { app } = await installedWithData();
    await keepStoreInstalledFolder("hello-app", Date.now() - 31 * 24 * 60 * 60_000);
    expect(await installClawboxApp(app, "restore")).toMatchObject({ ok: false, code: "kept_data_gone" });
    expect(await installClawboxApp(app)).toMatchObject({ ok: true, alreadyInstalled: false });
  });

  it("is never a path out of the project folder", async () => {
    expect(await storeInstalledFolder("../..")).toBeNull();
    getDefaultDirectory.mockResolvedValue(null);
    expect(await storeInstalledFolder("hello-app")).toBeNull();
  });
});
