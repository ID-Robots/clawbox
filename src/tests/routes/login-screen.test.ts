import crypto from "crypto";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";

/**
 * The sign-in screen's wallpaper and the time a sign-in lasts (TASK-4249), with
 * the real sign-in check, the real config and real files under a temp root.
 */
const BOB_SV = "0123456789abcdef";
const HERMES = "the hermes picture";
const AURORA = "<!doctype html><title>aurora</title>";

let session: SessionFixture;
let what: typeof import("@/app/login-api/wallpaper/route");
let file: typeof import("@/app/login-api/wallpaper/file/route");
let settings: typeof import("@/app/setup-api/login-screen/route");

const configFile = () => path.join(session.root, "data", "config.json");
const config = (): Record<string, unknown> => JSON.parse(fs.readFileSync(configFile(), "utf8"));
const store = (more: Record<string, unknown>) => fs.writeFileSync(configFile(), JSON.stringify({ ...config(), ...more }));
const copy = () => path.join(session.root, "data", "login-wallpaper.webp");

/** What anybody can read before signing in. */
async function seen() {
  const { wallpaper } = await (await what.GET()).json();
  const res = await file.GET();
  return { wallpaper, status: res.status, type: res.headers.get("content-type"), body: Buffer.from(await res.arrayBuffer()) };
}
const asked = async (): Promise<number> => (await (await settings.GET(new Request("http://localhost/setup-api/login-screen", { headers: { cookie: session.cookie } }))).json()).count;
/** A picture is sent as the page does it: with what the box answered just before, unless the test says what. */
const put = async (body: Record<string, unknown>, headers: Record<string, string> = { cookie: session.cookie }) => {
  if ("picture" in body && !("count" in body)) body = { ...body, count: await asked() };
  return settings.PUT(new Request("http://localhost/setup-api/login-screen", { method: "PUT", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }));
};

/** The checkbox ticked on a page that shows this wallpaper. */
const tick = (look: Record<string, unknown>) => ({ wallpaper: true, look: { wp_fit: "fill", wp_opacity: 80, wp_bg_color: "#000000", wp_live: "", ...look } });

/** A signed-in ClawBox user who is not the owner. */
function bobCookie(): string {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, gen: 0, u: "bob", sv: BOB_SV })).toString("base64url");
  return `clawbox_session=${payload}.${crypto.createHmac("sha256", process.env.SESSION_SECRET!).update(payload).digest("hex")}`;
}

async function photo(color: string, type: "jpeg" | "png" = "jpeg"): Promise<string> {
  const bytes = await sharp({ create: { width: 3000, height: 1500, channels: 3, background: color } }).withExif({ IFD0: { ImageDescription: "taken at home" } }).toFormat(type).toBuffer();
  return `data:image/${type};base64,${bytes.toString("base64")}`;
}

beforeEach(async () => {
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("clawbox.process-store")];
  session = installSessionFixture();
  const edition = path.join(session.root, "edition.env");
  fs.writeFileSync(edition, "CLAWBOX_EDITION=openclaw\n");
  vi.stubEnv("CLAWBOX_EDITION_FILE", edition);
  store({ clawbox_users: [{ username: "bob", createdAt: "2026-11-01T10:00:00.000Z", sv: BOB_SV }] });
  fs.mkdirSync(path.join(session.root, "public", "live-wallpapers"), { recursive: true });
  fs.writeFileSync(path.join(session.root, "public", "hermes-wallpaper.jpeg"), HERMES);
  fs.writeFileSync(path.join(session.root, "public", "live-wallpapers", "aurora.html"), AURORA);
  fs.mkdirSync(path.join(session.root, "data", "live-wallpapers"), { recursive: true });
  for (const id of ["mine", "other"]) fs.writeFileSync(path.join(session.root, "data", "live-wallpapers", `${id}.json`), JSON.stringify({ name: `private words ${id}`, code: `function draw() { /* ${id} */ }`, at: 1 }));
  vi.spyOn(console, "error").mockImplementation(() => {});
  what = await import("@/app/login-api/wallpaper/route");
  file = await import("@/app/login-api/wallpaper/file/route");
  settings = await import("@/app/setup-api/login-screen/route");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  session.cleanup();
});

