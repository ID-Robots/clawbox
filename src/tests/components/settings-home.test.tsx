import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { settingsBox, type BoxPerson, type BoxState } from "@/tests/helpers/settings-box";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { translations } from "@/lib/translations";
import { mobileBackDepth } from "@/lib/mobile-back";
import { notifyProvidersChanged } from "@/lib/ui-events";
import { resetHarnessCache } from "@/lib/client-harness";
import { Choices } from "@/components/kit";

/** Settings' first page and its search, over a pretend box (TASK-3907). */
let locale = "en";
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  I18nProvider: ({ children }: { children: React.ReactNode }) => children,
  useT: () => ({ locale, setLocale: () => {}, t: T }),
}));
const T = (key: string, params?: Record<string, string | number>) => {
  let out = translations.en[key] ?? key;
  for (const [name, value] of Object.entries(params ?? {})) out = out.replaceAll(`{${name}}`, String(value));
  return out;
};

const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false, wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(), onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
};

/** What a test answers itself, before the pretend box is asked. */
let instead: (path: string, method: string) => Response | Promise<Response> | undefined = () => undefined;
function serve(state: BoxState, person: BoxPerson = "owner", harness: "openclaw" | "hermes" = "openclaw") {
  const box = settingsBox({ state, person, locale: "en", harness, monitors: false });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const mine = instead(String(input), (init?.method ?? "GET").toUpperCase());
    if (mine) return mine;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    return await box((init?.method ?? "GET").toUpperCase(), new URL(String(input), "http://box.test"), body) ?? Response.json({});
  }));
}

beforeEach(() => { _resetSessionUserForTest(); resetHarnessCache(); instead = () => undefined; locale = "en"; });
afterEach(() => vi.unstubAllGlobals());
const pause = (ms = 0) => act(async () => { await new Promise((done) => setTimeout(done, ms)); });
/** A promise and what settles it. */
function held<V>() { let give!: (value: V) => void; const later = new Promise<V>((done) => { give = done; }); return { later, give }; }
const search = (words: string, id: string) => { fireEvent.change(screen.getByTestId("settings-search"), { target: { value: words } }); fireEvent.click(screen.getByTestId(`settings-found-${id}`)); };

const verdict = () => screen.getByTestId("settings-home-verdict");

describe("Settings → Home", () => {
  it("says all is well only once the box has answered, and then offers no main action", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    expect(verdict()).toHaveAttribute("data-tone", "busy");
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "good"));
    expect(verdict()).toHaveTextContent("Everything is working");
    expect(screen.queryByTestId("settings-home-needs")).toBeNull();
    expect(document.querySelectorAll('.k-btn[data-kind="main"]')).toHaveLength(0);
    await waitFor(() => expect(screen.getByTestId("settings-fact-chats")).toHaveTextContent("Telegram, Email"));
    expect(screen.getByTestId("settings-fact-internet")).toHaveTextContent("Garden House");
  });

  it("lists what waits for the owner, one main action, and each goes to its page", async () => {
    serve("attention");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(screen.getByTestId("settings-need-telegram")).toBeInTheDocument());
    for (const need of ["signIn", "mails", "disk", "memory", "update"]) expect(await screen.findByTestId(`settings-need-${need}`)).toBeInTheDocument();
    expect(verdict()).toHaveAttribute("data-tone", "warn");
    expect(within(screen.getByTestId("settings-home-needs")).getAllByRole("button").filter((b) => b.dataset.kind === "main")).toHaveLength(1);
    fireEvent.click(within(screen.getByTestId("settings-need-telegram")).getByRole("button"));
    expect(await screen.findByRole("region", { name: "Telegram" })).toBeInTheDocument();
  });

  it("never says all is well over a box that is offline or does not answer", async () => {
    serve("trouble");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "bad"));
    expect(verdict()).toHaveTextContent("Your ClawBox is not online");
    await waitFor(() => expect(screen.getByTestId("settings-fact-health")).toHaveTextContent("No answer"));
  });

  it("shows no green dot beside an online AI that the box cannot reach, here and on the AI page", async () => {
    serve("trouble");
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "bad"));
    const ai = screen.getByTestId("settings-fact-ai");
    await waitFor(() => expect(ai).toHaveTextContent("ClawBox AI needs the internet"));
    expect(ai.querySelector('[data-tone="good"]')).toBeNull();
    fireEvent.click(ai);
    const now = await screen.findByTestId("settings-ai-now");
    await waitFor(() => expect(now).toHaveTextContent("Cannot answer without the internet"));
  });

  it("asks first for what it shows, and for the chat apps only once that is there", async () => {
    serve("calm");
    const box = vi.mocked(fetch);
    const real = box.getMockImplementation()!;
    let answer!: () => void;
    const held = new Promise<void>((resolve) => { answer = resolve; });
    box.mockImplementation(async (input, init) => { if (String(input).includes("/system/stats")) await held; return real(input, init); });
    const asked = (what: string) => box.mock.calls.some(([input]) => String(input).includes(what));
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(asked("/setup-api/ai-models/status")).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 400));
    for (const channel of ["telegram", "email", "whatsapp", "discord"]) expect(asked(`/setup-api/${channel}/status`), channel).toBe(false);
    // Another page's business, and not Home's at all.
    for (const other of ["/setup-api/wifi/saved", "/setup-api/system/hotspot"]) expect(asked(other), other).toBe(false);
    answer();
    await waitFor(() => expect(asked("/setup-api/telegram/status")).toBe(true));
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "good"));
  });

  it("is not shown to another user of the box, who starts at the look", async () => {
    serve("attention", "member");
    render(<SettingsApp ui={ui} />);
    expect(await screen.findByRole("region", { name: "Look and language" })).toBeInTheDocument();
    for (const page of ["home", "update", "people"]) expect(screen.queryByTestId(`settings-nav-${page}`)).toBeNull();
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "update add user reset" } });
    for (const id of ["update", "people", "reset"]) expect(screen.queryByTestId(`settings-found-${id}`)).toBeNull();
  });
});

