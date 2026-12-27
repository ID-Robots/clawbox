/**
 * The desktop toast surface (src/components/ToastHost.tsx).
 *
 * Found on a real box: page.tsx dispatched `clawbox:toast` for every
 * `ui_notify`, `clawbox notify` and server-side owner notice, and nothing
 * listened — the events fired into the void. This pins that a dispatched
 * message is rendered as text, can be dismissed, and that junk is ignored.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import Screensaver from "@/components/Screensaver";
import ToastHost, { TOAST_EVENT } from "@/components/ToastHost";
import { OPEN_APP_EVENT, OPEN_SETTINGS_SECTION_EVENT } from "@/lib/ui-events";
import { NOTICE_AUTO_HIDE_MS } from "@/lib/use-auto-hide";
import { translations } from "@/lib/translations";
import type { Locale } from "@/lib/i18n";

// The desktop's language, switchable per test. English by default, so the
// names the assertions below use ("Dismiss", "Open Settings → Email") are what
// the CATALOGUE says rather than what the component used to hard-code.
const locale = vi.hoisted(() => ({ current: "en" as "en" | "de" }));
vi.mock("@/lib/i18n", async () => {
  const { translations: catalogue } = await import("@/lib/translations");
  return {
    useT: () => ({
      locale: locale.current,
      localeResolved: true,
      tableLocale: locale.current,
      t: (key: string, params?: Record<string, string | number>) => {
        let str = catalogue[locale.current][key] ?? key;
        for (const [k, v] of Object.entries(params ?? {})) str = str.replaceAll(`{${k}}`, String(v));
        return str;
      },
    }),
  };
});

function dispatch(detail: unknown) {
  act(() => {
    window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail }));
  });
}

describe("ToastHost", () => {
  beforeEach(() => {
    locale.current = "en";
  });
  afterEach(() => {
    locale.current = "en";
  });

  it("has its own words in every locale", () => {
    const LOCALES: Locale[] = ["en", "bg", "de", "es", "fr", "it", "ja", "nl", "sv", "zh"];
    for (const l of LOCALES) {
      expect(translations[l]["desktop.toast.dismiss"], `'${l}' has no toast.dismiss`).toBeTruthy();
      expect(translations[l]["desktop.toast.openSettings"], `'${l}' lost the section slot`).toContain("{section}");
      if (l === "en") continue;
      expect(translations[l]["desktop.toast.dismiss"], `'${l}' still English`).not.toBe(translations.en["desktop.toast.dismiss"]);
      expect(translations[l]["desktop.toast.openSettings"], `'${l}' still English`).not.toBe(translations.en["desktop.toast.openSettings"]);
    }
  });

  it("renders nothing until a notice arrives, then shows it as text", () => {
    render(<ToastHost />);
    expect(screen.queryByTestId("toast-host")).not.toBeInTheDocument();

    dispatch({ message: "Coding agent finished run-k3x9q2ab <b>not html</b>" });

    const toast = screen.getByRole("status");
    expect(toast.textContent).toContain("Coding agent finished run-k3x9q2ab <b>not html</b>");
    expect(toast.querySelector("b")).toBeNull();
  });

  it("can be dismissed", () => {
    render(<ToastHost />);
    dispatch({ message: "hello" });
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("ignores events without a usable message", () => {
    render(<ToastHost />);
    dispatch({ message: "   " });
    dispatch({ message: 42 });
    dispatch(undefined);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps only the most recent few", () => {
    render(<ToastHost />);
    for (let i = 0; i < 6; i += 1) dispatch({ message: `notice ${i}` });
    const shown = screen.getAllByRole("status").map((el) => el.textContent);
    expect(shown).toHaveLength(4);
    expect(shown[0]).toContain("notice 2");
    expect(shown[3]).toContain("notice 5");
  });
});

/**
 * The owner asked for the email-approval bubble to be a door: "when I click
 * the bubble (not on the X) but inside the bubble" it should open Settings →
 * Email, where the draft is waiting. The destination rides on the notice as an
 * ALLOWLISTED pair, never as a free-form target — `ui_notify`'s text is
 * written by the agent, and the same ring carries it.
 */