describe("before sign-in, with the checkbox off", () => {
  it.each([
    ["a built-in picture", { "pref:wp_id": "hermes" }],
    ["an uploaded picture", { "pref:wp_id": "custom-0", login_wallpaper_picture: "custom-0" }],
    ["a live one", { "pref:wp_live": "live:aurora" }],
    ["an own live one", { "pref:wp_live": "own:mine" }],
  ])("nothing is readable: %s", async (_, chosen) => {
    fs.writeFileSync(copy(), "left behind");
    for (const off of [{}, { login_wallpaper: false }, { login_wallpaper: "true" }, { login_wallpaper: ["hermes"] }]) {
      store({ ...chosen, ...off });
      const { wallpaper, status, body } = await seen();
      expect([wallpaper, status, body.length]).toEqual([null, 404, 0]);
    }
  });
});

describe("before sign-in, with the checkbox on", () => {
  /** The owner's choice; the desktop's own, which anybody here may change, is another one all along. */
  const owners = ({ login_wallpaper_picture, ...look }: Record<string, unknown>) =>
    store({ login_wallpaper: look, login_wallpaper_picture, "pref:wp_id": "clawbox", "pref:wp_live": "own:other", "pref:wp_opacity": 7, "pref:ui_user_name": "secret" });

  it("a built-in picture is sent, with how it is drawn and nothing else", async () => {
    owners({ wp_id: "hermes", wp_fit: "fit", wp_opacity: 80, wp_bg_color: "#112233" });
    const { wallpaper, status, type, body } = await seen();
    expect(wallpaper).toEqual({ kind: "picture", fit: "fit", opacity: 80, color: "#112233" });
    expect([status, type, body.toString()]).toEqual([200, "image/jpeg", HERMES]);
  });

  it("a saved look that is none is not passed on", async () => {
    owners({ wp_id: "hermes", wp_fit: "private", wp_opacity: "x", wp_bg_color: "my private words" });
    expect((await seen()).wallpaper).toEqual({ kind: "picture", fit: "fill", opacity: 50, color: "#000000" });
  });

  it("the sky the page draws itself has no file", async () => {
    owners({ wp_id: "deep-space" });
    const { wallpaper, status } = await seen();
    expect([wallpaper.kind, status]).toEqual(["stars", 404]);
  });

  it("a live one is its page, in an origin of its own", async () => {
    owners({ wp_id: "hermes", wp_live: "live:aurora" });
    const { wallpaper, type, body } = await seen();
    expect([wallpaper.kind, type, body.toString()]).toEqual(["live", "text/html; charset=utf-8", AURORA]);
    expect((await file.GET()).headers.get("content-security-policy")).toContain("sandbox allow-scripts");
  });

  it("an own live one is its drawing, and never its description or another one", async () => {
    owners({ wp_live: "own:mine" });
    const { wallpaper, body } = await seen();
    expect(wallpaper.kind).toBe("live");
    expect(body.toString()).toContain("/* mine */");
    expect(body.toString()).not.toMatch(/private words|other/);
  });

  it("an own live one that was deleted gives way to the picture under it", async () => {
    owners({ wp_id: "hermes", wp_live: "own:gone" });
    expect((await seen()).body.toString()).toBe(HERMES);
  });

  it.each([
    ["an uploaded picture the box has no copy of", { wp_id: "custom-3" }],
    ["an uploaded picture when the copy is of another", { wp_id: "custom-3", login_wallpaper_picture: "custom-2" }],
    ["a copy that is gone", { wp_id: "custom-2", login_wallpaper_picture: "custom-2" }],
  ])("nothing is shown for %s", async (_, chosen) => {
    owners(chosen);
    const { wallpaper, status } = await seen();
    expect([wallpaper, status]).toEqual([null, 404]);
  });

  it("no request can name another file", async () => {
    owners({ wp_id: "hermes" });
    // The handlers take no request at all, so there is nothing one could say.
    expect([what.GET.length, file.GET.length]).toEqual([0, 0]);
    const ask = file.GET as unknown as (request: Request) => Promise<Response>;
    for (const query of ["?id=mine", "?file=../data/config.json", "?path=/etc/passwd", "?live=aurora"]) {
      expect(await (await ask(new Request(`http://localhost/login-api/wallpaper/file${query}`))).text()).toBe(HERMES);
    }
    // And a saved choice that is no wallpaper opens nothing.
    owners({ wp_id: "../../data/config.json", wp_live: "own:../config" });
    expect((await seen()).body.toString()).not.toContain("password_configured");
  });
});

