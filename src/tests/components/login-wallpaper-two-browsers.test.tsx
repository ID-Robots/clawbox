import fs from "fs";
import path from "path";
import { useState } from "react";
import sharp from "sharp";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, within } from "@/tests/helpers/test-utils";
import { installSessionFixture, type SessionFixture } from "@/tests/helpers/session";
import Appearance from "@/components/settings/pages/Appearance";
import { wallpaperIdAfterDelete } from "@/lib/custom-wallpapers";

/**
 * The sign-in screen's wallpaper (TASK-4249) with the owner in two browsers at
 * once: the real page in each, both open all the time, over the real routes.
 * Uploaded pictures are numbered in each browser for itself.
 */
vi.mock("@/lib/i18n", async (actual) => ({ ...(await actual<typeof import("@/lib/i18n")>()), useT: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/components/PetPicker", () => ({ default: () => null }));
vi.mock("@/lib/wallpaper-image", () => ({ wallpaperCopy: async (src: string) => src }));
vi.setConfig({ testTimeout: 20_000 });

type Name = "laptop" | "phone";
const COLOURS = { red: "#ff0000", green: "#00ff00", blue: "#0000ff", grey: "#808080" };
const photos = {} as Record<keyof typeof COLOURS, string>;
let session: SessionFixture;
let file: typeof import("@/app/login-api/wallpaper/file/route");
/** Each browser's own storage; `who` is the one that is used now. */
let stores: Record<Name, Record<string, string>>;
let who: Name;
let broken: boolean;
/** The browser does not store the list, so a picture cannot be removed. */
let full: boolean;
/** Uploads, or questions, wait for this when a test holds one back. */
let held: Promise<void> | null;
let holds: "upload" | "question";
/** Requests without an answer yet, but for the one that is held. */
let asking: number;
/** `number` or `removed`: what of a removal the box gets last. */
let late: "number" | "removed";

beforeAll(async () => {
  for (const [name, background] of Object.entries(COLOURS)) photos[name as keyof typeof COLOURS] = `data:image/png;base64,${(await sharp({ create: { width: 40, height: 20, channels: 3, background } }).png().toBuffer()).toString("base64")}`;
});
beforeEach(async () => {
  vi.resetModules();
  delete (globalThis as Record<symbol, unknown>)[Symbol.for("clawbox.process-store")];
  session = installSessionFixture();
  const edition = path.join(session.root, "edition.env");
  fs.writeFileSync(edition, "CLAWBOX_EDITION=openclaw\n");
  vi.stubEnv("CLAWBOX_EDITION_FILE", edition);
  fs.mkdirSync(path.join(session.root, "public"), { recursive: true });
  fs.writeFileSync(path.join(session.root, "public", "hermes-wallpaper.jpeg"), "hermes");
  file = await import("@/app/login-api/wallpaper/file/route");
  const settings = await import("@/app/setup-api/login-screen/route");
  const preferences = await import("@/app/setup-api/preferences/route");
  stores = { laptop: {}, phone: {} };
  broken = false;
  full = false;
  asking = 0;
  held = null;
  holds = "upload";
  late = "number";
  vi.spyOn(Storage.prototype, "getItem").mockImplementation((key) => stores[who][key] ?? null);
  vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => { stores[who][key] = value; });
  const box = async (url: string, init: RequestInit) => {
    const request = new Request(`http://localhost${url}`, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: session.cookie } });
    if (String(init.body).includes(late === "number" ? "picked" : "removed")) await new Promise((resolve) => setTimeout(resolve, 60));
    if (broken) throw new Error("offline");
    if (url.includes("login-screen")) return init.method === "PUT" ? settings.PUT(request) : settings.GET(request);
    return init.method === "POST" ? preferences.POST(request) : new Response("{}");
  };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    if (held && (holds === "upload" ? String(init.body).includes("base64") : !init.method)) await held;
    asking++;
    try { return await box(url, init); } finally { asking--; }
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  session.cleanup();
});