describe("ToastHost — a notice that can be acted on", () => {
  function listen(name: string, into: unknown[]) {
    const on = (e: Event) => into.push((e as CustomEvent).detail);
    window.addEventListener(name, on);
    return () => window.removeEventListener(name, on);
  }

  it("says where the click goes on the bubble itself, and nothing extra on a plain notice", () => {
    render(<ToastHost />);
    dispatch({ message: "plain notice" });
    dispatch({ message: "⚠️ Scheduled job “Backup” failed.", action: { open: "settings", section: "harness", focus: "jobAlerts" } });
    const labels = screen.getAllByTestId("toast-action-label");
    expect(labels).toHaveLength(1);
    expect(labels[0].textContent).toContain("Open Settings → What it does by itself");
    // Already the end of the button's name; said twice it would be read twice.
    expect(labels[0].getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("button", { name: "⚠️ Scheduled job “Backup” failed. — Open Settings → What it does by itself" })).toBeInTheDocument();
  });

  it("opens Settings on the email section when the body is clicked, and takes the toast away", () => {
    const sections: unknown[] = [];
    const apps: unknown[] = [];
    const stopSections = listen(OPEN_SETTINGS_SECTION_EVENT, sections);
    const stopApps = listen(OPEN_APP_EVENT, apps);
    try {
      render(<ToastHost />);
      dispatch({
        message: "The assistant wants to send an email. Open Settings → Email to approve or delete it.",
        action: { open: "settings", section: "email" },
      });

      // The accessible name carries the notice AND where the click goes: the
      // toast is a live region, so a name that was only the destination would
      // be all a screen reader announced.
      const body = screen.getByRole("button", { name: /^The assistant wants to send an email\..* — Open Settings → Email$/ });
      expect(body.textContent).toContain("The assistant wants to send an email.");
      act(() => { fireEvent.click(body); });

      expect(sections).toEqual([{ section: "email" }]);
      expect(apps).toEqual([{ appId: "settings" }]);
      // The cold-open handoff, so a Settings window that is not up yet still
      // lands on the section.
      expect((window as Window & { __clawboxPendingSettingsSection?: unknown }).__clawboxPendingSettingsSection).toBe("email");
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      stopSections();
      stopApps();
      delete (window as Window & { __clawboxPendingSettingsSection?: unknown }).__clawboxPendingSettingsSection;
    }
  });

  it("hands the focus on with the section for an account-limit notice", () => {
    type PendingWindow = Window & { __clawboxPendingSettingsSection?: unknown; __clawboxPendingSettingsFocus?: unknown };
    const sections: unknown[] = [];
    const stopSections = listen(OPEN_SETTINGS_SECTION_EVENT, sections);
    try {
      render(<ToastHost />);
      dispatch({
        message: "Every Anthropic account on this ClawBox is at its usage limit.",
        action: { open: "settings", section: "ai", focus: "anthropicAccounts" },
      });

      act(() => { fireEvent.click(screen.getByRole("button", { name: /— Open Settings → AI$/ })); });

      // Both ways, like the section: the event for a Settings window that is
      // up, the handoff for one that is not open yet.
      expect(sections).toEqual([{ section: "ai", focus: "anthropicAccounts" }]);
      expect((window as PendingWindow).__clawboxPendingSettingsSection).toBe("ai");
      expect((window as PendingWindow).__clawboxPendingSettingsFocus).toBe("anthropicAccounts");
    } finally {
      stopSections();
      delete (window as PendingWindow).__clawboxPendingSettingsSection;
      delete (window as PendingWindow).__clawboxPendingSettingsFocus;
    }
  });

  it("the X still only dismisses — it never opens anything", () => {
    const sections: unknown[] = [];
    const apps: unknown[] = [];
    const stopSections = listen(OPEN_SETTINGS_SECTION_EVENT, sections);
    const stopApps = listen(OPEN_APP_EVENT, apps);
    try {
      render(<ToastHost />);
      dispatch({ message: "An email is waiting", action: { open: "settings", section: "email" } });
      act(() => { fireEvent.click(screen.getByRole("button", { name: "Dismiss" })); });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
      expect(sections).toEqual([]);
      expect(apps).toEqual([]);
    } finally {
      stopSections();
      stopApps();
    }
  });

  it("a plain notice has no clickable body at all", () => {
    render(<ToastHost />);
    dispatch({ message: "Coding agent finished" });
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Dismiss"]);
  });

  it("stays for the desktop's shared clock, not the eight seconds a plain notice gets", () => {
    // Eight seconds is how long it takes to READ a bubble. This one has to be
    // clicked, and a toast that vanishes under the pointer puts the owner back
    // on the walk to Settings this feature exists to remove.
    vi.useFakeTimers();
    try {
      render(<ToastHost />);
      dispatch({ message: "plain notice" });
      dispatch({ message: "an email is waiting", action: { open: "settings", section: "email" } });

      act(() => { vi.advanceTimersByTime(8_001); });
      const left = screen.getAllByRole("status").map((el) => el.textContent);
      expect(left).toHaveLength(1);
      expect(left[0]).toContain("an email is waiting");

      act(() => { vi.advanceTimersByTime(NOTICE_AUTO_HIDE_MS - 8_000); });
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the X and the destination in the desktop's language", () => {
    // The aria labels were the one part of a German desktop a screen reader
    // still heard in English (UI sweep 2026-09-07, shell-7).
    locale.current = "de";
    try {
      render(<ToastHost />);
      dispatch({ message: "Eine E-Mail wartet", action: { open: "settings", section: "email" } });
      expect(screen.getByRole("button", { name: "Schließen" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Eine E-Mail wartet — Einstellungen öffnen → E-Mail" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Dismiss|Open Settings/ })).toBeNull();
    } finally {
      locale.current = "en";
    }
  });

  it("drops an action that is not on the allowlist rather than rendering it", () => {
    render(<ToastHost />);
    dispatch({ message: "one", action: { open: "settings", section: "system" } });
    dispatch({ message: "two", action: { open: "browser", section: "email" } });
    dispatch({ message: "three", action: { open: "settings", section: "email", href: "https://example.invalid" } });
    dispatch({ message: "four", action: "settings" });
    dispatch({ message: "five", action: { open: "constructor", section: "email" } });

    // Only the one legitimate pair becomes a button, and the smuggled `href`
    // did not travel with it.
    const actionable = screen.getAllByRole("button").filter((b) => b.getAttribute("aria-label")?.endsWith("Open Settings → Email"));
    expect(actionable).toHaveLength(1);
    expect(actionable[0].textContent).toContain("three");
    expect(actionable[0].outerHTML).not.toContain("example.invalid");
  });
});

/**
 * The cloud budget notice (TASK-3655): the owner-notice ring keeps an entry for
 * a minute and nothing acknowledges it, so the notice is kept on the box and
 * the owner's desktop asks for it — when it opens and every minute while it is
 * on screen — shows it as an ordinary toast and then acknowledges it.
 */
describe("ToastHost's cloud budget notice", () => {
  const URL = "/setup-api/coding-agent/machines/budget/notice";
  const NOTICE = { month: "2026-12", level: "warn", capEur: 200, message: "Coding Agent cloud budget: EUR 170.00 of EUR 200.00 spent in 2026-12 (85%)." };
  let answer: { status: number; notice: unknown };
  let fetchMock: ReturnType<typeof vi.fn>;
  /** What the browser finds where the newest toast was drawn: the toast, or whatever is there instead (null: past the screen's edge). */
  let atToast: (x: number, y: number) => Element | null;
  const posts = () => fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === "POST");

  beforeEach(() => {
    answer = { status: 200, notice: NOTICE };
    fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ acknowledged: true }), { status: 200 });
      return new Response(JSON.stringify({ notice: answer.notice }), { status: answer.status });
    });
    vi.stubGlobal("fetch", fetchMock);
    atToast = () => screen.queryByTestId("toast-host")?.lastElementChild ?? null;
    Object.defineProperty(document, "elementFromPoint", { configurable: true, value: (x: number, y: number) => atToast(x, y) });
  });
  afterEach(() => {
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("shows the pending notice once as a toast, and acknowledges exactly that notice", async () => {
    render(<ToastHost budgetNotice />);
    expect(await screen.findByText(NOTICE.message)).toBeInTheDocument();
    await waitFor(() => expect(posts()).toHaveLength(1), { timeout: 4_000 });
    expect(posts()[0][0]).toBe(URL);
    expect(JSON.parse(String((posts()[0][1] as RequestInit).body))).toEqual({ month: NOTICE.month, level: NOTICE.level, capEur: NOTICE.capEur });
    expect(screen.getAllByText(NOTICE.message)).toHaveLength(1);
  });

  it("shows nothing, and acknowledges nothing, when the box has nothing pending — the reload after the acknowledgement", async () => {
    answer = { status: 200, notice: null };
    render(<ToastHost budgetNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId("toast-host")).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("does not count a notice as shown when the box refused to give it", async () => {
    answer = { status: 403, notice: NOTICE };
    render(<ToastHost budgetNotice />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(NOTICE.message)).toBeNull();
    expect(posts()).toHaveLength(0);
  });

  it("asks nothing of a desktop that is not the owner's", async () => {
    render(<ToastHost />);
    render(<ToastHost budgetNotice={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("asks again every minute while the page is on screen, and not into a hidden tab", async () => {
    vi.useFakeTimers();
    answer = { status: 200, notice: null };
    render(<ToastHost budgetNotice />);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // Raised meanwhile, with the desktop open: the next minute shows it.
    answer = { status: 200, notice: NOTICE };
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posts()).toHaveLength(1);
    // Acknowledged: the box has none, and the minute after shows nothing more.
    answer = { status: 200, notice: null };
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(posts()).toHaveLength(1);
  });

  it("is not shown, nor acknowledged, when the tab was hidden while the box answered", async () => {
    let hide = false;
    const visibility = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => (hide ? "hidden" : "visible"));
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ acknowledged: true }), { status: 200 });
      hide = true;
      return new Response(JSON.stringify({ notice: NOTICE }), { status: 200 });
    });
    try {
      render(<ToastHost budgetNotice />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByText(NOTICE.message)).toBeNull();
      expect(posts()).toHaveLength(0);
    } finally {
      visibility.mockRestore();
    }
  });

  it("waits, unacknowledged, while the screensaver covers the desktop, and is shown once that is closed", async () => {
    vi.useFakeTimers();
    answer = { status: 200, notice: null };
    render(<><ToastHost budgetNotice /><Screensaver appId="solar-system" url="/apps/solar-system/" name="Solar System" minutes={1} /></>);
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(screen.getByTestId("screensaver")).toBeInTheDocument();
    answer = { status: 200, notice: NOTICE };
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
    expect(screen.queryByText(NOTICE.message)).toBeNull();
    expect(posts()).toHaveLength(0);
    // The owner is back: the next ask shows it and acknowledges it.
    act(() => { fireEvent.keyDown(document.body, { key: "a" }); });
    expect(screen.queryByTestId("screensaver")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(59_200); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posts()).toHaveLength(1);
  });

  it.each([
    ["below the screen's edge, under the cards that fill the column", () => null],
    ["under a dialog", () => document.body],
  ])("is not acknowledged when it was drawn %s, and is shown again until it is seen", async (_where, instead) => {
    vi.useFakeTimers();
    const toast = atToast;
    atToast = instead;
    render(<ToastHost budgetNotice />);
    // Drawn when `act` ends, looked for half a second after it was raised.
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(posts()).toHaveLength(0);
    // The cards or the dialog are gone: the next ask shows it and acknowledges it.
    atToast = toast;
    await act(async () => { await vi.advanceTimersByTimeAsync(59_100); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posts()).toHaveLength(1);
  });

  it("is not acknowledged while something covers only the middle of it", async () => {
    vi.useFakeTimers();
    const drawn = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(1100, 16, 320, 160));
    const toast = atToast;
    // A dialog over the middle: the toast's top and bottom are still to be seen.
    atToast = (x, y) => (y > 60 && y < 130 ? document.body : toast(x, y));
    try {
      render(<ToastHost budgetNotice />);
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(posts()).toHaveLength(0);
      atToast = toast;
      await act(async () => { await vi.advanceTimersByTimeAsync(59_100); });
      expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(posts()).toHaveLength(1);
    } finally {
      drawn.mockRestore();
    }
  });

  it.each([
    ["one that is on the screen while the notice is not", 1, true],
    ["four that pushed it out", 4, false],
  ])("is not acknowledged for a later toast: %s", async (_what, later, stillThere) => {
    vi.useFakeTimers();
    render(<ToastHost budgetNotice />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    // `atToast` finds the newest toast, which is now another one.
    act(() => { for (let i = 0; i < later; i++) window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: `Another ${i}` } })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(screen.queryByText(NOTICE.message) !== null).toBe(stillThere);
    expect(posts()).toHaveLength(0);
    // The others are gone: the next ask shows it (drawn when `act` ends) and acknowledges it.
    await act(async () => { await vi.advanceTimersByTimeAsync(59_100); });
    expect(screen.getByText(NOTICE.message)).toBeInTheDocument();
    expect(screen.queryByText("Another 0")).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(posts()).toHaveLength(1);
  });

  it("is acknowledged when it is seen, a later toast below it or not", async () => {
    vi.useFakeTimers();
    atToast = () => screen.queryByText(NOTICE.message);
    render(<ToastHost budgetNotice />);
    await act(async () => { await vi.advanceTimersByTimeAsync(100); });
    act(() => { window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: "Another" } })); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(posts()).toHaveLength(1);
  });

  it("is not shown, nor acknowledged, under an element in fullscreen", async () => {
    Object.defineProperty(document, "fullscreenElement", { value: document.createElement("video"), configurable: true });
    try {
      render(<ToastHost budgetNotice />);
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await act(async () => { await Promise.resolve(); });
      expect(screen.queryByText(NOTICE.message)).toBeNull();
      expect(posts()).toHaveLength(0);
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
  });

  it("is not shown into a tab nobody can see: it would count as shown", async () => {
    const hidden = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    try {
      render(<ToastHost budgetNotice />);
      await act(async () => { await Promise.resolve(); });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(screen.queryByText(NOTICE.message)).toBeNull();
    } finally {
      hidden.mockRestore();
    }
  });
});