describe("the gate in front of them", () => {
  it("lets anybody ask for the sign-in screen's wallpaper and for nothing beside it", async () => {
    const { default: proxy } = await import("@/proxy").then((m) => ({ default: (m as unknown as { proxy: (r: NextRequest) => Promise<Response> }).proxy }));
    const status = async (url: string) => (await proxy(new NextRequest(`http://localhost${url}`))).status;
    for (const open of ["/login-api/wallpaper", "/login-api/wallpaper/file"]) expect(await status(open)).toBe(200);
    for (const shut of ["/hermes-wallpaper.jpeg", "/live-wallpapers/aurora.html", "/setup-api/live-wallpapers?id=mine", "/setup-api/login-screen", "/setup-api/preferences?keys=wp_id"]) expect(await status(shut)).not.toBe(200);
  });
});

describe("who decides", () => {
  it("the owner; nobody else, another ClawBox user nor the agent, and only from the box's own pages", async () => {
    const { getMcpToken } = await import("@/lib/mcp-token");
    const before = fs.readFileSync(configFile(), "utf8");
    for (const change of [{ seconds: 86400 }, tick({ wp_id: "hermes" }), { id: "custom-0", picture: await photo("#123") }]) {
      expect((await put(change, {})).status).toBe(401);
      expect((await put(change, { cookie: bobCookie() })).status).toBe(403);
      expect((await put(change, { authorization: `Bearer ${getMcpToken()}` })).status).toBe(403);
      expect((await put(change, { cookie: session.cookie, origin: "https://elsewhere.example" })).status).toBe(403);
    }
    expect(fs.readFileSync(configFile(), "utf8")).toBe(before);
    expect((await settings.GET(new Request("http://localhost/setup-api/login-screen", { headers: { cookie: bobCookie() } }))).status).toBe(403);

    expect(await (await put({ seconds: 86400 })).json()).toEqual({ seconds: 86400, wallpaper: false, chosen: null, picture: null, missing: false, count: expect.any(Number) });
    expect(config().login_session_seconds).toBe(86400);
    expect((await put(tick({ wp_id: "hermes" }))).status).toBe(200);
    expect(config().login_wallpaper).toEqual(tick({ wp_id: "hermes" }).look);
  });

  it("only one of the four times is taken, and the preferences route writes none of it", async () => {
    for (const seconds of [0, 999, 604800, "43200", null]) expect((await put({ seconds })).status).toBe(400);
    const preferences = await import("@/app/setup-api/preferences/route");
    await preferences.POST(new Request("http://localhost/setup-api/preferences", { method: "POST", headers: { cookie: bobCookie() }, body: JSON.stringify({ login_session_seconds: 86400, login_wallpaper: true }) }));
    expect([config().login_session_seconds, config().login_wallpaper]).toEqual([undefined, undefined]);
  });
});

