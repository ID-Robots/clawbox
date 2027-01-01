import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import LoginPage from "@/app/login/page";

vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/lib/i18n", () => ({
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  useT: () => ({ t: (key: string) => key, locale: "en" }),
}));

/** The wallpaper on the sign-in screen, and the time choice that left it (TASK-4249). */
let wallpaper: unknown;
const posts: unknown[] = [];

beforeEach(() => {
  wallpaper = null;
  posts.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/login-api/wallpaper") {
      if (wallpaper instanceof Error) throw wallpaper;
      return { ok: true, json: async () => ({ wallpaper }) };
    }
    if (url === "/login-api") {
      posts.push(JSON.parse(String(init?.body)));
      return { ok: false, status: 401, json: async () => ({ code: "bad_credentials" }) };
    }
    return { ok: true, json: async () => ({ setup_complete: true, password_configured: true }) };
  }));
});
afterEach(() => vi.unstubAllGlobals());

const open = async () => { const page = render(<LoginPage />); await screen.findByPlaceholderText("login.passwordPlaceholder"); return page; };
async function signInWorks() {
  fireEvent.change(screen.getByPlaceholderText("login.passwordPlaceholder"), { target: { value: "secret" } });
  fireEvent.click(screen.getByRole("button", { name: "login.logIn" }));
  await screen.findByText("login.incorrectPassword");
  expect(posts).toEqual([{ password: "secret" }]);
}
const picture = { kind: "picture", fit: "fit", opacity: 60, color: "#112233" };

describe("the sign-in screen", () => {
  it("has no time choice and sends none", async () => {
    await open();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText(/login\.(duration|20min|6h|12h|24h)/)).toBeNull();
    await signInWorks();
  });

  it.each([["the checkbox is off", null], ["the box does not answer", new Error("offline")], ["the answer makes no sense", "x"]])("is as it always was when %s", async (_, answer) => {
    wallpaper = answer;
    const { container } = await open();
    await signInWorks();
    expect(container.querySelector("iframe, img, [data-testid=login-wallpaper], [data-testid=login-plate]")).toBeNull();
  });

  it("shows a picture the way the desktop does, with a plate behind the form", async () => {
    wallpaper = picture;
    await open();
    const img = (await screen.findByTestId("login-wallpaper")).querySelector("img")!;
    expect(img.getAttribute("src")).toBe("/login-api/wallpaper/file");
    expect(img).toHaveStyle({ objectFit: "contain", opacity: "0.6" });
    expect(screen.getAllByTestId("login-plate")).toHaveLength(2);
    await signInWorks();
  });

  it("goes back to what it was when the picture does not load, and signs in", async () => {
    wallpaper = picture;
    const { container } = await open();
    fireEvent.error((await screen.findByTestId("login-wallpaper")).querySelector("img")!);
    await waitFor(() => expect(container.querySelector("img, [data-testid=login-plate]")).toBeNull());
    await signInWorks();
  });

  it("keeps a live one in a frame that cannot read the page and gets no click and no key", async () => {
    wallpaper = { ...picture, kind: "live" };
    const { container } = await open();
    const layer = await screen.findByTestId("live-wallpaper");
    const frame = layer.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe("/login-api/wallpaper/file");
    // Scripts and nothing else: no allow-same-origin, so an origin that is not the page's.
    expect(frame.getAttribute("sandbox")).toBe("allow-scripts");
    expect([frame.tabIndex, frame.hasAttribute("inert"), frame.style.pointerEvents]).toEqual([-1, true, "none"]);
    expect(layer.className).toContain("pointer-events-none");
    // It is under the form, not around it.
    expect(frame.contains(container.querySelector("#login-password"))).toBe(false);
    expect(container.querySelectorAll("iframe")).toHaveLength(1);
    await signInWorks();
  });

  it("goes back to what it was when a live one says it failed, which only its own frame can", async () => {
    wallpaper = { ...picture, kind: "live" };
    const { container } = await open();
    const frame = (await screen.findByTestId("live-wallpaper")).querySelector("iframe")!;
    const says = (clawboxWallpaper: object, source: Window | null, origin = "null") => act(() => { window.dispatchEvent(new MessageEvent("message", { data: { clawboxWallpaper }, source, origin })); });
    says({ failed: true }, window);
    says({ failed: true }, null);
    says({ failed: true }, frame.contentWindow, window.location.origin);
    says({ picture: "data:image/webp;base64,AAAA" }, frame.contentWindow);
    expect(screen.getByTestId("live-wallpaper")).toBeInTheDocument();
    says({ failed: true }, frame.contentWindow);
    expect(container.querySelector("iframe, [data-testid=live-wallpaper], [data-testid=login-plate]")).toBeNull();
    await signInWorks();
  });
});
