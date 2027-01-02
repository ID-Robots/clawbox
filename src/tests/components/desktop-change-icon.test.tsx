import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import StandaloneAppPage from "@/app/app/[id]/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { ICON_COLOR_SETS } from "@/lib/icon-colors";
import { translations } from "@/lib/translations";
import { mobileBackDepth, runMobileBack } from "@/lib/mobile-back";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

// "Change icon" in the menu of one desktop icon (TASK-3925): who is offered it,
// what the dialog says while the box draws and when it cannot, and that a new
// picture takes the old one's place everywhere at once.

vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useParams: () => ({ id: "terminal" }),
}));
vi.mock("@/components/TerminalTabs", () => ({ default: () => null }));
vi.mock("@/components/Mascot", () => ({ default: () => null }));
vi.mock("@/components/ChatPopup", () => ({ default: () => null, CHAT_PANEL_GAP: 12 }));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => null }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const ROUTE = "/setup-api/apps/custom-icon";
let isOwner = true;
/** What the box holds, by desktop id. */
let icons: Record<string, number> = {};
let drawings: { body: Record<string, unknown>; signal: AbortSignal; finish: (status: number, body: unknown) => void }[] = [];
let restoreFails = false;
/** When set, a restore answers only once this has its resolver called, in the order the test picks. */
let heldRestores: (() => void)[] | null = null;
/** The same for reads of the list. */
let heldReads: (() => void)[] | null = null;

const answer = (body: unknown, status = 200) => ({
  ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body),
});

const fetchStub = vi.fn(async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url === ROUTE) {
    if (init?.method === "POST") {
      return new Promise((resolve, reject) => {
        init.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")));
        drawings.push({ body: JSON.parse(String(init.body)), signal: init.signal!, finish: (status, body) => resolve(answer(body, status)) });
      });
    }
    if (init?.method === "DELETE") {
      if (restoreFails) return answer({ code: "failed" }, 500);
      icons = { ...icons };
      delete icons[JSON.parse(String(init.body)).id];
      const now = answer({ icons });
      const held = heldRestores;
      if (held) return new Promise((resolve) => held.push(() => resolve(now)));
    }
    const now = answer({ icons });
    const held = heldReads;
    return held ? new Promise((resolve) => held.push(() => resolve(now))) : now;
  }
  if (url.includes("/setup-api/users/me")) return answer({ username: isOwner ? "clawbox" : "alice", isOwner, multiUser: true });
  if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
  if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
  if (url.includes("/setup-api/preferences?all=1")) {
    return answer({
      installed_apps: ["settings"],
      installed_meta: { settings: { name: "My Notes", color: "#0ea5e9", webappUrl: "/setup-api/webapps?app=settings" } },
    });
  }
  return answer({});
});

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  isOwner = true;
  icons = {};
  drawings = [];
  restoreFails = false;
  heldRestores = null;
  heldReads = null;
  // `mockReset` between cases keeps the implementation a vi.fn was made with.
  vi.stubGlobal("fetch", fetchStub);
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false, media: query, onchange: null, addListener: () => {}, removeListener: () => {},
    addEventListener: () => {}, removeEventListener: () => {}, dispatchEvent: () => false,
  }));
});

afterEach(async () => {
  // The desktop's debounced writes land in the case that caused them.
  await act(() => new Promise((r) => setTimeout(r, 650)));
  vi.unstubAllGlobals();
});

/** The pictures drawn inside one desktop icon: `settings` is the installed app, `desktop-settings` the built-in. */
const tile = (iconId: string) => document.querySelector(`[data-desktop-icon-id="${iconId}"]`);
const pictureOf = (iconId: string) => tile(iconId)?.querySelector("img")?.getAttribute("src") ?? null;
const customUrl = (id: string) => `${ROUTE}?id=${id}&v=${icons[id]}`;

async function openMenu(iconId: string) {
  await waitFor(() => expect(tile(iconId)).not.toBeNull());
  fireEvent.contextMenu(tile(iconId)!.querySelector("button")!);
  await screen.findByTestId("desktop-context-menu");
}
async function openDialog(iconId: string) {
  await openMenu(iconId);
  fireEvent.click(await screen.findByTestId("ctx-change-icon"));
  return screen.findByTestId("change-icon-dialog");
}
function describeIcon(text: string) {
  fireEvent.change(screen.getByTestId("change-icon-prompt"), { target: { value: text } });
  fireEvent.submit(screen.getByTestId("change-icon-prompt").closest("form")!);
}