describe("whose wallpaper it is", () => {
  const save = async (body: unknown, headers: Record<string, string>) => {
    const preferences = await import("@/app/setup-api/preferences/route");
    expect((await preferences.POST(new Request("http://localhost/setup-api/preferences", { method: "POST", headers, body: JSON.stringify(body) }))).status).toBe(200);
  };
  const owner = () => ({ cookie: session.cookie });
  const bob = () => ({ cookie: bobCookie() });
  beforeEach(async () => {
    store({ "pref:wp_id": "hermes", "pref:wp_opacity": 80 });
    await put(tick({ wp_id: "hermes" }));
  });

  it("the owner's: another person, or the agent, changes the desktop's and not this one", async () => {
    const { getMcpToken } = await import("@/lib/mcp-token");
    const before = await seen();
    expect(before.body.toString()).toBe(HERMES);
    for (const who of [bob(), { authorization: `Bearer ${getMcpToken()}` }, {}] as Record<string, string>[]) {
      for (const change of [{ wp_id: "deep-space" }, { wp_live: "live:aurora" }, { wp_live: "own:other" }, { wp_fit: "center", wp_opacity: 3, wp_bg_color: "#ff0000" }]) {
        await save(change, who);
        expect(await seen()).toEqual(before);
      }
    }
    expect(config()).toMatchObject({ "pref:wp_id": "deep-space", "pref:wp_live": "own:other" });
  });

  it("ticked on a page that somebody else's change has not reached: what the owner saw there, never theirs", async () => {
    await put({ wallpaper: false });
    for (const theirs of [{ wp_id: "deep-space" }, { wp_live: "own:other" }, { wp_fit: "center", wp_opacity: 3, wp_bg_color: "#ff0000" }]) await save(theirs, bob());
    expect((await put(tick({ wp_id: "hermes" }))).status).toBe(200);
    const { wallpaper, body } = await seen();
    expect([wallpaper, body.toString()]).toEqual([{ kind: "picture", fit: "fill", opacity: 80, color: "#000000" }, HERMES]);
    // A page without the live ones says nothing of them, and then there is none.
    await put({ wallpaper: false });
    await put(tick({ wp_id: "hermes", wp_live: undefined }));
    expect((await seen()).body.toString()).toBe(HERMES);
  });

  it("a tick that does not say what was seen, or says what is no wallpaper, shows nothing", async () => {
    await put({ wallpaper: false });
    for (const look of [undefined, null, [], "hermes", {}, { wp_id: 1 }, { wp_id: "hermes", wp_fit: "private" }]) {
      expect((await put({ wallpaper: true, look })).status).toBe(400);
      expect(await seen()).toMatchObject({ wallpaper: null, status: 404 });
    }
  });

  it("the owner's desktop, opened after that, writes back what it found, and that is no choice", async () => {
    await save({ wp_id: "deep-space", wp_opacity: 30 }, bob());
    await save({ wp_live: "live:aurora" }, bob());
    await save({ wp_fit: "fill", wp_opacity: 30, wp_id: "deep-space" }, owner());
    await save({ wp_live: "live:aurora" }, owner());
    const { wallpaper, body } = await seen();
    expect([wallpaper.kind, wallpaper.opacity, body.toString()]).toEqual(["picture", 80, HERMES]);
  });

  it("the owner's pick counts when the desktop has that one already, and the photo before it is gone", async () => {
    for (const pick of [{ wp_id: "hermes" }, { wp_live: "live:aurora", picked: true }]) {
      await save({ wp_live: "", picked: true }, owner());
      await save({ wp_id: "custom-0" }, owner());
      expect((await put({ id: "custom-0", picture: await photo("#123") })).status).toBe(200);
      expect((await seen()).type).toBe("image/webp");
      const { picked, ...same } = { picked: false, ...pick };
      await save(same, bob());
      expect((await seen()).type).toBe("image/webp");
      await save(picked ? pick : same, owner());
      expect((await seen()).body.toString()).toBe(picked ? AURORA : HERMES);
    }
  });

  it("the number the desktop has after a removal is no pick of the owner's", async () => {
    const before = await seen();
    await save({ wp_id: "custom-0" }, bob());
    await save({ wp_id: "clawbox", picked: false }, owner());
    expect(config()["pref:wp_id"]).toBe("clawbox");
    expect(await seen()).toEqual(before);
  });

  it.each([["removal", "number"], ["number", "removal"]])("a photo before the shown one is removed, the %s reaches the box before the %s: it stays", async (first) => {
    await save({ wp_id: "custom-1" }, owner());
    await put({ id: "custom-1", picture: await photo("#3366cc"), print: "blue" });
    const before = await seen();
    expect(before.type).toBe("image/webp");
    const told = [() => put({ removed: "red" }), () => save({ wp_id: "custom-0", picked: false }, owner())];
    for (const tell of first === "removal" ? told : told.reverse()) await tell();
    expect(await seen()).toEqual(before);
    // Removed next, it is gone, whatever its number is by now.
    await put({ removed: "blue" });
    expect(await seen()).toMatchObject({ wallpaper: null, status: 404 });
  });

  it.each([["picture", "number"], ["number", "picture"]])("one click, its %s before its %s: the new photo is shown, and the one before it under that number is not", async (first) => {
    await save({ wp_id: "custom-1" }, owner());
    await put({ id: "custom-1", picture: await photo("#ff0000"), print: "red" });
    for (const id of ["custom-1", "custom-0"]) {
      const old = await seen();
      const told = [async () => { await put({ id, picture: null }); await put({ id, picture: await photo(id === "custom-1" ? "#0000ff" : "#00ff00"), print: "new" }); }, () => save({ wp_id: id }, owner())];
      for (const tell of first === "picture" ? told : told.reverse()) await tell();
      const now = await seen();
      expect([now.status, now.type]).toEqual([200, "image/webp"]);
      expect(now.body.equals(old.body)).toBe(false);
    }
  });

  it("ticked with no strength set, each wallpaper is drawn with its own; a strength that was set stays", async () => {
    const strength = async () => (await seen()).wallpaper.opacity;
    fs.writeFileSync(path.join(session.root, "public", "lobster-orbital-wallpaper.jpeg"), "the lobster");
    // No two that ship differ today.
    vi.resetModules();
    vi.doMock("@/lib/builtin-wallpapers", async (actual) => {
      const real = await actual<typeof import("@/lib/builtin-wallpapers")>();
      return { ...real, builtinWallpapers: (harness: string | null) => real.builtinWallpapers(harness).map((one) => (one.id === "lobster-orbital" ? { ...one, defaultOpacity: 90 } : one)) };
    });
    what = await import("@/app/login-api/wallpaper/route");
    file = await import("@/app/login-api/wallpaper/file/route");
    settings = await import("@/app/setup-api/login-screen/route");
    await put({ wallpaper: false });
    await put(tick({ wp_id: "hermes", wp_opacity: undefined }));
    expect(config().login_wallpaper).not.toHaveProperty("wp_opacity");
    expect(await strength()).toBe(50);
    await save({ wp_id: "lobster-orbital" }, owner());
    expect(await strength()).toBe(90);
    await save({ wp_opacity: 35 }, owner());
    expect(await strength()).toBe(35);
    await save({ wp_id: "hermes" }, owner());
    expect(await strength()).toBe(35);
    vi.doUnmock("@/lib/builtin-wallpapers");
  });

  it("follows the owner's own change, and only while the checkbox is on", async () => {
    await save({ wp_live: "live:aurora" }, owner());
    expect((await seen()).body.toString()).toBe(AURORA);
    await save({ wp_live: "", wp_opacity: 20 }, owner());
    expect(await seen()).toMatchObject({ wallpaper: { kind: "picture", opacity: 20 } });
    await put({ wallpaper: false });
    await save({ wp_id: "deep-space" }, owner());
    expect(await seen()).toMatchObject({ wallpaper: null, status: 404 });
  });
});

