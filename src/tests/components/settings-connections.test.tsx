/**
 * Settings → Connections (TASK-3709): the owner's accounts elsewhere, each with
 * its state in plain words, on the page the Google card's old links land on.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import SettingsApp, { type UISettings } from "@/components/SettingsApp";
import { microsoftConnectOAuth, slackConnectOAuth } from "@/lib/oauth-config";
import { googleConnectOffered } from "@/lib/google-connect-switch";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";
import { translations } from "@/lib/translations";
import { _resetSessionUserForTest } from "@/lib/use-session-user";

vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

vi.mock("@/lib/i18n", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/i18n")>()),
  useT: () => ({
    locale: "en",
    localeResolved: true,
    setLocale: () => {},
    t: (key: string, params?: Record<string, string | number>) =>
      Object.entries(params ?? {}).reduce((text, [name, value]) => text.replaceAll(`{${name}}`, String(value)), translations.en[key] ?? key),
  }),
}));
vi.mock("next/image", () => ({ default: () => null }));
vi.mock("@/components/TelegramConfiguringOverlay", () => ({ default: () => null }));

const ui: UISettings = {
  wallpaperId: "default", wpFit: "fill", wpBgColor: "#000000", wpOpacity: 100, mascotHidden: false,
  wallpapers: [{ id: "default", name: "Default" }], customWallpapers: [],
  onWallpaperChange: vi.fn(), onWpFitChange: vi.fn(), onWpBgColorChange: vi.fn(), onWpOpacityChange: vi.fn(),
  onMascotToggle: vi.fn(), onWallpaperUpload: vi.fn(), onCustomWallpaperDelete: vi.fn(),
};
const NOTHING = { configured: true, state: "none", account: null };
const CODE = { userCode: "ABCD-EFGH", url: "https://microsoft.com/devicelogin", expiresAt: Date.now() + 900_000, everyMs: 20 };
const GOOGLE_OFF = { configured: false, connected: false, email: null, scopes: [], pending: false, ownClient: false, shown: true };

type PendingWindow = Window & { __clawboxPendingSettingsSection?: unknown; __clawboxPendingSettingsFocus?: unknown };
let answers: Record<string, unknown>;

beforeEach(() => {
  _resetSessionUserForTest();
  answers = {
    "/setup-api/users/me": { username: "clawbox", isOwner: true, multiUser: false, openclawShared: false, orgMode: false },
    "/setup-api/google/connect": GOOGLE_OFF,
    "/setup-api/microsoft/connect": NOTHING,
    "/setup-api/slack/connect": NOTHING,
  };
  vi.stubGlobal("fetch", vi.fn((input: string | URL | undefined) => {
    const body = answers[String(input ?? "")] ?? {};
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body) });
  }));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  delete (window as PendingWindow).__clawboxPendingSettingsSection;
  delete (window as PendingWindow).__clawboxPendingSettingsFocus;
});

/** Settings, opened from the desktop on Connections. */
async function openPage() {
  (window as PendingWindow).__clawboxPendingSettingsSection = "connections";
  render(<SettingsApp ui={ui} />);
  expect(await screen.findByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
}

const card = (service: string) => within(screen.getByTestId(`${service}-connect-panel`));
const says = (service: string, text: string) => waitFor(() => expect(card(service).getByTestId(`${service}-connect-state`)).toHaveTextContent(text));
/** The box has said whether it shows the Google card, and it is not there. */
async function noGoogle() {
  await waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toContain("/setup-api/google/connect"));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(screen.queryByTestId("google-connect-panel")).toBeNull();
}
const buttons = (service: string) => card(service).queryAllByRole("button").map((one) => one.textContent);

