import fs from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ICON_COLOR_SETS } from "@/lib/icon-colors";
import { saveEnv } from "@/tests/helpers/env";

/**
 * The colours as the desktop shows them (TASK-4313): the real registry, config
 * and store on disk, with only the picture service replaced. webapp-icon.test.ts
 * covers the pick itself.
 */
const mocks = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("@/lib/harness/clawai-images", () => ({ generateClawaiImage: mocks.generate }));
vi.mock("@/lib/harness/credentials", () => ({ hasClawaiToken: async () => linked }));

const VIVID: string[] = ICON_COLOR_SETS.vivid.map((c) => c.hex);
const IDS = Array.from({ length: 12 }, (_, i) => `app-${i}`);

let linked = true;
let root: string;
let restore: () => void;
let projects: typeof import("@/lib/code-projects");
let icons: typeof import("@/lib/webapp-icon");

const json = (...file: string[]) => JSON.parse(fs.readFileSync(path.join(root, "data", ...file), "utf-8"));
const tile = (id: string) => json("config.json")["pref:installed_meta"][id].color as string;
const meta = (id: string) => json("webapps", id, "meta.json").color as string;
/** Each prompt's app and background, in the order they were asked for. */
const drawn = () => (mocks.generate.mock.calls as [string][]).map(([prompt]) => ({
  id: /called "([^"]+)"/.exec(prompt)![1],
  color: /one solid (#\w{6})/.exec(prompt)![1],
}));
/** The colours of the notices pushed to open desktops, newest last. */
const notices = (id: string) => (JSON.parse(json("kv.json")["ui:pending-actions"]) as { appId: string; color: string }[]).filter((n) => n.appId === id).map((n) => n.color);

async function picture(background = "#C2410C"): Promise<{ path: string }> {
  const file = path.join(root, `${Math.random()}.png`);
  fs.writeFileSync(file, await sharp({ create: { width: 4, height: 4, channels: 3, background } }).png().toBuffer());
  return { path: file };
}
async function allDrawn(count: number): Promise<void> {
  await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(count), { timeout: 4_000 });
  await vi.waitFor(() => expect(icons.admittedGenerations()).toBe(0), { timeout: 4_000 });
}
function expectVaried(colors: string[]): void {
  expect(colors).toHaveLength(12);
  for (const color of colors) expect(VIVID).toContain(color);
  expect(new Set(colors).size).toBeGreaterThanOrEqual(6);
  colors.forEach((color, i) => { if (i) expect(color).not.toBe(colors[i - 1]); });
}
/** In the order the desktop lists the apps and in the order of the pictures, with the two the same per app. */
function expectVariedDesktop(): void {
  const shown = json("config.json")["pref:installed_apps"] as string[];
  expectVaried(shown.map(tile));
  expectVaried(drawn().map((d) => d.color));
  for (const { id, color } of drawn()) expect([tile(id), meta(id)]).toEqual([color, color]);
}
const deploy = (id: string, color?: string) => projects.deployWebapp(id, "<p>x</p>", { name: id, color });

beforeEach(async () => {
  vi.resetModules();
  restore = saveEnv("CLAWBOX_ROOT");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "icon-colors-"));
  process.env.CLAWBOX_ROOT = root;
  fs.mkdirSync(path.join(root, "data"));
  linked = true;
  mocks.generate.mockImplementation(async () => picture());
  vi.spyOn(console, "warn").mockImplementation(() => {});
  icons = await import("@/lib/webapp-icon");
  projects = await import("@/lib/code-projects");
});
afterEach(() => {
  restore();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("twelve apps nobody named a colour for", () => {
  it("made at the same moment differ from their neighbours on the desktop and in the queue", async () => {
    await Promise.all(IDS.map((id) => deploy(id)));
    await allDrawn(12);
    expectVariedDesktop();
  });

  it("built from code projects in another order than they were started in", async () => {
    for (const id of IDS) await projects.initProject(id, id, { template: "blank" });
    for (const id of ["app-7", "app-0", "app-6", "app-1", "app-11", "app-5", "app-2", "app-10", "app-4", "app-9", "app-3", "app-8"]) await projects.buildProject(id);
    await allDrawn(12);
    expectVariedDesktop();
  });
});

describe("a colour named after the app was made", () => {
  const NAMED = "#aBc123";
  it("is the picture's too when the app was still waiting its turn", async () => {
    let letGo!: () => void;
    const gate = new Promise<void>((resolve) => { letGo = resolve; });
    mocks.generate.mockImplementationOnce(async () => { await gate; return picture(); });
    await deploy("first");
    await deploy("notes");
    await vi.waitFor(() => expect(icons.admittedGenerations()).toBe(2));
    await deploy("notes", NAMED);
    letGo();
    await allDrawn(2);
    expect(drawn()[1]).toEqual({ id: "notes", color: NAMED });
    expect([tile("notes"), meta("notes"), notices("notes").at(-1)]).toEqual([NAMED, NAMED, NAMED]);
  });

  it.each(["rebuild", "create"])("while its picture was being drawn, by a %s: the picture that stays is on the named colour", async (how) => {
    await projects.initProject("site", "site", { template: "blank" });
    let letGo!: () => void;
    const gate = new Promise<void>((resolve) => { letGo = resolve; });
    mocks.generate.mockImplementationOnce(async () => { await gate; return picture("#000000"); });
    await projects.buildProject("site");
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledTimes(1));
    if (how === "rebuild") await projects.buildProject("site", { color: NAMED });
    else await deploy("site", NAMED);
    letGo();
    await allDrawn(2);
    expect(drawn()[1].color).toBe(NAMED);
    expect([tile("site"), meta("site"), notices("site").at(-1)]).toEqual([NAMED, NAMED, NAMED]);
    const { dominant } = await sharp(path.join(root, "data", "icons", "site.png")).stats();
    expect(dominant.r).toBeGreaterThan(100);
  });

  it("by a rebuild, on a box that could not draw before", async () => {
    linked = false;
    await projects.initProject("site", "site", { template: "blank" });
    const first = await projects.buildProject("site");
    expect(VIVID).toContain(first.color);
    await expect(icons.ensureWebappIcon("site", { name: "site" })).resolves.toBe("skipped");
    linked = true;
    expect((await projects.buildProject("site", { color: NAMED })).color).toBe(NAMED);
    await allDrawn(1);
    expect(drawn()[0].color).toBe(NAMED);
    expect([tile("site"), meta("site")]).toEqual([NAMED, NAMED]);
    // The icon is drawn and stays, so the tile stays with it whatever a later rebuild names.
    for (const color of [undefined, "#FDE047"]) expect((await projects.buildProject("site", { color })).color).toBe(NAMED);
    expect([tile("site"), meta("site")]).toEqual([NAMED, NAMED]);
  });
});
