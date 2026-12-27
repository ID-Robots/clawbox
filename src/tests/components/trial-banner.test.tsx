import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import ChromeWindow from "@/components/ChromeWindow";
import TrialBanner from "@/components/TrialBanner";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { CLAWBOX_BUY_URL, trialBannerInset } from "@/lib/trial-banner";
import { desktopTop, edgeGap } from "@/lib/window-snap";

/**
 * The trial ClawBox's banner (TASK-3231, docs/agents/trial-vm.md): on a box
 * whose /users/me says `trial: true` the desktop draws the orange strip at the
 * top, not closable, with the link to the full ClawBox; on every other box —
 * and on a trial box until /users/me has answered — nothing at all. Windows,
 * once it is up, start below it.
 */

vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const OWNER = { username: "clawbox", isOwner: true, multiUser: false };
const TEXT = "This is the test version of ClawBox.";
const BUY = "Get the full ClawBox";

function answer(body: unknown) {
  return { ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) };
}

/** `me` is /users/me's answer, or a promise of it (to hold the answer back). */
function installFetch(me: unknown) {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes("/setup-api/users/me")) return answer(await me);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    return answer({});
  }));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  window.localStorage.clear();
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null,
    addListener: () => {}, removeListener: () => {}, addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the desktop's trial banner", () => {
  it("is drawn on a trial box: the line, and a link to the full ClawBox in a new tab, with nothing to close it", async () => {
    installFetch({ ...OWNER, trial: true });
    render(<ChromeDesktop />);
    const banner = await screen.findByTestId("trial-banner");
    // The desktop's catalogue arrives a moment after its first frame.
    await within(banner).findByText(TEXT);
    const link = await within(banner).findByRole("link", { name: BUY });
    expect(link).toHaveAttribute("href", CLAWBOX_BUY_URL);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link.getAttribute("rel") ?? "").toContain("noopener");
    expect(within(banner).queryByRole("button")).toBeNull();
  });

  it("is never drawn on a box that is not a trial", async () => {
    installFetch(OWNER);
    render(<ChromeDesktop />);
    await screen.findAllByTestId("shelf-launcher-button");
    await wait(300);
    expect(screen.queryByTestId("trial-banner")).toBeNull();
    expect(screen.queryByText(TEXT)).toBeNull();
  });

  it("waits for /users/me: nothing is drawn while the answer is out", async () => {
    let release: (me: unknown) => void = () => {};
    installFetch(new Promise((resolve) => { release = resolve; }));
    render(<ChromeDesktop />);
    await wait(500);
    expect(screen.queryByTestId("trial-banner")).toBeNull();
    await act(async () => { release({ ...OWNER, trial: true }); });
    expect(await screen.findByText(TEXT)).toBeInTheDocument();
  });
});

describe("the banner's words", () => {
  it("are in every desktop language", async () => {
    const en = (await import("@/lib/translations-generated/en")).default;
    const keys = ["desktop.trial.bannerText", "desktop.trial.bannerBuy"];
    expect(keys.map((k) => en[k])).toEqual([TEXT, BUY]);
    for (const locale of ["bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"]) {
      const table = (await import(`@/lib/translations-generated/${locale}.ts`)).default as Record<string, string>;
      for (const key of keys) {
        expect(table[key], `${locale} ${key}`).toBeTruthy();
        expect(table[key], `${locale} ${key}`).not.toBe(en[key]);
      }
    }
  });
});

describe("the top of the desktop under the banner", () => {
  const BANNER_H = 36;

  beforeEach(() => {
    Object.defineProperty(window, "innerWidth", { value: 1440, configurable: true });
    Object.defineProperty(window, "innerHeight", { value: 900, configurable: true });
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const h = this.dataset.testid === "trial-banner" ? BANNER_H : 0;
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: h, width: 0, height: h, toJSON: () => ({}) } as DOMRect;
    });
  });

  it("is the banner's height while it is up, and 0 again once it goes", () => {
    const banner = render(<TrialBanner />);
    expect(trialBannerInset()).toBe(BANNER_H);
    expect(desktopTop()).toBe(BANNER_H);
    banner.unmount();
    expect(trialBannerInset()).toBe(0);
    expect(desktopTop()).toBe(0);
  });

  it("is where a maximized window starts, and it ends above the shelf as before", () => {
    const banner = render(<TrialBanner />);
    render(
      <ChromeWindow title="Files" appId="files" isActive zIndex={100} onClose={() => {}} onFocus={() => {}} onMinimize={() => {}}>
        <div>body</div>
      </ChromeWindow>,
    );
    fireEvent.click(screen.getByRole("button", { name: "window.maximize" }));
    const el = screen.getByTestId("chrome-window-files");
    // `edgeGap` under the banner, and above the shelf.
    expect(el.style.top).toBe(`${BANNER_H + edgeGap()}px`);
    expect(el.style.height).toContain(`${56 + BANNER_H + edgeGap() * 2}px`);
    act(() => banner.unmount());
    expect(el.style.top).toBe(`${edgeGap()}px`);
    expect(el.style.height).toContain(`${56 + edgeGap() * 2}px`);
  });

  it("keeps the desktop's context menu below it on a short screen, and hands its height to the phone's notice rule", async () => {
    Object.defineProperty(window, "innerHeight", { value: 400, configurable: true });
    installFetch({ ...OWNER, trial: true });
    render(<ChromeDesktop />);
    await screen.findByTestId("trial-banner");
    const stack = await screen.findByTestId("desktop-notice-stack");
    await vi.waitFor(() => expect(stack.style.getPropertyValue("--trial-banner-inset")).toBe(`${BANNER_H}px`));
    // innerHeight - 400 is 0: under the banner, before the clamp.
    fireEvent.contextMenu(screen.getByTestId("desktop-surface"), { clientX: 300, clientY: 10 });
    const menu = await screen.findByTestId("desktop-context-menu");
    expect(menu.style.top).toBe(`${BANNER_H}px`);
    expect(menu.style.maxHeight).toBe(`calc(100vh - ${80 + BANNER_H}px)`);
  });

  it("leaves the context menu where it was on a box with no banner", async () => {
    Object.defineProperty(window, "innerHeight", { value: 400, configurable: true });
    installFetch(OWNER);
    render(<ChromeDesktop />);
    const stack = await screen.findByTestId("desktop-notice-stack");
    expect(stack.style.getPropertyValue("--trial-banner-inset")).toBe("0px");
    fireEvent.contextMenu(screen.getByTestId("desktop-surface"), { clientX: 300, clientY: 10 });
    const menu = await screen.findByTestId("desktop-context-menu");
    expect(menu.style.top).toBe("0px");
    expect(menu.style.maxHeight).toBe("calc(100vh - 80px)");
  });
});