describe("Settings: the search", () => {
  it("answers a question, and Enter goes there", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const box = screen.getByTestId("settings-search");
    fireEvent.change(box, { target: { value: "why is it slow" } });
    expect(screen.getAllByRole("option")[0]).toHaveTextContent("Health");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await screen.findByRole("region", { name: "Health" })).toBeInTheDocument();
    expect(box).toHaveValue("");
  });

  it("leaves the keys to the input method while a word is being composed", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const box = screen.getByTestId("settings-search");
    fireEvent.change(box, { target: { value: "why is it slow" } });
    fireEvent.keyDown(box, { key: "Enter", isComposing: true });
    expect(box).toHaveValue("why is it slow");
    expect(screen.queryByRole("region", { name: "Health" })).toBeNull();
  });

  it("opens the page to connect an AI for whoever looked for that", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "my own ChatGPT account" } });
    fireEvent.click(screen.getByTestId("settings-found-aiConnect"));
    expect(await screen.findByTestId("settings-ai-connect-panel")).toBeInTheDocument();
    expect(screen.getByTestId("settings-ai-back")).toBeInTheDocument();
  });

  it("says so when there is nothing, and Escape clears it without closing the window", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const box = screen.getByTestId("settings-search");
    fireEvent.change(box, { target: { value: "zzzz" } });
    expect(screen.getByText(/Nothing found for “zzzz”/)).toBeInTheDocument();
    const outside = vi.fn();
    window.addEventListener("keydown", outside);
    fireEvent.keyDown(box, { key: "Escape" });
    window.removeEventListener("keydown", outside);
    expect(box).toHaveValue("");
    expect(outside).not.toHaveBeenCalled();
  });
});