describe("Settings → Connections", () => {
  it.each([["set up, not connected", true, "Not connected"], ["without its client id", false, "Not available on this ClawBox yet"]])(
    "shows Google %s", async (_what, configured, says) => {
      answers["/setup-api/google/connect"] = { ...GOOGLE_OFF, configured };
      await openPage();
      const card = screen.getByTestId("google-connect-panel");
      await waitFor(() => expect(within(card).getByTestId("google-connect-state")).toHaveTextContent(says));
      expect(within(card).queryAllByRole("button")).toHaveLength(configured ? 1 : 0);
    });

  it("offers Connect for Microsoft and Slack, and has no Google card, on a box that sets nothing", async () => {
    answers["/setup-api/google/connect"] = { ...GOOGLE_OFF, shown: googleConnectOffered({}) };
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, configured: microsoftConnectOAuth({}) !== null };
    answers["/setup-api/slack/connect"] = { ...NOTHING, configured: slackConnectOAuth({}) !== null };
    await openPage();
    for (const service of ["microsoft", "slack"]) {
      await says(service, "Not connected");
      expect(buttons(service)).toEqual(["Connect"]);
    }
    await noGoogle();
    expect(screen.queryByText("Not available on this ClawBox yet")).toBeNull();
  });

  it("has no Google in the search with the flag off, and an old link to the card opens the page without it", async () => {
    answers["/setup-api/google/connect"] = { ...GOOGLE_OFF, shown: false };
    dispatchOpenSettingsSection("channels", "set-google");
    render(<SettingsApp ui={ui} />);
    await says("slack", "Not connected");
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "calendar" } });
    // Microsoft's calendar is found, so the search has answered.
    expect(await screen.findByTestId("settings-found-microsoft")).toBeInTheDocument();
    await noGoogle();
    expect(screen.queryByTestId("settings-found-google")).toBeNull();
  });

  it("keeps an account connected with the flag off, found and with Disconnect, until it is disconnected", async () => {
    const connected = { ...GOOGLE_OFF, connected: true, email: "owner@example.com" };
    answers["/setup-api/google/connect"] = connected;
    render(<SettingsApp ui={ui} />);
    fireEvent.change(await screen.findByTestId("settings-search"), { target: { value: "google calendar" } });
    fireEvent.click(await screen.findByTestId("settings-found-google"));
    await says("google", "Connected as owner@example.com");
    expect(buttons("google")).toEqual(["Disconnect"]);

    answers["/setup-api/google/connect"] = answers["/setup-api/google/connect/disconnect"] = { ...GOOGLE_OFF, shown: false };
    fireEvent.click(screen.getByTestId("google-connect-disconnect"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }));
    await waitFor(() => expect(screen.queryByTestId("google-connect-panel")).toBeNull());

    // A new search does not go by the answer of the last one, not even until the box has answered.
    fireEvent.change(screen.getByTestId("settings-search"), { target: { value: "calendar" } });
    expect(screen.getByTestId("settings-found-microsoft")).toBeInTheDocument();
    expect(screen.queryByTestId("settings-found-google")).toBeNull();
  });

  it("asks again when the box gives no answer, so an account connected keeps Disconnect", async () => {
    answers["/setup-api/google/connect"] = { error: "The box is starting." };
    await openPage();
    await noGoogle();
    answers["/setup-api/google/connect"] = { ...GOOGLE_OFF, connected: true, email: "owner@example.com" };
    await screen.findByTestId("google-connect-panel", undefined, { timeout: 5000 });
    await says("google", "Connected as owner@example.com");
    expect(buttons("google")).toEqual(["Disconnect"]);
  });

  it("is where the old link to the Google card lands, from a closed Settings and from an open one", async () => {
    dispatchOpenSettingsSection("channels", "set-google");
    const cold = render(<SettingsApp ui={ui} />);
    expect(await screen.findByTestId("google-connect-panel")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
    cold.unmount();

    render(<SettingsApp ui={ui} />);
    act(() => dispatchOpenSettingsSection("channels"));
    expect(await screen.findByTestId("settings-channels-list")).toBeInTheDocument();
    expect(screen.queryByTestId("google-connect-panel")).toBeNull();
    act(() => dispatchOpenSettingsSection("channels", "set-google"));
    expect(await screen.findByTestId("google-connect-panel")).toBeInTheDocument();
  });

  it("is where a search for the Google card goes", async () => {
    render(<SettingsApp ui={ui} />);
    fireEvent.change(await screen.findByTestId("settings-search"), { target: { value: "google calendar" } });
    fireEvent.click(await screen.findByTestId("settings-found-google"));
    expect(await screen.findByRole("heading", { level: 2, name: "Connections" })).toBeInTheDocument();
    expect(document.getElementById("set-google")).toContainElement(screen.getByTestId("google-connect-panel"));
  });

  describe.each(["microsoft", "slack"])("the card of %s", (service) => {
    it.each([
      ["not connected", NOTHING, "Not connected", ["Connect"]],
      ["switched off on this box", { ...NOTHING, configured: false }, "Not available on this ClawBox yet", []],
      ["connected", { ...NOTHING, state: "connected", account: "owner@example.com" }, "Connected as owner@example.com", ["Disconnect"]],
      ["with a sign-in the service ended", { ...NOTHING, state: "expired", account: "owner@example.com" }, "Needs a new sign-in", ["Connect", "Disconnect"]],
      ["connected, switched off since", { configured: false, state: "connected", account: "owner@example.com" }, "Connected as owner@example.com", ["Disconnect"]],
    ])("shows it %s", async (_what, status, text, offers) => {
      answers[`/setup-api/${service}/connect`] = status;
      await openPage();
      await says(service, text);
      expect(buttons(service)).toEqual(offers);
    });
  });

  it("opens Microsoft's page in a tab from the click, and is connected once that came back", async () => {
    const url = "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?state=v1";
    const tab = { location: { href: "" }, opener: window, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    answers["/setup-api/microsoft/connect/start"] = { ...NOTHING, state: "waiting", url };
    await openPage();
    fireEvent.click(await screen.findByTestId("microsoft-connect-connect"));
    await says("microsoft", "Waiting for your sign-in");
    await waitFor(() => expect(tab.location.href).toBe(url));
    expect(tab.opener).toBeNull();
    expect(tab.close).not.toHaveBeenCalled();
    expect(card("microsoft").getByText(/Finish the sign-in in the Microsoft tab/)).toBeInTheDocument();
    expect(card("microsoft").queryByRole("link")).toBeNull();
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, state: "connected", account: "owner@example.com" };
    await waitFor(() => expect(card("microsoft").getByTestId("microsoft-connect-state")).toHaveTextContent("Connected as owner@example.com"), { timeout: 6_000 });
  });

  it("gives a link when the browser does not let it open Microsoft's page", async () => {
    vi.spyOn(window, "open").mockReturnValue(null);
    answers["/setup-api/microsoft/connect/start"] = { ...NOTHING, state: "waiting", url: "https://login.microsoftonline.com/x" };
    await openPage();
    fireEvent.click(await screen.findByTestId("microsoft-connect-connect"));
    const link = await screen.findByTestId("microsoft-connect-open");
    expect(link).toHaveAttribute("href", "https://login.microsoftonline.com/x");
    expect(link).toHaveTextContent("Open Microsoft's page");
  });

  it("signs in to Microsoft with a code: shown to copy, Microsoft's page beside it, and connected without a reload", async () => {
    const tab = { location: { href: "" }, opener: window, close: vi.fn() };
    vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    answers["/setup-api/microsoft/connect/start"] = answers["/setup-api/microsoft/connect/poll"] = { ...NOTHING, state: "waiting", code: CODE };
    await openPage();
    fireEvent.click(await screen.findByTestId("microsoft-connect-connect"));
    await says("microsoft", "Waiting for your sign-in");
    expect(tab.close).toHaveBeenCalled();
    expect(card("microsoft").getByText("ABCD-EFGH")).toBeInTheDocument();
    expect(card("microsoft").getByRole("button", { name: /Copy$/ })).toBeInTheDocument();
    expect(card("microsoft").getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    const page = card("microsoft").getByRole("link", { name: /Open Microsoft's page/ });
    expect(page).toHaveAttribute("href", CODE.url);
    expect(page).toHaveAttribute("target", "_blank");

    answers["/setup-api/microsoft/connect/poll"] = { ...NOTHING, state: "connected", account: "owner@example.com" };
    await says("microsoft", "Connected as owner@example.com");
    expect(card("microsoft").queryByText("ABCD-EFGH")).toBeNull();
  });

  it("looks again only once the last look was answered, for the box counts from there", async () => {
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, state: "waiting", code: CODE };
    const usual = vi.mocked(fetch).getMockImplementation()!;
    const looks: (() => void)[] = [];
    vi.mocked(fetch).mockImplementation((input, init) => (String(input) === "/setup-api/microsoft/connect/poll"
      ? new Promise((resolve) => { looks.push(() => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...NOTHING, state: "waiting", code: CODE }) } as Response)); })
      : usual(input, init)));
    await openPage();
    await waitFor(() => expect(looks).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 150)));
    expect(looks).toHaveLength(1);
    looks[0]();
    await waitFor(() => expect(looks).toHaveLength(2));
  });

  it("says it plainly when the organisation wants an administrator first", async () => {
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, state: "waiting", code: CODE };
    answers["/setup-api/microsoft/connect/poll"] = { ...NOTHING, problem: "admin_needed" };
    await openPage();
    expect(await screen.findByTestId("microsoft-connect-problem")).toHaveTextContent("Your organisation wants an administrator to approve ClawBox first.");
    await says("microsoft", "Not connected");
  });

  it("disconnects Microsoft only after saying where the owner removes ClawBox at Microsoft", async () => {
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, state: "connected", account: "owner@example.com" };
    answers["/setup-api/microsoft/connect/disconnect"] = NOTHING;
    await openPage();
    fireEvent.click(await screen.findByTestId("microsoft-connect-disconnect"));
    const dialog = within(await screen.findByRole("dialog"));
    expect(dialog.getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual(["https://myapplications.microsoft.com", "https://account.microsoft.com"]);
    expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).not.toContain("/setup-api/microsoft/connect/disconnect");
    fireEvent.click(dialog.getByRole("button", { name: "Disconnect" }));
    await says("microsoft", "Not connected");
    const sent = vi.mocked(fetch).mock.calls.find(([url]) => url === "/setup-api/microsoft/connect/disconnect")?.[1];
    expect(sent?.body).toBe(JSON.stringify({ account: "owner@example.com" }));
  });

  it("does not draw what it saw before Cancel once Cancel is done", async () => {
    answers["/setup-api/microsoft/connect"] = { ...NOTHING, state: "waiting", code: CODE };
    answers["/setup-api/microsoft/connect/disconnect"] = NOTHING;
    const usual = vi.mocked(fetch).getMockImplementation()!;
    const looks: (() => void)[] = [];
    vi.mocked(fetch).mockImplementation((input, init) => (String(input) === "/setup-api/microsoft/connect/poll"
      ? new Promise((resolve) => { looks.push(() => resolve({ ok: true, status: 200, json: () => Promise.resolve({ ...NOTHING, state: "connected", account: "owner@example.com" }) } as Response)); })
      : usual(input, init)));
    await openPage();
    await waitFor(() => expect(looks).toHaveLength(1));
    fireEvent.click(screen.getByTestId("microsoft-connect-cancel"));
    await says("microsoft", "Not connected");
    looks[0]();
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    await says("microsoft", "Not connected");
  });

  it("opens Slack's page in a tab from the click, and is connected once that came back", async () => {
    const url = "https://slack.com/oauth/v2/authorize?state=v1";
    const tab = { location: { href: "" }, opener: window, close: vi.fn() };
    const opened = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    answers["/setup-api/slack/connect/start"] = { ...NOTHING, state: "waiting", url };
    await openPage();
    fireEvent.click(await screen.findByTestId("slack-connect-connect"));
    expect(opened).toHaveBeenCalledTimes(1);
    await says("slack", "Waiting for your sign-in");
    await waitFor(() => expect(tab.location.href).toBe(url));
    expect(tab.opener).toBeNull();
    expect(card("slack").getByText(/Finish the sign-in in the Slack tab/)).toBeInTheDocument();
    expect(card("slack").queryByRole("link")).toBeNull();
    answers["/setup-api/slack/connect"] = { ...NOTHING, state: "connected", account: "owner (Acme)" };
    await waitFor(() => expect(card("slack").getByTestId("slack-connect-state")).toHaveTextContent("Connected as owner (Acme)"), { timeout: 6_000 });

    // A disconnect that Slack did not confirm says what is left to do there.
    answers["/setup-api/slack/connect/disconnect"] = { ...NOTHING, revoked: false };
    fireEvent.click(card("slack").getByTestId("slack-connect-disconnect"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Disconnect" }));
    expect(await screen.findByTestId("slack-connect-problem")).toHaveTextContent("Slack did not confirm");
    await says("slack", "Not connected");
  });

  it("gives a link when the browser does not let it open Slack's page, and closes the tab when there is none", async () => {
    const opened = vi.spyOn(window, "open").mockReturnValue(null);
    answers["/setup-api/slack/connect/start"] = { ...NOTHING, state: "waiting", url: "https://slack.com/oauth/v2/authorize" };
    await openPage();
    fireEvent.click(await screen.findByTestId("slack-connect-connect"));
    expect(await screen.findByTestId("slack-connect-open")).toHaveAttribute("href", "https://slack.com/oauth/v2/authorize");
    answers["/setup-api/slack/connect/disconnect"] = NOTHING;
    fireEvent.click(screen.getByTestId("slack-connect-cancel"));
    await says("slack", "Not connected");

    const tab = { location: { href: "" }, opener: null, close: vi.fn() };
    opened.mockReturnValue(tab as unknown as Window);
    answers["/setup-api/slack/connect/start"] = { ...NOTHING, problem: "unsupported_address" };
    fireEvent.click(screen.getByTestId("slack-connect-connect"));
    expect(await screen.findByTestId("slack-connect-problem")).toHaveTextContent("only be connected at the box's own address");
    expect(tab.close).toHaveBeenCalled();
  });
});