describe("the menu of one icon", () => {
  it("offers Change icon to the owner, and Restore only where a picture was chosen", async () => {
    icons = { "installed-settings": 7 };
    render(<ChromeDesktop />);
    await waitFor(() => expect(pictureOf("settings")).toBe(customUrl("installed-settings")));
    // The built-in app of the same id keeps its own icon.
    expect(pictureOf("desktop-settings")).toBeNull();

    await openMenu("desktop-settings");
    expect(await screen.findByText("Change icon")).toBeInTheDocument();
    expect(screen.queryByText("Restore original icon")).toBeNull();
    await openMenu("settings");
    expect(await screen.findByText("Restore original icon")).toBeInTheDocument();
  });

  it("offers it to nobody the route would refuse", async () => {
    isOwner = false;
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    await openMenu("desktop-settings");
    expect(screen.queryByTestId("ctx-change-icon")).toBeNull();
  });
});

describe("the dialog", () => {
  it("shows the drawing in progress, sends it once, and the new picture is everywhere the app is drawn", async () => {
    render(<ChromeDesktop />);
    const dialog = await openDialog("desktop-settings");
    expect(dialog).toHaveTextContent("Settings");
    expect(screen.getByTestId("change-icon-prompt")).toHaveFocus();
    expect(screen.getByTestId("change-icon-generate")).toBeDisabled();

    describeIcon("a blue rocket");
    fireEvent.submit(screen.getByTestId("change-icon-prompt").closest("form")!);
    expect(await screen.findByRole("status")).toHaveTextContent("Drawing the new icon");
    expect(screen.getByTestId("change-icon-generate")).toBeDisabled();
    expect(drawings.map((d) => d.body)).toEqual([{ id: "settings", prompt: "a blue rocket", name: "Settings" }]);

    icons = { settings: 11 };
    await act(async () => drawings[0].finish(200, { icons }));
    expect(screen.queryByTestId("change-icon-dialog")).toBeNull();
    expect(pictureOf("desktop-settings")).toBe(customUrl("settings"));
    // The shelf has it in the same render; the installed app of that id does not.
    expect([...document.querySelectorAll("img")].filter((img) => img.getAttribute("src") === customUrl("settings")).length).toBeGreaterThan(1);
    expect(pictureOf("settings")).toBe("/setup-api/apps/icon/settings");
  });

  it("starts on Automatic, which sends no colour, and sends the colour of a set once one is chosen", async () => {
    render(<ChromeDesktop />);
    await openDialog("desktop-settings");
    const radio = (name: string) => screen.getByRole("radio", { name });
    expect(radio("Automatic")).toBeChecked();
    expect(screen.getAllByRole("radio")).toHaveLength(3);

    fireEvent.click(radio("Light"));
    expect(screen.getAllByRole("radio").slice(3).map((r) => r.getAttribute("aria-label"))).toEqual(["Peach", "Pink", "Lilac", "Sky blue", "Aqua", "Mint", "Lemon", "Pearl"]);
    expect(radio("Peach")).toBeChecked();
    fireEvent.click(radio("Vivid"));
    expect(radio("Orange")).toBeChecked();
    fireEvent.click(radio("Violet"));
    describeIcon("a blue rocket");
    await waitFor(() => expect(drawings).toHaveLength(1));
    expect(drawings[0].body.color).toBe("#7C3AED");
    // The choice stays what was sent while it is drawn; Automatic is a choice again afterwards.
    fireEvent.click(radio("Automatic"));
    expect(radio("Violet")).toBeChecked();
    for (const group of screen.getAllByRole("radiogroup")) expect(group).toHaveAttribute("aria-disabled", "true");
    await act(async () => drawings[0].finish(500, { code: "failed" }));
    fireEvent.click(radio("Automatic"));
    fireEvent.submit(screen.getByTestId("change-icon-prompt").closest("form")!);
    await waitFor(() => expect(drawings).toHaveLength(2));
    expect(drawings[1].body).not.toHaveProperty("color");
  });

  it("has a name for the choice, the sets and every colour in all ten languages", () => {
    const keys = ["color", "automatic", ...Object.keys(ICON_COLOR_SETS), ...Object.values(ICON_COLOR_SETS).flat().map((c) => `color.${c.id}`)];
    for (const [locale, words] of Object.entries(translations)) {
      for (const key of keys) expect(words[`desktop.changeIcon.${key}`], `${locale} ${key}`).toBeTruthy();
    }
    expect(Object.keys(translations)).toHaveLength(10);
  });

  it.each([
    ["not_linked", "not linked to ClawBox AI"],
    ["allowance", "pictures are used up"],
    ["busy", "busy drawing other pictures"],
    ["local_only", "Local-only AI is on"],
    ["anything else", "could not be drawn"],
  ])("says why in plain words when the box answers %s, and keeps the text and the icon", async (code, words) => {
    render(<ChromeDesktop />);
    await openDialog("desktop-settings");
    describeIcon("a blue rocket");
    await waitFor(() => expect(drawings).toHaveLength(1));
    await act(async () => drawings[0].finish(500, { code }));
    expect(screen.getByRole("alert")).toHaveTextContent(words);
    expect(screen.getByTestId("change-icon-prompt")).toHaveValue("a blue rocket");
    expect(screen.getByTestId("change-icon-generate")).toBeEnabled();
    expect(pictureOf("desktop-settings")).toBeNull();
  });

  it("closes on Escape and stops the drawing", async () => {
    render(<ChromeDesktop />);
    await openDialog("settings");
    describeIcon("a blue rocket");
    await waitFor(() => expect(drawings).toHaveLength(1));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByTestId("change-icon-dialog")).toBeNull());
    expect(drawings[0].signal.aborted).toBe(true);
  });

  it("closes on the phone's Back, before anything under it", async () => {
    vi.stubGlobal("innerWidth", 390);
    render(<ChromeDesktop />);
    await openDialog("desktop-settings");
    await waitFor(() => expect(mobileBackDepth()).toBe(1));
    act(() => { expect(runMobileBack()).toBe(true); });
    expect(screen.queryByTestId("change-icon-dialog")).toBeNull();
    expect(mobileBackDepth()).toBe(0);
  });
});