describe("Settings: what the redesign must not lose", () => {
  it("keeps what is half typed when the language changes", async () => {
    serve("calm");
    const { rerender } = render(<SettingsApp ui={ui} />);
    fireEvent.click(screen.getByTestId("settings-nav-wifi"));
    fireEvent.click(await screen.findByTestId("settings-rename"));
    const name = await screen.findByPlaceholderText("clawbox");
    await waitFor(() => expect(name).not.toHaveValue(""));
    fireEvent.change(name, { target: { value: "greenhouse" } });
    locale = "de";
    rerender(<SettingsApp ui={ui} />);
    await pause();
    expect(screen.getByPlaceholderText("clawbox")).toHaveValue("greenhouse");
  });

  it("claims Back for its list of pages on a phone only, not in a small window on a desktop", async () => {
    serve("calm");
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(500);
    const wide = window.innerWidth;
    try {
      render(<SettingsApp ui={ui} />);
      fireEvent.click(screen.getByTestId("settings-nav-system"));
      await screen.findByRole("region", { name: "Health" });
      expect(mobileBackDepth()).toBe(0);
      act(() => { window.innerWidth = 390; window.dispatchEvent(new Event("resize")); });
      expect(mobileBackDepth()).toBe(1);
    } finally { window.innerWidth = wide; }
  });

  it("leaves the keyboard on the tab that was pressed", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    fireEvent.click(screen.getByTestId("settings-nav-ai"));
    const box = await screen.findByTestId("settings-ai-tab-box");
    act(() => box.focus());
    fireEvent.click(box);
    await waitFor(() => expect(screen.getByTestId("settings-ai-tab-box")).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByTestId("settings-ai-tab-box")).toHaveFocus();
  });

  it("opens what was searched for also when its page is up already, every time", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    fireEvent.click(screen.getByTestId("settings-nav-ai"));
    const spend = () => screen.getByTestId("settings-ai-spend");
    await waitFor(() => expect(spend()).toHaveAttribute("aria-expanded", "false"));
    search("spend", "aiSpend");
    await waitFor(() => expect(spend()).toHaveAttribute("aria-expanded", "true"));
    fireEvent.click(spend());
    expect(spend()).toHaveAttribute("aria-expanded", "false");
    search("spend", "aiSpend");
    await waitFor(() => expect(spend()).toHaveAttribute("aria-expanded", "true"));
    search("my own ChatGPT account", "aiConnect");
    fireEvent.click(await screen.findByTestId("settings-ai-back"));
    expect(screen.queryByTestId("settings-ai-connect-panel")).toBeNull();
    search("my own ChatGPT account", "aiConnect");
    expect(await screen.findByTestId("settings-ai-connect-panel")).toBeInTheDocument();
  });

  it("finds no databases on a box whose Performance page has none", async () => {
    serve("calm", "owner", "hermes");
    render(<SettingsApp ui={ui} />);
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "database" } });
    await waitFor(() => expect(screen.queryByTestId("settings-found-databases")).toBeNull());
  });

  it("brings the result that the keys are on into view", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const shown = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value(this: HTMLElement) { shown(this.textContent); } });
    try {
      const box = screen.getByTestId("settings-search");
      fireEvent.change(box, { target: { value: "a" } });
      const second = screen.getAllByRole("option")[1].textContent;
      shown.mockClear();
      fireEvent.keyDown(box, { key: "ArrowDown" });
      expect(shown).toHaveBeenLastCalledWith(second);
    } finally { delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView; }
  });

  it("gives up on a box that does not say which AI answers, says so, and asks again when told to", async () => {
    serve("calm");
    let dead = true;
    instead = (path) => (dead && path.includes("/ai-models/status") ? Response.json({}, { status: 503 }) : undefined);
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(screen.getByTestId("settings-fact-ai")).toHaveTextContent("No answer"));
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "warn"));
    dead = false;
    fireEvent.click(within(verdict()).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "good"));
  });

  it("lets no older question's answer name the AI of before", async () => {
    serve("calm");
    let dead = true;
    const held: ((answer: Response) => void)[] = [];
    instead = (path) => (!path.includes("/ai-models/status") ? undefined : dead ? Response.json({}, { status: 503 }) : new Promise<Response>((resolve) => { held.push(resolve); }) as unknown as Response);
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(screen.getByTestId("settings-fact-ai")).toHaveTextContent("No answer"));
    dead = false;
    const again = within(verdict()).getByRole("button", { name: "Try again" });
    fireEvent.click(again);
    fireEvent.click(again);
    await waitFor(() => expect(held).toHaveLength(2));
    const says = (providerLabel: string) => Response.json({ connected: true, provider: "x", providerLabel, mode: null, model: null, clawaiTier: null });
    await act(async () => { held[1](says("The new one")); });
    await waitFor(() => expect(screen.getByTestId("settings-fact-ai")).toHaveTextContent("The new one"));
    await act(async () => { held[0](says("The old one")); });
    await pause(5);
    expect(screen.getByTestId("settings-fact-ai")).toHaveTextContent("The new one");
  });

  it("takes no empty answer for which AI answers after a provider was saved", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const ai = screen.getByTestId("settings-fact-ai");
    await waitFor(() => expect(ai).toHaveTextContent("ClawBox AI"));
    instead = (path) => (path.includes("/ai-models/status") ? Response.json({ error: "busy" }, { status: 503 }) : undefined);
    act(() => notifyProvidersChanged());
    await pause(5);
    expect(ai).toHaveTextContent("ClawBox AI");
  });

  it("takes no error for which AI answers right after one was connected here", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:select-ai-provider", { detail: { providerId: "google" } })); });
    const panel = await screen.findByTestId("settings-ai-connect-panel");
    const key = await waitFor(() => { const field = panel.querySelector<HTMLInputElement>('input[type="password"]'); expect(field).not.toBeNull(); return field!; });
    instead = (path, method) => {
      if (method === "POST" && path.includes("/ai-models/configure")) return Response.json({ success: true });
      return path.includes("/ai-models/status") ? Response.json({ error: "busy" }, { status: 503 }) : undefined;
    };
    fireEvent.change(key, { target: { value: "sk-placeholder" } });
    fireEvent.click(within(panel).getAllByRole("button").find((one) => /^Connect/.test(one.textContent ?? ""))!);
    expect(await screen.findByTestId("settings-ai-now")).toHaveTextContent("ClawBox AI");
    await pause(20);
    expect(screen.getByTestId("settings-ai-now")).toHaveTextContent("ClawBox AI");
  });

  it("does not let the figures of an older question stand over a newer one's", async () => {
    serve("calm");
    const slow = held<Response>();
    let asked = 0;
    let ask: (() => void) | undefined;
    const every = vi.spyOn(window, "setInterval").mockImplementation(((run: () => void, ms?: number) => { if (ms === 3000) ask = run; return 0; }) as typeof window.setInterval);
    const shape = await (await fetch("/setup-api/system/stats")).json() as { cpu: object };
    const figures = (usage: number) => Response.json({ ...shape, cpu: { ...shape.cpu, usage } });
    instead = (path) => {
      if (!path.includes("/system/stats")) return undefined;
      asked += 1;
      return asked === 1 ? slow.later : figures(37);
    };
    try {
      const w = window as unknown as { __clawboxPendingSettingsSection?: string };
      w.__clawboxPendingSettingsSection = "system";
      render(<SettingsApp ui={ui} />);
      await waitFor(() => expect(ask).toBeDefined());
      act(() => ask!());
      const card = await screen.findByTestId("settings-resources");
      expect(card).toHaveTextContent("37%");
      await act(async () => { slow.give(figures(91)); });
      await pause(5);
      expect(card).toHaveTextContent("37%");
      expect(card).not.toHaveTextContent("91%");
    } finally { every.mockRestore(); }
  });

  it("asks again whether the box is online on the way from Home to the AI page", async () => {
    serve("calm");
    const asked = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("/network/internet")).length;
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(asked()).toBe(1));
    fireEvent.click(screen.getByTestId("settings-nav-ai"));
    await waitFor(() => expect(asked()).toBe(2));
  });

  it("does not call a box up to date whose running build is not the code it holds", async () => {
    serve("calm");
    instead = (path) => (path.includes("/system/build-identity") ? Response.json({
      build: { shortCommit: "aaaaaaa", branch: "beta", builtAt: null }, deployedBuildId: "x",
      checkout: { commit: "bbbbbbbb", shortCommit: "bbbbbbb", branch: "beta", dirty: false, committedAt: null }, pin: { branch: "beta", source: "checkout-branch", commit: null, pinned: false },
      drift: { buildVsCheckout: "drift", checkoutVsPin: "unknown", detected: true, reasons: ["other build"], codes: ["build-from-other-commit"] },
    }) : undefined);
    render(<SettingsApp ui={ui} />);
    await waitFor(() => expect(verdict()).toHaveAttribute("data-tone", "good"));
    await waitFor(() => expect(screen.getByTestId("settings-fact-version")).toHaveTextContent(/4\.5\.1|Up to date/));
    await pause(5);
    expect(screen.getByTestId("settings-fact-version")).not.toHaveTextContent("Up to date");
  });

  it("starts only what was asked for last: the plan's sign-in, or another provider", async () => {
    serve("calm");
    render(<SettingsApp ui={ui} />);
    const signIns = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).includes("/clawai/start")).length;
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:open-clawai-offer")); });
    await waitFor(() => expect(signIns()).toBe(1));
    fireEvent.click(await screen.findByTestId("settings-ai-back"));
    act(() => { window.dispatchEvent(new CustomEvent("clawbox:select-ai-provider", { detail: { providerId: "openai" } })); });
    await screen.findByTestId("settings-ai-connect-panel");
    await pause(20);
    expect(signIns()).toBe(1);
  });

  it("keeps two windows that ask the same question apart", () => {
    const options = [{ id: "a", label: "A" }, { id: "b", label: "B" }];
    render(<>
      <Choices name="theme" label="One" value="a" onPick={() => {}} options={options} />
      <Choices name="theme" label="Two" value="a" onPick={() => {}} options={options} />
    </>);
    // One name is one group to the browser: a pick in the second window would take the first one's mark away.
    const [one, two] = screen.getAllByRole<HTMLInputElement>("radio", { name: "A" });
    expect(one.name).not.toBe(two.name);
  });
});