describe("the copy of an uploaded picture", () => {
  it("is kept while the checkbox is on, smaller and without what the camera wrote, and goes with it", async () => {
    store({ "pref:wp_id": "custom-1" });
    const picture = await photo("#3366cc");
    // Off: the box takes no copy.
    expect((await put({ id: "custom-1", picture })).status).toBe(400);
    expect(fs.existsSync(copy())).toBe(false);

    expect((await (await put(tick({ wp_id: "custom-1" }))).json()).missing).toBe(true);
    expect(await (await put({ id: "custom-1", picture })).json()).toMatchObject({ picture: "custom-1", missing: false });
    const { wallpaper, type, body } = await seen();
    expect([wallpaper.kind, type]).toEqual(["picture", "image/webp"]);
    const { width, height, exif } = await sharp(body).metadata();
    expect([width, height, exif]).toEqual([2560, 1280, undefined]);

    await put({ wallpaper: false });
    expect(fs.existsSync(copy())).toBe(false);
    expect((await seen()).status).toBe(404);
  });

  it("is a picture or nothing", async () => {
    await put(tick({ wp_id: "custom-0" }));
    for (const picture of ["", "data:text/html;base64,PGI+", "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64,bm90IGEgcGljdHVyZQ==", "/etc/passwd"]) {
      expect((await put({ id: "custom-0", picture })).status).toBe(400);
    }
    expect((await put({ id: "../x", picture: await photo("#123", "png") })).status).toBe(400);
    expect(fs.existsSync(copy())).toBe(false);
  });

  describe("the photo before is no longer readable", () => {
    const look = () => config().login_wallpaper as { wp_id?: string };
    beforeEach(async () => {
      store({ "pref:wp_id": "custom-1" });
      await put(tick({ wp_id: "custom-1" }));
      await put({ id: "custom-1", picture: await photo("#3366cc"), print: "blue" });
      expect((await seen()).status).toBe(200);
    });
    const gone = async () => {
      expect(await seen()).toMatchObject({ wallpaper: null, status: 404 });
      expect(fs.existsSync(copy())).toBe(false);
    };

    it("while the copy of a new upload in its place is being made, and when that fails", async () => {
      expect((await put({ id: "custom-1", picture: null })).status).toBe(200);
      await gone();
      expect((await put({ id: "custom-1", picture: await photo("#123") })).status).toBe(200);
      expect((await put({ id: "custom-1", picture: "" })).status).toBe(400);
      await gone();
    });

    it("when another wallpaper was picked between, and a new upload gets its number", async () => {
      const preferences = await import("@/app/setup-api/preferences/route");
      for (const wp_id of ["hermes", "custom-1"]) await preferences.POST(new Request("http://localhost/setup-api/preferences", { method: "POST", headers: { cookie: session.cookie }, body: JSON.stringify({ wp_id }) }));
      await gone();
    });

    it("when it is removed, whatever the desktop has by then; another one removed leaves it", async () => {
      store({ "pref:wp_id": "hermes" });
      const before = await seen();
      expect((await put({ removed: "red" })).status).toBe(200);
      expect(await seen()).toEqual(before);
      for (const res of [await what.GET(), await file.GET()]) expect(JSON.stringify([...res.headers]) + Buffer.from(await res.arrayBuffer()).toString("latin1")).not.toContain("blue");
      // And the number is not kept for the next picture that has it, though another person may put it on the desktop.
      expect(await (await put({ removed: "blue" })).json()).toMatchObject({ chosen: null, picture: null, missing: true });
      await gone();
      const preferences = await import("@/app/setup-api/preferences/route");
      await preferences.POST(new Request("http://localhost/setup-api/preferences", { method: "POST", headers: { cookie: bobCookie() }, body: JSON.stringify({ wp_id: "custom-0" }) }));
      expect(await (await settings.GET(new Request("http://localhost/setup-api/login-screen", { headers: { cookie: session.cookie } }))).json()).toMatchObject({ chosen: null });
      await gone();
    });

    it("when any is removed and the copy does not say what it was made of", async () => {
      await put({ id: "custom-1", picture: await photo("#123"), print: "../x" });
      expect((await seen()).status).toBe(200);
      await put({ removed: "red" });
      await gone();
    });

    it("when it was removed in another window while it was on its way; no error, and uploaded again later it is shown", async () => {
      const late = { id: "custom-1", picture: await photo("#ff0000"), print: "red", count: await asked() };
      await put({ removed: "red" });
      const before = await seen();
      for (const picture of [null, late.picture]) expect((await put({ ...late, picture })).status).toBe(200);
      expect(await seen()).toEqual(before);
      expect((await put({ ...late, count: await asked() })).status).toBe(200);
      expect((await seen()).body.equals(before.body)).toBe(false);
      await put({ removed: "red" });
      await gone();
    });

    it("nor is one on its way from before the box was unticked, or ticked again: what it has now stays", async () => {
      const late = { id: "custom-1", picture: await photo("#ff0000"), print: "red", count: await asked() };
      const tooLate = async () => { for (const picture of [null, late.picture]) expect((await put({ ...late, picture })).status).toBe(200); };
      await put({ wallpaper: false });
      await tooLate();
      await gone();
      await put(tick({ wp_id: "custom-1" }));
      await put({ id: "custom-1", picture: await photo("#3366cc"), print: "blue" });
      const now = await seen();
      expect(now.status).toBe(200);
      await tooLate();
      expect(await seen()).toEqual(now);
    });

    it("but one on its way is kept when another picture was removed meanwhile, and refused when it says no count", async () => {
      const sent = { id: "custom-1", picture: await photo("#ff0000"), print: "red", count: await asked() };
      const before = await seen();
      await put({ removed: "green" });
      expect((await put({ ...sent, count: undefined })).status).toBe(400);
      expect(await seen()).toEqual(before);
      expect((await put(sent)).status).toBe(200);
      expect((await seen()).body.equals(before.body)).toBe(false);
    });

    it("when the box is ticked again in another browser, whose photo has the same number", async () => {
      await put(tick({ wp_id: "custom-1" }));
      await gone();
    });

    it("but another person cannot take it off", async () => {
      const before = await seen();
      for (const change of [{ removed: "blue" }, { id: "custom-1", picture: null }]) expect((await put(change, { cookie: bobCookie() })).status).toBe(403);
      for (const removed of [1, "../x", "", null]) expect((await put({ removed })).status).toBe(400);
      expect(await seen()).toEqual(before);
    });
  });

  it("a copy that could not be kept leaves no other picture under its name", async () => {
    store({ login_wallpaper: { wp_id: "custom-0" }, login_wallpaper_picture: "custom-0" });
    fs.mkdirSync(path.join(copy(), "in the way"), { recursive: true });
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await put({ id: "custom-1", picture: await photo("#123") })).status).toBe(500);
    expect(config().login_wallpaper_picture).toBeUndefined();
    expect(await seen()).toMatchObject({ wallpaper: null, status: 404 });
  });
});
