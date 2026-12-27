import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { settingsBox, type BoxPerson, type BoxState } from "@/tests/helpers/settings-box";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { translations } from "@/lib/translations";

/** Settings' first page and its search, over a pretend box (TASK-3907). */
vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  I18nProvider: ({ children }: { children: React.ReactNode }) => children,
  useT: () => ({ locale: "en", setLocale: () => {}, t: T }),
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

function serve(state: BoxState, person: BoxPerson = "owner") {
  const box = settingsBox({ state, person, locale: "en", harness: "openclaw", monitors: false });
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL, init?: RequestInit) => {
    const body = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : {};
    return await box((init?.method ?? "GET").toUpperCase(), new URL(String(input), "http://box.test"), body) ?? Response.json({});
  }));
}

beforeEach(() => _resetSessionUserForTest());
afterEach(() => vi.unstubAllGlobals());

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
