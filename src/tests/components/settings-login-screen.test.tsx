import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { LoginWallpaperCheck, SessionTime } from "@/components/settings/LoginScreen";
import Appearance from "@/components/settings/pages/Appearance";
import { wallpaperIdAfterDelete } from "@/lib/custom-wallpapers";
import type { LoginScreenSettings } from "@/lib/login-screen";

/** The owner's two settings of the sign-in screen (TASK-4249). */
vi.mock("@/lib/i18n", async (actual) => ({ ...(await actual<typeof import("@/lib/i18n")>()), useT: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/components/PetPicker", () => ({ default: () => null }));
vi.mock("@/lib/wallpaper-image", () => ({
  wallpaperCopy: async (src: string) => { if (src === "big") await new Promise((resolve) => setTimeout(resolve, 60)); return `copy of ${src}`; },
}));

const OWNER = { username: "clawbox", isOwner: true } as never;
const BOB = { username: "bob", isOwner: false } as never;
let box: LoginScreenSettings;
let broken: boolean;
/** What the browser calls the picture of the box's copy. */
let print: string | undefined;
const PRINT = expect.stringMatching(/^[0-9a-z]+$/);
const gone = { removed: PRINT };
const puts: Record<string, unknown>[] = [];
const ask = vi.fn();

beforeEach(() => {
  box = { seconds: 43200, wallpaper: false, chosen: null, picture: null, count: 7, missing: false };
  broken = false;
  print = undefined;
  puts.length = 0;
  ask.mockReset().mockImplementation(async (_: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      if (broken) return { ok: false, json: async () => ({}) };
      if ("wallpaper" in body) box = { ...box, wallpaper: body.wallpaper, chosen: body.wallpaper ? body.look.wp_id : null, picture: null, missing: body.wallpaper };
      if ("id" in body) box = { ...box, picture: body.picture === null ? null : body.id, missing: body.picture === null };
      if ("id" in body) print = body.print;
      // As login-wallpaper.ts.
      if ("removed" in body && body.removed === print) box = { ...box, chosen: null, picture: null };
      if ("seconds" in body) box = { ...box, seconds: body.seconds };
    }
    return { ok: true, json: async () => box };
  });
  vi.stubGlobal("fetch", ask);
});
afterEach(() => vi.unstubAllGlobals());

const check = () => screen.findByRole("checkbox", { name: "set.login.wallpaper" });
const look = { wp_fit: "fill", wp_opacity: 50, wp_bg_color: "#000000", wp_live: "live:aurora" };
const props = { who: OWNER, wallpaperId: "hermes", look, pictures: [] as string[], picked: false };

describe("the time a sign-in lasts", () => {
  const time = () => screen.findByRole("button", { name: /login\.duration/ });
  const pick = async (name: string) => { fireEvent.click(await time()); fireEvent.click(screen.getByRole("option", { name })); };

  it("is shown to the owner as saved, and a pick is saved", async () => {
    render(<SessionTime who={OWNER} />);
    expect(await time()).toHaveTextContent("login.12h");
    await pick("login.20min");
    await waitFor(async () => expect(await time()).toHaveTextContent("login.20min"));
    expect(puts).toEqual([{ seconds: 1200 }]);
  });

  it("two picked quickly: the last one is saved and shown, however long the first takes", async () => {
    const quick = ask.getMockImplementation()!;
    ask.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(init?.body).includes("1200")) await new Promise((resolve) => setTimeout(resolve, 60));
      return quick(url, init);
    });
    render(<SessionTime who={OWNER} />);
    await pick("login.20min");
    await pick("login.24h");
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(box.seconds).toBe(86400);
    expect(await time()).toHaveTextContent("login.24h");
  });

  it("keeps showing what is saved when a pick is not, and can be tried again", async () => {
    render(<SessionTime who={OWNER} />);
    broken = true;
    await pick("login.24h");
    await screen.findByTestId("login-screen-unsaved");
    expect(await time()).toHaveTextContent("login.12h");
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "set.tryAgain" }));
    await waitFor(async () => expect(await time()).toHaveTextContent("login.24h"));
  });
});