describe("restoring", () => {
  it("puts the original back, and says so when it could not", async () => {
    icons = { settings: 7 };
    render(<ChromeDesktop />);
    await waitFor(() => expect(pictureOf("desktop-settings")).toBe(customUrl("settings")));
    restoreFails = true;
    await openMenu("desktop-settings");
    fireEvent.click(await screen.findByTestId("ctx-restore-icon"));
    expect(await screen.findByText("The original icon could not be restored. Try again.")).toBeInTheDocument();
    expect(pictureOf("desktop-settings")).toBe(customUrl("settings"));

    restoreFails = false;
    await openMenu("desktop-settings");
    fireEvent.click(await screen.findByTestId("ctx-restore-icon"));
    await waitFor(() => expect(pictureOf("desktop-settings")).toBeNull());
  });

  it("keeps both originals when two answers land in the other order", async () => {
    icons = { settings: 7, "installed-settings": 8 };
    render(<ChromeDesktop />);
    await waitFor(() => expect(pictureOf("desktop-settings")).toBe(customUrl("settings")));
    heldRestores = [];
    for (const id of ["desktop-settings", "settings"]) {
      await openMenu(id);
      fireEvent.click(await screen.findByTestId("ctx-restore-icon"));
    }
    await waitFor(() => expect(heldRestores).toHaveLength(2));
    const [first, second] = heldRestores;
    await act(async () => second());
    await act(async () => first());
    expect(pictureOf("desktop-settings")).toBeNull();
    expect(pictureOf("settings")).toBe("/setup-api/apps/icon/settings");
  });
});

describe("a change made on another device", () => {
  it("is not undone by an older list that lands later", async () => {
    icons = { settings: 7 };
    render(<ChromeDesktop />);
    await waitFor(() => expect(pictureOf("desktop-settings")).toBe(customUrl("settings")));
    heldReads = [];
    fireEvent(document, new Event("visibilitychange"));
    icons = {};
    fireEvent(document, new Event("visibilitychange"));
    await waitFor(() => expect(heldReads).toHaveLength(2));
    const [older, newer] = heldReads;
    await act(async () => newer());
    expect(pictureOf("desktop-settings")).toBeNull();
    await act(async () => older());
    expect(pictureOf("desktop-settings")).toBeNull();
  });
});

describe("a picture that does not load", () => {
  it("leaves the original on the desktop, and Restore in the menu", async () => {
    icons = { settings: 7 };
    render(<ChromeDesktop />);
    await waitFor(() => expect(pictureOf("desktop-settings")).toBe(customUrl("settings")));
    fireEvent.error(tile("desktop-settings")!.querySelector("img")!);
    await waitFor(() => expect(pictureOf("desktop-settings")).toBeNull());
    await openMenu("desktop-settings");
    expect(await screen.findByTestId("ctx-restore-icon")).toBeInTheDocument();
  });
});

describe("the app's own page", () => {
  it("shows the chosen picture in its title bar", async () => {
    icons = { terminal: 5 };
    render(<StandaloneAppPage />);
    await waitFor(() => expect(screen.getByTestId("standalone-title-bar").querySelector("img")?.getAttribute("src")).toBe(customUrl("terminal")));
    fireEvent.error(screen.getByTestId("standalone-title-bar").querySelector("img")!);
    await waitFor(() => expect(screen.getByTestId("standalone-title-bar").querySelector("img")?.getAttribute("src")).toContain("clawbox-logo"));
  });
});