describe("Settings → Restart and power", () => {
  /** Press Restart and say yes, on a box that takes the job. */
  async function restart() {
    fireEvent.click(await screen.findByTestId("settings-nav-power"));
    fireEvent.click(await screen.findByTestId("settings-restart"));
    fireEvent.click(await screen.findByTestId("settings-power-yes"));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  }
  afterEach(() => vi.useRealTimers());

  it("does not call a box back that has not gone yet", async () => {
    serve("calm");
    let up = true;
    instead = (path) => {
      if (path.includes("/system/power") && !path.includes("profile")) return Response.json({ success: true });
      if (path.includes("/setup/status") && !up) return Promise.reject(new Error("gone"));
      return undefined;
    };
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<SettingsApp ui={ui} />);
    await restart();
    // In steps: the first one ends the wait, and the asking starts only once that is on the screen.
    for (let i = 0; i < 4; i += 1) await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(screen.queryByText(T("tray.backOnline"))).toBeNull();
    up = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(7_000); });
    up = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(3_500); });
    expect(screen.getByText(T("tray.backOnline"))).toBeInTheDocument();
  });

  it("holds the keyboard on the screen over everything while the box is away", async () => {
    serve("calm");
    instead = (path) => (path.includes("/system/power") && !path.includes("profile") ? Response.json({ success: true }) : undefined);
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<SettingsApp ui={ui} />);
    await restart();
    const away = (await screen.findByText(T("tray.restarting"))).closest('[role="dialog"], [tabindex="-1"]');
    expect(away).not.toBeNull();
    await waitFor(() => expect(away!.contains(document.activeElement)).toBe(true));
  });
});

describe("Look and language", () => {
  it("says when the box did not take the theme, and tries it again", async () => {
    serve("calm");
    let refuse = true;
    const sent: string[] = [];
    instead = (path, method) => {
      if (method !== "POST" || !path.startsWith("/setup-api/preferences")) return undefined;
      sent.push(path);
      return Response.json({}, { status: refuse ? 400 : 200 });
    };
    (window as Window & { __clawboxPendingSettingsSection?: string }).__clawboxPendingSettingsSection = "appearance";
    render(<SettingsApp ui={ui} />);
    fireEvent.click(await screen.findByTestId("theme-light"));
    const note = await screen.findByTestId("theme-unsaved");
    expect(screen.getByTestId("theme-light")).toHaveAttribute("aria-pressed", "true");
    refuse = false;
    fireEvent.click(within(note).getByRole("button", { name: T("set.tryAgain") }));
    await waitFor(() => expect(screen.queryByTestId("theme-unsaved")).toBeNull());
    expect(sent).toHaveLength(2);
    window.localStorage.clear();
  });
});
