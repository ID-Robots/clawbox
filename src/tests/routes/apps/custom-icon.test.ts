import crypto from "crypto";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { ICON_COLOR_SETS } from "@/lib/icon-colors";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

/**
 * "Change icon" (TASK-3925): the route that has the box draw a new picture for
 * one desktop icon, and puts the original back. The generator is the only
 * thing stubbed; the sign-in, the config store and the files are the real ones
 * under a temp root.
 */
const mocks = vi.hoisted(() => ({ generate: vi.fn() }));
vi.mock("@/lib/harness/clawai-images", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/harness/clawai-images")>()),
  generateClawaiImageBytes: mocks.generate,
}));

const BOB_SV = "0123456789abcdef";
const URL_BASE = "http://localhost/setup-api/apps/custom-icon";
const picture = (color: string) => sharp({ create: { width: 512, height: 512, channels: 3, background: color } }).png().toBuffer();

let session: SessionFixture;
let route: typeof import("@/app/setup-api/apps/custom-icon/route");

const iconFile = (id: string) => path.join(session.root, "data", "custom-icons", `${id}.png`);
const filesOf = (dir: string) => (fs.existsSync(path.join(session.root, "data", dir)) ? fs.readdirSync(path.join(session.root, "data", dir)) : []);

function send(method: "POST" | "DELETE", body: unknown, cookie: string | null = session.cookie, headers: Record<string, string> = {}) {
  const request = new Request(URL_BASE, {
    method,
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return route[method](request);
}
const draw = (id: unknown, prompt: unknown = "a blue rocket") => send("POST", { id, prompt, name: "An app", color: "#112233" });
const get = (query = "") => route.GET(new Request(`${URL_BASE}${query}`));
const icons = async () => (await (await get()).json()).icons as Record<string, number>;

/** A signed-in ClawBox user who is not the owner. */
function bobCookie(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0, u: "bob", sv: BOB_SV })).toString("base64url");
  const sig = crypto.createHmac("sha256", process.env.SESSION_SECRET!).update(payload).digest("hex");
  return `clawbox_session=${payload}.${sig}`;
}

beforeEach(async () => {
  vi.resetModules();
  session = installSessionFixture();
  const config = path.join(session.root, "data", "config.json");
  fs.writeFileSync(config, JSON.stringify({
    ...JSON.parse(fs.readFileSync(config, "utf8")),
    clawbox_users: [{ username: "bob", createdAt: "2026-11-01T10:00:00.000Z", sv: BOB_SV }],
    // An installed app with a built-in's own id.
    "pref:installed_apps": ["settings", "notes"],
  }));
  mocks.generate.mockResolvedValue({ bytes: await picture("#0000ff"), extension: "png" });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  route = await import("@/app/setup-api/apps/custom-icon/route");
});

afterEach(() => {
  vi.restoreAllMocks();
  session.cleanup();
});

describe("who may change an icon", () => {
  it("refuses nobody, another ClawBox user and the agent, on both writes, and draws nothing", async () => {
    const { getMcpToken } = await import("@/lib/mcp-token");
    const agent = { authorization: `Bearer ${getMcpToken()}` };
    for (const method of ["POST", "DELETE"] as const) {
      const body = { id: "settings", prompt: "a blue rocket" };
      expect((await send(method, body, null)).status).toBe(401);
      for (const res of [await send(method, body, bobCookie()), await send(method, body, null, agent)]) {
        expect(res.status).toBe(403);
        expect((await res.json()).code).toBe("owner_only");
      }
    }
    expect(mocks.generate).not.toHaveBeenCalled();
    expect(filesOf("custom-icons")).toEqual([]);
  });
});

describe("what it refuses before drawing", () => {
  it.each(["../settings", "settings/../x", "", "nosuch", "installed-nosuch", "installed-", "x".repeat(200), 7, null])("the id %j", async (id) => {
    const res = await draw(id);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe("unknown_app");
    expect((await send("DELETE", { id })).status).toBe(400);
    expect(mocks.generate).not.toHaveBeenCalled();
  });

  it("no description, one that is too long, and a body that is not one", async () => {
    for (const prompt of ["", "   ", null, 7, "x".repeat(301)]) {
      const res = await draw("settings", prompt);
      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe("bad_prompt");
    }
    for (const body of ["{", "null", "[]"]) expect((await send("POST", body)).status).toBe(400);
    expect(mocks.generate).not.toHaveBeenCalled();
    expect((await draw("settings", "x".repeat(300))).status).toBe(200);
  });
});

