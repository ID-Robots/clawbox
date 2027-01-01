import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import { LoginWallpaperCheck, SessionTime } from "@/components/settings/LoginScreen";
import type { LoginScreenSettings } from "@/lib/login-screen";

/** The owner's two settings of the sign-in screen (TASK-4249). */
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key, locale: "en" }) }));
vi.mock("@/lib/wallpaper-image", () => ({
  wallpaperCopy: async (src: string) => { if (src === "big") await new Promise((resolve) => setTimeout(resolve, 60)); return `copy of ${src}`; },
}));

const OWNER = { username: "clawbox", isOwner: true } as never;
const BOB = { username: "bob", isOwner: false } as never;
let box: LoginScreenSettings;
let broken: boolean;
const puts: Record<string, unknown>[] = [];
const ask = vi.fn();

beforeEach(() => {
  box = { seconds: 43200, wallpaper: false, picture: null, missing: false };
  broken = false;
  puts.length = 0;
  ask.mockReset().mockImplementation(async (_: string, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body));
      puts.push(body);
      if (broken) return { ok: false, json: async () => ({}) };
      if ("wallpaper" in body) box = { ...box, wallpaper: body.wallpaper, picture: null, missing: body.wallpaper };
      if ("id" in body) box = { ...box, picture: body.id, missing: false };
      if ("seconds" in body) box = { ...box, seconds: body.seconds };
    }
    return { ok: true, json: async () => box };
  });
  vi.stubGlobal("fetch", ask);
});
afterEach(() => vi.unstubAllGlobals());

const check = () => screen.findByRole("checkbox", { name: "set.login.wallpaper" });
const props = { who: OWNER, wallpaperId: "hermes", pictures: [] as string[], picked: false };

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
    expect(puts).toEqual([{ wallpaper: true }]);
  });

  it("ticked with an uploaded picture, the box gets a copy, once; ticked again, again", async () => {
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-1" pictures={["a", "b"]} />);
    fireEvent.click(await check());
    await waitFor(() => expect(puts).toEqual([{ wallpaper: true }, { id: "custom-1", picture: "copy of b" }]));
    await waitFor(async () => expect(await check()).toBeEnabled());
    fireEvent.click(await check());
    await waitFor(async () => expect(await check()).not.toBeChecked());
    fireEvent.click(await check());
    await waitFor(() => expect(puts.slice(2)).toEqual([{ wallpaper: false }, { wallpaper: true }, { id: "custom-1", picture: "copy of b" }]));
  });

  it("sends a picture picked here, also one that took the place of a deleted one", async () => {
    box = { ...box, wallpaper: true, picture: "custom-0" };
    const { rerender } = render(<LoginWallpaperCheck {...props} />);
    await check();
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["new"]} />);
    await waitFor(() => expect(puts).toEqual([{ id: "custom-0", picture: "copy of new" }]));
  });

  it("two picked quickly: the box ends with the last one, however long the first takes to copy", async () => {
    box = { ...box, wallpaper: true };
    const { rerender } = render(<LoginWallpaperCheck {...props} />);
    await check();
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-0" pictures={["big", "b"]} />);
    await new Promise((resolve) => setTimeout(resolve, 10));
    rerender(<LoginWallpaperCheck {...props} picked wallpaperId="custom-1" pictures={["big", "b"]} />);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(puts).toEqual([{ id: "custom-1", picture: "copy of b" }]);
  });

  it("unticked while the picture is still being copied, nothing is sent after it", async () => {
    box = { ...box, wallpaper: true };
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["big"]} />);
    fireEvent.click(await check());
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(puts).toEqual([{ wallpaper: false }]);
  });

  it("another browser with a picture of its own in that place sends nothing by being opened", async () => {
    box = { ...box, wallpaper: true, picture: "custom-0" };
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["the phone's"]} />);
    await check();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toEqual([]);
  });

  it("says where the picture is when this browser does not have it", async () => {
    box = { ...box, wallpaper: true, missing: true };
    render(<LoginWallpaperCheck {...props} />);
    expect(await screen.findByTestId("login-wallpaper-elsewhere")).toHaveTextContent("set.login.elsewhere");
  });

  it("a copy the box refuses is said and not sent over and over", async () => {
    box = { ...box, wallpaper: true };
    broken = true;
    render(<LoginWallpaperCheck {...props} wallpaperId="custom-0" pictures={["a"]} />);
    await screen.findByTestId("login-screen-unsaved");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(puts).toHaveLength(1);
  });
});