describe("ToastHost: the assistant's birthday (TASK-3940)", () => {
  /** The box: due until one desktop takes it. */
  let due: boolean;
  let fetchMock: ReturnType<typeof vi.fn<(url: string, init?: RequestInit) => Promise<Response>>>;
  const claims = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

  beforeEach(() => {
    due = true;
    fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(JSON.stringify({ age: { since: "2025-02-01", years: 1, months: 0, days: 0, birthday: due } }));
      const notice = due ? { name: "Clawdia", years: 1 } : null;
      due = false;
      return new Response(JSON.stringify({ notice }));
    });
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    locale.current = "en";
    vi.unstubAllGlobals();
  });

  it.each([
    ["en", "Clawdia is 1 year old today. Happy birthday!"],
    ["de", "Clawdia wird heute 1 Jahr alt. Alles Gute zum Geburtstag!"],
  ] as const)("is one toast in the desktop's language (%s), of two desktops and after a reload", async (lang, text) => {
    locale.current = lang;
    const raised = vi.fn();
    window.addEventListener(TOAST_EVENT, raised);
    const { unmount } = render(<><ToastHost birthdayNotice /><ToastHost birthdayNotice /></>);
    expect(await screen.findAllByText(text)).not.toHaveLength(0);
    await settle();
    // Both asked; the box gave it to one.
    expect(raised).toHaveBeenCalledTimes(1);
    window.removeEventListener(TOAST_EVENT, raised);
    unmount();
    render(<ToastHost birthdayNotice />);
    await settle();
    expect(screen.queryByText(text)).toBeNull();
  });

  it("is not taken on another day, nor by a desktop that is not the owner's", async () => {
    render(<ToastHost />);
    await settle();
    expect(fetchMock).not.toHaveBeenCalled();
    due = false;
    render(<ToastHost birthdayNotice />);
    await settle();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(claims()).toHaveLength(0);
  });

  it("waits, not taken, while nobody could see it", async () => {
    Object.defineProperty(document, "fullscreenElement", { value: document.createElement("video"), configurable: true });
    try {
      render(<ToastHost birthdayNotice />);
      await settle();
      expect(claims()).toHaveLength(0);
      expect(due).toBe(true);
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
  });

  it("is kept until it can be seen when the owner looks away while it is taken", async () => {
    const box = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") Object.defineProperty(document, "fullscreenElement", { value: document.createElement("video"), configurable: true });
      return box(url, init);
    });
    const text = "Clawdia is 1 year old today. Happy birthday!";
    try {
      render(<ToastHost birthdayNotice />);
      await settle();
      expect(claims()).toHaveLength(1);
      expect(screen.queryByText(text)).toBeNull();
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
    expect(await screen.findByText(text, undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it("is kept until What's new is closed when that opens while it is taken", async () => {
    const box = fetchMock.getMockImplementation()!;
    let answer = () => {};
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") await new Promise<void>((resolve) => { answer = resolve; });
      return box(url, init);
    });
    const text = "Clawdia is 1 year old today. Happy birthday!";
    const { rerender } = render(<ToastHost birthdayNotice />);
    await settle();
    expect(claims()).toHaveLength(1);
    rerender(<ToastHost birthdayNotice={false} />);
    answer();
    await settle();
    expect(screen.queryByText(text)).toBeNull();
    rerender(<ToastHost birthdayNotice />);
    expect(await screen.findByText(text, undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  it("stops waiting when the desktop goes away", async () => {
    const box = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (url, init) => {
      if (init?.method === "POST") Object.defineProperty(document, "fullscreenElement", { value: document.createElement("video"), configurable: true });
      return box(url, init);
    });
    const raised = vi.fn();
    window.addEventListener(TOAST_EVENT, raised);
    try {
      const { unmount } = render(<ToastHost birthdayNotice />);
      await settle();
      expect(claims()).toHaveLength(1);
      unmount();
    } finally {
      delete (document as { fullscreenElement?: unknown }).fullscreenElement;
    }
    await new Promise((resolve) => setTimeout(resolve, 1200));
    window.removeEventListener(TOAST_EVENT, raised);
    expect(raised).not.toHaveBeenCalled();
  });
});