/** As the desktop and /app/settings run the page. */
function Page({ mine, chosen }: { mine: string[]; chosen: string }) {
  const [pictures, setPictures] = useState(mine);
  const [id, setId] = useState(chosen);
  // Every window of a browser reads the same list.
  const keep = (next: string[]) => { localStorage.setItem("clawbox-custom-wallpapers", JSON.stringify(next)); setPictures(next); };
  const save = (body: object) => { void fetch("/setup-api/preferences", { method: "POST", body: JSON.stringify(body) }).catch(() => {}); };
  const ui = {
    wallpapers: [{ id: "hermes", name: "Hermes", image: "/hermes.jpeg" }], customWallpapers: pictures, wallpaperId: id,
    onWallpaperChange: (next: string) => { setId(next); save({ wp_id: next }); },
    onCustomWallpaperDelete: (index: number) => {
      if (full) return false;
      const left = wallpaperIdAfterDelete(id, index, pictures, "hermes");
      keep(pictures.filter((_, i) => i !== index));
      if (left !== id) { setId(left); save({ wp_id: left, picked: false }); }
    },
    wpFit: "fill", wpOpacity: 50, wpOpacityUnset: true, wpBgColor: "#000000", mascotHidden: false,
  };
  return <Appearance {...({ titleId: "t", ui, state: { t: (key: string, more?: { n: number }) => (more ? `${key} ${more.n}` : key) }, sessionUser: { username: "clawbox", isOwner: true } } as unknown as React.ComponentProps<typeof Appearance>)} />;
}
/** Until the page has asked the box nothing for a while, and has all its answers. */
async function settle() {
  for (let quiet = 0; quiet < 5; quiet = asking > 0 ? 0 : quiet + 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
}
async function open(name: Name, mine: (keyof typeof COLOURS)[], chosen = "hermes") {
  who = name;
  const { container } = render(<Page mine={mine.map((one) => photos[one])} chosen={chosen} />, { container: document.body.appendChild(document.createElement("div")) });
  const page = within(container);
  await page.findByRole("checkbox", { name: "set.login.wallpaper" });
  const click = async (role: string, label: string) => { who = name; fireEvent.click(page.getByRole(role, { name: label })); await settle(); };
  return {
    tick: () => click("checkbox", "set.login.wallpaper"),
    pick: (n: number | "hermes") => click("button", n === "hermes" ? "Hermes" : `settings.customWallpaper ${n + 1}`),
    remove: (n: number) => click("button", `settings.removeCustomWallpaper ${n + 1}`),
  };
}
/** What anybody sees before signing in: null is nothing, and then no copy is on the box either. */
async function shown(): Promise<string | null> {
  const res = await file.GET();
  const copy = path.join(session.root, "data", "login-wallpaper.webp");
  if (res.status !== 200) { expect(fs.existsSync(copy)).toBe(false); return null; }
  if (res.headers.get("content-type") !== "image/webp") return Buffer.from(await res.arrayBuffer()).toString();
  const [r, g, b] = (await sharp(Buffer.from(await res.arrayBuffer())).stats()).channels.map((one) => one.mean > 200);
  return r ? "red" : g ? "green" : b ? "blue" : "grey";
}

describe("the owner in two browsers", () => {
  it.each(["number", "removed"] as const)("one that picked before the other removes a picture, %s last: what the other chose stays", async (last) => {
    late = last;
    const laptop = await open("laptop", ["grey", "red", "green"]);
    await laptop.pick(1);
    await laptop.tick();
    expect(await shown()).toBe("red");
    const phone = await open("phone", ["blue"]);
    await phone.pick(0);
    expect(await shown()).toBe("blue");
    // One after the picked one, one before it, and itself.
    for (const n of [2, 0, 0]) {
      await laptop.remove(n);
      expect(await shown()).toBe("blue");
    }
    await phone.remove(0);
    expect(await shown()).toBeNull();
  });

  it("a photo picked while the checkbox was off is not sent when it is on by now and another one is removed", async () => {
    const laptop = await open("laptop", ["red", "grey"]);
    await laptop.pick(0);
    expect(await shown()).toBeNull();
    const phone = await open("phone", ["blue"], "custom-0");
    await phone.tick();
    expect(await shown()).toBe("blue");
    await laptop.remove(1);
    expect(await shown()).toBe("blue");
  });

  it("a page opened while the checkbox was off sends its photo when it is picked and the checkbox is on by now", async () => {
    const laptop = await open("laptop", ["red"]);
    const phone = await open("phone", ["blue"], "custom-0");
    await phone.tick();
    expect(await shown()).toBe("blue");
    await laptop.pick(0);
    expect(await shown()).toBe("red");
    // And off again, nothing is.
    await phone.tick();
    await laptop.pick(0);
    expect(await shown()).toBeNull();
  });

  it.each(["removed in another window", "unticked and ticked again in another browser"])("a photo still on its way when it is %s: not kept, and that is no error", async (what) => {
    const laptop = await open("laptop", ["red"]);
    await laptop.tick();
    expect(await shown()).toBe("hermes");
    const other = what.startsWith("removed") ? await open("laptop", ["red"]) : await open("phone", ["blue"], "custom-0");
    let release = () => {};
    held = new Promise((resolve) => { release = resolve; });
    await laptop.pick(0);
    held = null;
    if (what.startsWith("removed")) await other.remove(0);
    else { await other.tick(); if (await shown() !== "blue") await other.tick(); }
    const before = await shown();
    expect(before).toBe(what.startsWith("removed") ? null : "blue");
    release();
    await settle();
    expect(await shown()).toBe(before);
    expect(document.querySelector("[data-testid=login-screen-unsaved]")).toBeNull();
    if (!what.startsWith("removed")) return;
    // The window that still lists it does not bring it back: the browser has it no more.
    await laptop.pick(0);
    expect(await shown()).toBeNull();
  });

  it("a photo whose question is still on its way when it is removed in another window is not sent", async () => {
    const laptop = await open("laptop", ["red"]);
    await laptop.tick();
    const other = await open("laptop", ["red"]);
    let release = () => {};
    holds = "question";
    held = new Promise((resolve) => { release = resolve; });
    await laptop.pick(0);
    held = null;
    await other.remove(0);
    release();
    await settle();
    expect(await shown()).toBeNull();
  });

  it("a photo that could not be removed stays, and can be removed later", async () => {
    const laptop = await open("laptop", ["red"]);
    await laptop.pick(0);
    await laptop.tick();
    full = true;
    await laptop.remove(0);
    expect(await shown()).toBe("red");
    full = false;
    await laptop.remove(0);
    expect(await shown()).toBeNull();
  });

  it.each(["another picture is removed", "the checkbox is unticked"])("a removal that did not arrive can still be tried again after %s", async (later) => {
    const laptop = await open("laptop", ["red", "grey"]);
    await laptop.pick(0);
    await laptop.tick();
    expect(await shown()).toBe("red");
    broken = true;
    await laptop.remove(0);
    broken = false;
    const again = () => document.querySelector<HTMLElement>("[data-testid=login-screen-unsaved] button");
    expect(again()).not.toBeNull();
    if (later.startsWith("another")) {
      await laptop.remove(0);
      expect(await shown()).toBe("red");
      fireEvent.click(again()!);
      await settle();
    } else await laptop.tick();
    expect(await shown()).toBeNull();
    expect(again()).toBeNull();
  });

  it("a photo still on its way when a built-in one is picked leaves no copy on the box", async () => {
    const laptop = await open("laptop", ["red"]);
    await laptop.tick();
    let release = () => {};
    held = new Promise((resolve) => { release = resolve; });
    await laptop.pick(0);
    await laptop.pick("hermes");
    release();
    await settle();
    expect(await shown()).toBe("hermes");
    expect(fs.existsSync(path.join(session.root, "data", "login-wallpaper.webp"))).toBe(false);
    held = null;
    await laptop.pick(0);
    expect(await shown()).toBe("red");
  });

  it("a photo picked just before another one is removed is shown", async () => {
    const laptop = await open("laptop", ["grey", "red"]);
    await laptop.tick();
    let release = () => {};
    held = new Promise((resolve) => { release = resolve; });
    await laptop.pick(1);
    await laptop.remove(0);
    release();
    await settle();
    expect(await shown()).toBe("red");
  });

  it("intended: the same picture uploaded twice is one picture, so removing either takes it off", async () => {
    const laptop = await open("laptop", ["red", "red"]);
    await laptop.pick(1);
    await laptop.tick();
    expect(await shown()).toBe("red");
    const phone = await open("phone", ["red"]);
    await phone.remove(0);
    expect(await shown()).toBeNull();
    await laptop.pick(1);
    expect(await shown()).toBe("red");
    await laptop.remove(0);
    expect(await shown()).toBeNull();
  });

  it("the shown photo is removed after a removal that never arrived", async () => {
    const laptop = await open("laptop", ["grey", "green", "red"], "custom-2");
    await laptop.tick();
    const phone = await open("phone", ["blue"]);
    await phone.remove(0);
    expect(await shown()).toBe("red");
    broken = true;
    await laptop.remove(0);
    broken = false;
    await laptop.remove(1);
    expect(await shown()).toBeNull();
  });

  it("the shown photo is removed after its browser forgot all but its pictures", async () => {
    const laptop = await open("laptop", ["red"], "custom-0");
    await laptop.tick();
    expect(await shown()).toBe("red");
    stores.laptop = {};
    await laptop.remove(0);
    expect(await shown()).toBeNull();
  });
});