describe("the box does not say what is saved", () => {
  it.each(["an error", "no answer"])("%s: that is said, and can be tried again", async (what) => {
    for (const both of [<SessionTime key="t" who={OWNER} />, <LoginWallpaperCheck key="w" {...props} />]) {
      if (what === "an error") ask.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({}) });
      else ask.mockRejectedValueOnce(new Error("offline"));
      render(both);
      await screen.findByTestId("login-screen-unread");
      fireEvent.click(screen.getByRole("button", { name: "set.tryAgain" }));
      await waitFor(() => expect(screen.queryByTestId("login-screen-unread")).toBeNull());
      expect(screen.queryAllByRole("button", { name: /login\.duration/ }).length + screen.queryAllByRole("checkbox").length).toBe(1);
      cleanup();
    }
  });

  it.each([401, 403])("refused with %s, nothing is shown", async (status) => {
    ask.mockResolvedValue({ ok: false, status, json: async () => ({}) });
    const { container } = render(<><SessionTime who={OWNER} /><LoginWallpaperCheck {...props} /></>);
    await waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the wallpaper on the sign-in screen", () => {
  it("neither control is drawn or asked for when somebody else is looking", () => {
    const { container } = render(<><SessionTime who={BOB} /><LoginWallpaperCheck {...props} who={BOB} /><SessionTime who={undefined} /></>);
    expect(container).toBeEmptyDOMElement();
    expect(ask).not.toHaveBeenCalled();
  });

  it("is off until the owner ticks it, and a built-in one needs no copy", async () => {
    render(<LoginWallpaperCheck {...props} />);
    expect(await check()).not.toBeChecked();
    fireEvent.click(await check());
    await waitFor(async () => expect(await check()).toBeChecked());
    // With what the page shows: the box may have another by now.
    expect(puts).toEqual([{ wallpaper: true, look: { ...look, wp_id: "hermes" } }]);
  });

  it("ticked with an uploaded picture, the box gets a copy, once; ticked again, again", async () => {
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-1" pictures={["a", "b"]} />);
    fireEvent.click(await check());
    await waitFor(() => expect(puts).toEqual([{ wallpaper: true, look: { ...look, wp_id: "custom-1" } }, { id: "custom-1", picture: "copy of b", print: PRINT, count: 7 }]));
    await waitFor(async () => expect(await check()).toBeEnabled());
    fireEvent.click(await check());
    await waitFor(async () => expect(await check()).not.toBeChecked());
    fireEvent.click(await check());
    await waitFor(() => expect(puts.slice(2)).toEqual([{ wallpaper: false }, { wallpaper: true, look: { ...look, wp_id: "custom-1" } }, { id: "custom-1", picture: "copy of b", print: PRINT, count: 7 }]));
  });

  it("sends a picture picked here; the one before it with the same number goes off the box first", async () => {
    box = { ...box, wallpaper: true, picture: "custom-0" };
    const { rerender } = render(<LoginWallpaperCheck {...props} />);
    await check();
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["new"]} />);
    await waitFor(() => expect(puts).toEqual([{ id: "custom-0", picture: null, print: PRINT, count: 7 }, { id: "custom-0", picture: "copy of new", print: PRINT, count: 7 }]));
  });

  it("goes back to an uploaded picture after another wallpaper: it is sent again, the box let go of it", async () => {
    box = { ...box, wallpaper: true };
    const { rerender } = render(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["a"]} />);
    await waitFor(() => expect(puts).toEqual([{ id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }]));
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="hermes" pictures={["a"]} />);
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["a"]} />);
    await waitFor(() => expect(puts.at(-1)).toEqual({ id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }));
    await waitFor(() => expect(puts.length).toBeGreaterThan(1));
  });

  it("two pictures removed before the box answers: both are told, so the shown one does not stay", async () => {
    const quick = ask.getMockImplementation()!;
    ask.mockImplementation(async (url: string, init?: RequestInit) => {
      if (String(init?.body).includes("removed")) await new Promise((resolve) => setTimeout(resolve, 60));
      return quick(url, init);
    });
    box = { ...box, wallpaper: true };
    const { rerender } = render(<LoginWallpaperCheck {...props} picked={1} wallpaperId="custom-2" pictures={["a", "b", "c"]} />);
    await waitFor(() => expect(box.picture).toBe("custom-2"));
    puts.length = 0;
    rerender(<LoginWallpaperCheck {...props} pictures={["b", "c"]} removed={{ picture: "a" }} />);
    rerender(<LoginWallpaperCheck {...props} pictures={["b"]} removed={{ picture: "c" }} />);
    await waitFor(() => expect(puts).toEqual([gone, gone]));
    await waitFor(() => expect(box.picture).toBeNull());
  });

  it.each([["the box never said what it shows", false], ["the box said the checkbox is off: it may be on by now, from another window", true]])("a removal is told also when %s", async (_, ok) => {
    ask.mockImplementationOnce(async () => ({ ok, json: async () => box }));
    const { rerender } = render(<LoginWallpaperCheck {...props} pictures={["a"]} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    rerender(<LoginWallpaperCheck {...props} pictures={[]} removed={{ picture: "x" }} />);
    await waitFor(() => expect(puts).toEqual([gone]));
  });

  it("a tick the box did not take sends no picture; tried again, it does", async () => {
    broken = true;
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["a"]} />);
    fireEvent.click(await check());
    await screen.findByTestId("login-screen-unsaved");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toHaveLength(1);
    broken = false;
    fireEvent.click(screen.getByRole("button", { name: "set.tryAgain" }));
    await waitFor(() => expect(puts.slice(2)).toEqual([{ id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }]));
  });

  it("one before it is removed while it is being copied: it still goes, and it does not when it is that one", async () => {
    box = { ...box, wallpaper: true };
    for (const removed of ["a", "big"]) {
      puts.length = 0;
      const { rerender, unmount } = render(<LoginWallpaperCheck {...props} picked={1} wallpaperId="custom-1" pictures={["a", "big"]} />);
      await check();
      await new Promise((resolve) => setTimeout(resolve, 20));
      rerender(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["a", "big"].filter((one) => one !== removed)} removed={{ picture: removed }} />);
      await new Promise((resolve) => setTimeout(resolve, 120));
      // Under the number it was picked by, the one the box has as chosen.
      expect(puts.filter((body) => body.picture !== null)).toEqual(removed === "a" ? [gone, { id: "custom-1", picture: "copy of big", print: PRINT, count: 7 }] : [gone]);
      unmount();
    }
  });

  it("two picked quickly: the box ends with the last one, however long the first takes to copy", async () => {
    box = { ...box, wallpaper: true };
    const { rerender } = render(<LoginWallpaperCheck {...props} />);
    await check();
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["big", "b"]} />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-1" pictures={["big", "b"]} />);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(puts).toEqual([{ id: "custom-1", picture: "copy of b", print: PRINT, count: 7 }]);
  });

  it("unticked while the picture is still being copied, nothing is sent after it", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-0" };
    render(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["big"]} />);
    fireEvent.click(await check());
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(puts).toEqual([{ wallpaper: false }]);
  });

  it("unticked the moment the checkbox is drawn, nothing is sent after it", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-0" };
    // Outside act, as in a browser: the click comes before the effect that sends the picture.
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    const clicked = new Promise<void>((done) => {
      const drawn = new MutationObserver(() => {
        const input = document.querySelector<HTMLInputElement>("#set-login-wallpaper input");
        if (!input) return;
        drawn.disconnect();
        input.click();
        done();
      });
      drawn.observe(document.body, { childList: true, subtree: true });
    });
    render(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["a"]} />);
    await clicked;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(puts).toEqual([{ wallpaper: false }]);
  });

  it("another browser with a picture of its own in that place sends nothing by being opened", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-0", picture: "custom-0" };
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["the phone's"]} />);
    await check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toEqual([]);
  });

  it("an uploaded picture somebody else put on the desktop is not sent, and takes no place of the owner's", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-1", picture: "custom-1" };
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["a", "b"]} />);
    await check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toEqual([]);
  });

  it("says where the picture is when this browser does not have it", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-0", missing: true };
    render(<LoginWallpaperCheck {...props} />);
    expect(await screen.findByTestId("login-wallpaper-elsewhere")).toHaveTextContent("set.login.elsewhere");
  });

  it("a copy the box refuses is said and not sent over and over", async () => {
    box = { ...box, wallpaper: true, chosen: "custom-0" };
    broken = true;
    render(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["a"]} />);
    await screen.findByTestId("login-screen-unsaved");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toHaveLength(1);
    // Tried again, it asks the box anew: what it was answered before may be too old.
    broken = false;
    box = { ...box, count: 9 };
    fireEvent.click(screen.getByRole("button", { name: "set.tryAgain" }));
    await waitFor(() => expect(puts.slice(1)).toEqual([{ id: "custom-0", picture: "copy of a", print: PRINT, count: 9 }]));
  });
});