describe("changing and restoring", () => {
  it("takes an app installed before ids had a length limit", async () => {
    // Its picture's own name still fits in the 255 bytes a file name may have.
    const old = "x".repeat(210);
    const config = path.join(session.root, "data", "config.json");
    fs.writeFileSync(config, JSON.stringify({ ...JSON.parse(fs.readFileSync(config, "utf8")), "pref:installed_apps": [old] }));
    const id = `installed-${old}`;
    expect((await draw(id)).status).toBe(200);
    expect((await get(`?id=${id}`)).status).toBe(200);
    expect((await send("DELETE", { id })).status).toBe(200);
    expect(filesOf("custom-icons")).toEqual([]);
  });

  it("draws a small PNG with the owner's words, serves it under a versioned URL, replaces it, and restores", async () => {
    const res = await draw("settings", "a blue rocket");
    expect(res.status).toBe(200);
    const [prompt] = mocks.generate.mock.calls[0];
    expect(prompt).toContain("a blue rocket");
    expect(prompt).toContain("one single centred glyph");
    expect(prompt).toContain("No text");

    const first = (await res.json()).icons.settings as number;
    expect(await icons()).toEqual({ settings: first });
    const served = await get(`?id=settings&v=${first}`);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("cache-control")).toContain("immutable");
    const meta = await sharp(Buffer.from(await served.arrayBuffer())).metadata();
    expect([meta.format, meta.width]).toEqual(["png", 256]);

    // Drawn again: a new version, and the old URL may no longer be kept.
    fs.utimesSync(iconFile("settings"), new Date(1_000_000), new Date(1_000_000));
    mocks.generate.mockResolvedValue({ bytes: await picture("#ff0000"), extension: "png" });
    const before = fs.readFileSync(iconFile("settings"));
    expect((await draw("settings")).status).toBe(200);
    expect(fs.readFileSync(iconFile("settings")).equals(before)).toBe(false);
    expect((await icons()).settings).not.toBe(1_000_000);
    expect((await get("?id=settings&v=1000000")).headers.get("cache-control")).toBe("no-store");

    const restored = await send("DELETE", { id: "settings" });
    expect((await restored.json()).icons).toEqual({});
    expect((await get("?id=settings")).status).toBe(404);
    expect(filesOf("custom-icons")).toEqual([]);
  });

  it("draws on the colour the owner chose, and without one on a Vivid colour that changes from drawing to drawing", async () => {
    const drawn = () => /one solid (#\w{6})/.exec(mocks.generate.mock.calls.at(-1)![0])![1];
    await send("POST", { id: "settings", prompt: "a blue rocket", color: "#FDE047" });
    expect(drawn()).toBe("#FDE047");
    expect(mocks.generate.mock.calls[0][0]).toContain("The glyph is #111827,");
    const picked: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      await send("POST", { id: "settings", prompt: "a blue rocket" });
      picked.push(drawn());
    }
    expect(new Set(picked).size).toBe(6);
    for (const color of picked) expect(ICON_COLOR_SETS.vivid.map((c) => c.hex as string)).toContain(color);
  });

  it("keeps a built-in and an installed app of the same id apart, and never touches the original", async () => {
    fs.mkdirSync(path.join(session.root, "data", "icons"));
    fs.writeFileSync(path.join(session.root, "data", "icons", "settings.png"), "original");
    await draw("installed-settings");
    expect(Object.keys(await icons())).toEqual(["installed-settings"]);
    await draw("settings");
    await send("DELETE", { id: "installed-settings" });
    expect(Object.keys(await icons())).toEqual(["settings"]);
    expect(fs.readFileSync(path.join(session.root, "data", "icons", "settings.png"), "utf8")).toBe("original");
    expect(filesOf("icons")).toEqual(["settings.png"]);
  });

  it("leaves no picture behind for an app uninstalled while it was drawn", async () => {
    mocks.generate.mockImplementation(async () => {
      const { setMany } = await import("@/lib/config-store");
      await setMany({ "pref:installed_apps": ["settings"] });
      return { bytes: await picture("#0000ff"), extension: "png" };
    });
    expect((await draw("installed-notes")).status).toBe(409);
    expect(filesOf("custom-icons")).toEqual([]);
  });
});