describe("what counts as picked, in Look and language", () => {
  /** The page over a browser's own pictures, as the desktop runs it. `file`: what the chooser answers, null when it is closed. */
  function Page({ mine, file, chosen, fallback = "hermes", live, unset }: { live?: string; unset?: boolean; mine: string[]; file: string | null; chosen: string; fallback?: string | null }) {
    const [pictures, setPictures] = useState(mine);
    const [id, setId] = useState(chosen);
    const ui = {
      wallpapers: [{ id: "hermes", name: "Hermes", image: "/hermes.jpeg" }], customWallpapers: pictures, wallpaperId: id, onWallpaperChange: setId,
      onWallpaperUpload: () => { if (file) { setPictures([...pictures, file]); setId(`custom-${pictures.length}`); } },
      onCustomWallpaperDelete: (index: number) => { setPictures(pictures.filter((_, i) => i !== index)); setId(wallpaperIdAfterDelete(id, index, pictures, fallback)); },
      wpFit: "fill", onWpFitChange: vi.fn(), wpOpacity: 50, wpOpacityUnset: unset, onWpOpacityChange: vi.fn(), wpBgColor: "#000000", onWpBgColorChange: vi.fn(), mascotHidden: false, onMascotToggle: vi.fn(), liveWallpaperId: live,
    };
    return <Appearance {...({ titleId: "t", ui, state: { t: (key: string, more?: { n: number }) => (more ? `${key} ${more.n}` : key) }, sessionUser: OWNER } as unknown as React.ComponentProps<typeof Appearance>)} />;
  }
  const after = async (button: string, mine: string[], file: string | null = null, chosen = "custom-0") => {
    render(<Page mine={mine} file={file} chosen={chosen} />);
    await check();
    fireEvent.click(screen.getByRole("button", { name: button }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    return puts;
  };
  // The copy on the box was made in another browser, whose first picture is a different one.
  beforeEach(() => { box = { ...box, wallpaper: true, chosen: "custom-0", picture: "custom-0" }; });

  it("ticked, it sends all of the wallpaper this page shows, the live one where there is one", async () => {
    box = { ...box, wallpaper: false, chosen: null, picture: null };
    render(<Page mine={[]} file={null} chosen="hermes" live="own:mine" />);
    fireEvent.click(await check());
    await waitFor(() => expect(puts).toEqual([{ wallpaper: true, look: { wp_id: "hermes", wp_fit: "fill", wp_opacity: 50, wp_bg_color: "#000000", wp_live: "own:mine" } }]));
  });

  it("a file chooser that was closed again sends nothing", async () => {
    expect(await after("settings.upload", ["the phone's"])).toEqual([]);
  });

  it("opening the page sends nothing, whatever the desktop has: the number may be another picture's by now", async () => {
    for (const chosen of ["custom-0", null]) {
      // The box has no copy: it was removed, or could not be made.
      box = { ...box, chosen, picture: null, missing: true };
      render(<Page mine={["private"]} file={null} chosen="custom-0" />);
      await check();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(puts).toEqual([]);
      expect(screen.queryAllByTestId("login-wallpaper-elsewhere")).toHaveLength(chosen ? 1 : 0);
      cleanup();
    }
  });

  it("the one picked here is removed: the picture that gets its number is not sent", async () => {
    box = { ...box, chosen: "hermes", picture: null };
    render(<Page mine={["a", "private"]} file={null} chosen="hermes" fallback={null} />);
    await check();
    fireEvent.click(screen.getByRole("button", { name: "settings.customWallpaper 1" }));
    await waitFor(() => expect(puts).toEqual([{ id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }]));
    fireEvent.click(screen.getByRole("button", { name: "settings.removeCustomWallpaper 1" }));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(puts.slice(1)).toEqual([gone]);
  });

  it("removing a picture in another browser sends none, and the box keeps its copy", async () => {
    for (const n of [2, 1]) {
      puts.length = 0;
      expect(await after(`settings.removeCustomWallpaper ${n}`, ["the phone's", "b"])).toEqual([gone]);
      expect(box).toMatchObject({ chosen: "custom-0", picture: "custom-0" });
      cleanup();
    }
  });

  it("a click on the picture that is chosen already sends it again: another browser's may have its number by now", async () => {
    render(<Page mine={["a"]} file={null} chosen="hermes" />);
    await check();
    const tile = screen.getByRole("button", { name: "settings.customWallpaper 1" });
    fireEvent.click(tile);
    await waitFor(() => expect(puts.at(-1)).toEqual({ id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }));
    // The phone's first picture, which this page knows nothing of.
    print = "the phone's";
    puts.length = 0;
    fireEvent.click(tile);
    await waitFor(() => expect(puts).toEqual([{ id: "custom-0", picture: null, print: PRINT, count: 7 }, { id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }]));
    expect(print).not.toBe("the phone's");
    // Drawn again, or renumbered, it is not sent once more.
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(puts).toHaveLength(2);
  });

  it("ticked while no strength is saved, it says none: the one on the page is the wallpaper's own", async () => {
    box = { ...box, wallpaper: false, chosen: null, picture: null };
    render(<Page mine={[]} file={null} chosen="hermes" unset />);
    fireEvent.click(await check());
    await waitFor(() => expect(puts).toEqual([{ wallpaper: true, look: { wp_id: "hermes", wp_fit: "fill", wp_bg_color: "#000000" } }]));
  });

  it("an upload and a click on a picture are sent, and after a removal only that", async () => {
    expect(await after("settings.upload", ["a"], "new")).toEqual([{ id: "custom-1", picture: "copy of new", print: PRINT, count: 7 }]);
    cleanup();
    puts.length = 0;
    box = { ...box, picture: "custom-0" };
    expect(await after("settings.customWallpaper 1", ["a"])).toEqual([{ id: "custom-0", picture: null, print: PRINT, count: 7 }, { id: "custom-0", picture: "copy of a", print: PRINT, count: 7 }]);
    cleanup();
    puts.length = 0;
    box = { ...box, chosen: "custom-1", picture: "custom-1" };
    expect(await after("settings.removeCustomWallpaper 1", ["a", "b"], null, "custom-1")).toEqual([gone]);
  });
});