describe("a failure keeps the icon that was there and says why", () => {
  async function failsWith(status: number, code: string) {
    const res = await draw("settings", "SECRET-WORDS");
    expect([res.status, (await res.json()).code]).toEqual([status, code]);
    expect(fs.readFileSync(iconFile("settings"), "utf8")).toBe("old");
    expect(filesOf("custom-icons")).toEqual(["settings.png"]);
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain("SECRET-WORDS");
  }
  beforeEach(() => {
    fs.mkdirSync(path.join(session.root, "data", "custom-icons"));
    fs.writeFileSync(iconFile("settings"), "old");
  });

  it.each([
    [503, "not_linked"],
    [429, "allowance"],
    [409, "local_only"],
    [504, "failed"],
    [502, "failed"],
  ])("the generator answers %i", async (status, code) => {
    const { ClawaiImageError } = await import("@/lib/harness/clawai-images");
    mocks.generate.mockRejectedValue(new ClawaiImageError(status, "why"));
    await failsWith(status, code);
  });

  it("something that is not a picture", async () => {
    mocks.generate.mockResolvedValue({ bytes: Buffer.from("not a picture"), extension: "png" });
    await failsWith(500, "failed");
  });

  // Through the generator's own reading of the answer, which looks at the first bytes only.
  it.each<[string, (png: Buffer) => Buffer]>([
    ["only the PNG signature", (png) => png.subarray(0, 8)],
    ["only the PNG header", (png) => png.subarray(0, 33)],
    ["a picture that breaks off", (png) => png.subarray(0, png.length / 2)],
    ["a picture with damaged data", (png) => Buffer.from(png.map((byte, at) => (at === png.length >> 1 ? byte ^ 0xff : byte)))],
  ])("%s, answered as a success", async (_what, broken) => {
    const { generateClawaiImageBytes } = await vi.importActual<typeof import("@/lib/harness/clawai-images")>("@/lib/harness/clawai-images");
    const { setMany } = await import("@/lib/config-store");
    await setMany({ clawai_token: "test-token" });
    const b64_json = broken(await picture("#0000ff")).toString("base64");
    const fetchImpl = vi.fn(async () => Response.json({ data: [{ b64_json }] }));
    mocks.generate.mockImplementation((prompt: string) => generateClawaiImageBytes(prompt, { fetchImpl }));
    await failsWith(500, "failed");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("a disk that will not take the file", async () => {
    vi.spyOn((await import("fs/promises")).default, "rename").mockRejectedValue(Object.assign(new Error("no space"), { code: "ENOSPC" }));
    await failsWith(500, "failed");
  });

  it("a box already drawing as much as it may queue", async () => {
    let finish = () => {};
    const drawing = new Promise<void>((resolve) => { finish = resolve; });
    const { withGenerationSlot } = await import("@/lib/webapp-icon");
    const queued = [0, 1, 2].map(() => withGenerationSlot(() => drawing, { priority: "request" }));
    await failsWith(429, "busy");
    expect(mocks.generate).not.toHaveBeenCalled();
    finish();
    await Promise.all(queued);
  });

  it("an owner who cancelled while it was drawn", async () => {
    const controller = new AbortController();
    mocks.generate.mockImplementation(async () => {
      controller.abort();
      return { bytes: await picture("#0000ff"), extension: "png" };
    });
    await route.POST(new Request(URL_BASE, {
      method: "POST",
      headers: { cookie: session.cookie },
      body: JSON.stringify({ id: "settings", prompt: "a rocket" }),
      signal: controller.signal,
    }));
    expect(fs.readFileSync(iconFile("settings"), "utf8")).toBe("old");
  });
});
