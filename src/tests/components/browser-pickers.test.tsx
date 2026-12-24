import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import BrowserPickers, { type BrowserChoicesView } from "@/components/BrowserPickers";

/**
 * Settings → Browser's pickers. What is pinned: the list is what the device
 * listed (in use checked, the snap not pickable), a pick posts exactly the key
 * it shows, a key the environment sets is shown locked, and after a pick the
 * owner is told it applies at the next start — with a restart offered only for
 * a browser ClawBox started.
 */

vi.mock("@/lib/i18n", () => ({
  useT: () => ({ t: (key: string, params?: Record<string, string>) => (params?.key ? `${key}:${params.key}` : key) }),
  I18nProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body });

const CHOICES: BrowserChoicesView = {
  browsers: [
    { path: null, label: null, binary: "/pw/chrome", version: "Google Chrome for Testing 153", usable: true, branded: false, inUse: true },
    { path: "/opt/google/chrome/chrome", label: "Google Chrome", binary: "/opt/google/chrome/chrome", version: "Google Chrome 158", usable: true, branded: true, inUse: false },
    { path: "/snap/bin/chromium", label: "Chromium", binary: "/snap/bin/chromium", version: null, usable: false, reason: "snap", branded: false, inUse: false },
  ],
  sessions: [
    { path: null, dir: "/h/.config/clawbox-browser", name: "clawbox-browser", kind: "default", usable: true, open: true, debugPort: 18800, inUse: true },
    { path: "/h/.config/google-chrome", dir: "/h/.config/google-chrome", name: "google-chrome", kind: "found", usable: true, open: true, debugPort: 9222, inUse: false },
    { path: "/h/.config/chromium", dir: "/h/.config/chromium", name: "chromium", kind: "found", usable: true, open: true, debugPort: null, inUse: false },
  ],
  cdpPort: 18800,
  locked: { executable: false, profileDir: false, cdpPort: false },
  startedByClawbox: true,
};

function stub(choices: BrowserChoicesView, postAnswer: Record<string, unknown> = { restartOffered: true }) {
  const fetchMock = vi.fn(async (input?: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/setup-api/browser/setup") && (init?.method ?? "GET") === "GET") return json(choices);
    if (url.includes("/setup-api/browser/setup")) return json({ ok: true, appliesOnNextStart: true, ...postAnswer });
    return json({ ok: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
const posts = (fetchMock: ReturnType<typeof stub>, route: string) =>
  fetchMock.mock.calls
    .filter(([url, init]) => String(url).includes(route) && (init as RequestInit | undefined)?.method === "POST")
    .map(([, init]) => JSON.parse(String((init as RequestInit).body)));

/** The profiles are folded under one line, which names the one in use. */
const openProfiles = async () => { fireEvent.click(await screen.findByTestId("browser-session-fold")); };

describe("BrowserPickers", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists the device's browsers with the one in use checked and the snap not pickable", async () => {
    stub(CHOICES);
    render(<BrowserPickers onChanged={() => {}} />);
    const own = await screen.findByTestId("browser-choice-default");
    expect(own.querySelector("input")).toBeChecked();
    expect(own).toHaveTextContent("browser.picker.clawboxChromium");
    expect(own).toHaveTextContent("browser.picker.default");
    expect(screen.getByTestId("browser-choice-/opt/google/chrome/chrome")).toHaveTextContent("Google Chrome 158");
    const snap = screen.getByTestId("browser-choice-/snap/bin/chromium");
    expect(snap.querySelector("input")).toBeDisabled();
    expect(snap).toHaveTextContent("browser.picker.snapUnusable");
  });

  it("posts the pick, says it applies at the next start, and offers a restart for ClawBox's own browser", async () => {
    const fetchMock = stub(CHOICES);
    const onChanged = vi.fn();
    render(<BrowserPickers onChanged={onChanged} />);
    fireEvent.click((await screen.findByTestId("browser-choice-/opt/google/chrome/chrome")).querySelector("input")!);
    await screen.findByTestId("browser-picker-saved");
    expect(posts(fetchMock, "/setup-api/browser/setup")).toEqual([{ executable: "/opt/google/chrome/chrome" }]);
    expect(screen.getByTestId("browser-picker-saved")).toHaveTextContent("browser.picker.appliesNextStart");
    expect(onChanged).toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("browser-picker-restart"));
    await waitFor(() => expect(posts(fetchMock, "/setup-api/browser/manage")).toEqual([{ action: "restart-browser" }]));
  });

  it("lists the browsers again when told to, and keeps the pick's restart offer", async () => {
    const fetchMock = stub(CHOICES);
    const gets = () => fetchMock.mock.calls.filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === "GET").length;
    const { rerender } = render(<BrowserPickers onChanged={() => {}} reloadKey="true|/pw/chrome" />);
    fireEvent.click((await screen.findByTestId("browser-choice-/opt/google/chrome/chrome")).querySelector("input")!);
    await screen.findByTestId("browser-picker-restart");
    const before = gets();
    // The status the pick triggers names the picked browser now.
    rerender(<BrowserPickers onChanged={() => {}} reloadKey="true|/opt/google/chrome/chrome" />);
    await waitFor(() => expect(gets()).toBe(before + 1));
    expect(screen.getByTestId("browser-picker-restart")).toBeInTheDocument();
  });

  it("never lets an older list answering late replace a newer one", async () => {
    let answerFirst = () => {};
    const first = new Promise<void>((resolve) => { answerFirst = resolve; });
    const newer = { ...CHOICES, browsers: CHOICES.browsers.map((b) => ({ ...b, inUse: b.path === "/opt/google/chrome/chrome" })) };
    let gets = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      gets += 1;
      if (gets === 1) {
        await first;
        return json(CHOICES);
      }
      return json(newer);
    }));
    const { rerender } = render(<BrowserPickers onChanged={() => {}} reloadKey="a" />);
    rerender(<BrowserPickers onChanged={() => {}} reloadKey="b" />);
    const chrome = await screen.findByTestId("browser-choice-/opt/google/chrome/chrome");
    expect(chrome.querySelector("input")).toBeChecked();
    answerFirst();
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByTestId("browser-choice-/opt/google/chrome/chrome").querySelector("input")).toBeChecked();
  });

  it("offers no restart for a browser ClawBox did not start", async () => {
    stub(CHOICES, { restartOffered: false });
    render(<BrowserPickers onChanged={() => {}} />);
    fireEvent.click((await screen.findByTestId("browser-choice-/opt/google/chrome/chrome")).querySelector("input")!);
    await screen.findByTestId("browser-picker-saved");
    expect(screen.queryByTestId("browser-picker-restart")).toBeNull();
  });

  it("shows a key the environment sets as locked, with nothing to pick", async () => {
    stub({ ...CHOICES, locked: { executable: true, profileDir: false, cdpPort: false } });
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-picker-locked")).toHaveTextContent("browser.picker.locked:CLAWBOX_BROWSER_EXECUTABLE");
    expect(screen.getByTestId("browser-choice-/opt/google/chrome/chrome").querySelector("input")).toBeDisabled();
  });

  it("lists the sessions with what is open now and on which port, and posts the one picked", async () => {
    const fetchMock = stub(CHOICES, { restartOffered: false, portTaken: 9222 });
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    const chrome = await screen.findByTestId("browser-session-google-chrome");
    expect(chrome).toHaveTextContent("browser.picker.sessionOpenDebug");
    expect(screen.getByTestId("browser-session-chromium")).toHaveTextContent("browser.picker.sessionOpen");
    expect(screen.getByTestId("browser-session-default").querySelector("input")).toBeChecked();
    fireEvent.click(chrome.querySelector("input")!);
    await screen.findByTestId("browser-picker-saved");
    expect(posts(fetchMock, "/setup-api/browser/setup")).toEqual([{ profileDir: "/h/.config/google-chrome" }]);
    // It brought its port along: said, so the owner knows Open will find it.
    expect(screen.getByTestId("browser-picker-saved")).toHaveTextContent("browser.picker.sessionPortTaken");
  });

  it("names the profile in use on the fold, and keeps the list and its answers out of the way until it is opened", async () => {
    stub(CHOICES);
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-session-fold")).toHaveTextContent("browser.picker.sessionOwn");
    expect(screen.queryByTestId("browser-session-default")).toBeNull();
  });

  it("can ask again when the browsers could not be read", async () => {
    const fetchMock = stub(CHOICES);
    fetchMock.mockImplementationOnce(async () => json({ error: "no", code: "read_failed" }, 500) as never);
    render(<BrowserPickers onChanged={() => {}} />);
    fireEvent.click(await screen.findByTestId("browser-pickers-retry"));
    expect(await screen.findByTestId("browser-picker")).toBeInTheDocument();
  });

  it("takes a folder of the owner's only when they save it", async () => {
    const fetchMock = stub(CHOICES);
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    const field = await screen.findByTestId("browser-session-custom-path");
    fireEvent.change(field, { target: { value: "~/.config/my-profile" } });
    expect(posts(fetchMock, "/setup-api/browser/setup")).toEqual([]);
    fireEvent.click(screen.getByTestId("browser-session-custom-save"));
    await waitFor(() => expect(posts(fetchMock, "/setup-api/browser/setup")).toEqual([{ profileDir: "~/.config/my-profile" }]));
  });

  it("holds the folder field still while it saves: no second save from Enter, no edit for the save to drop", async () => {
    let answer = () => {};
    const answered = new Promise<void>((resolve) => { answer = resolve; });
    const fetchMock = vi.fn(async (_input?: RequestInfo | URL, init?: RequestInit) => {
      if ((init?.method ?? "GET") === "GET") return json(CHOICES);
      await answered;
      return json({ ok: true, appliesOnNextStart: true, restartOffered: false });
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    const field = await screen.findByTestId("browser-session-custom-path");
    fireEvent.change(field, { target: { value: "~/.config/my-profile" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByText("browser.settings.saving");
    expect(field).toBeDisabled();
    fireEvent.keyDown(field, { key: "Enter" });
    answer();
    await screen.findByTestId("browser-picker-saved");
    expect(posts(fetchMock, "/setup-api/browser/setup")).toEqual([{ profileDir: "~/.config/my-profile" }]);
    expect(field).toBeEnabled();
  });

  it("says why Open cannot use a profile that is open without remote debugging", async () => {
    stub({
      ...CHOICES,
      sessions: CHOICES.sessions!.map((x) => ({ ...x, inUse: x.name === "chromium" })),
    });
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-session-open-hint")).toHaveTextContent("browser.picker.sessionOpenHint");
  });

  it("shows Google Chrome's default folder disabled with the reason, and says it when a typed one is refused", async () => {
    const chromeDefault = { path: "/h/.config/google-chrome", dir: "/h/.config/google-chrome", name: "google-chrome", kind: "found" as const, usable: false, reason: "chrome_default_profile" as const, open: false, debugPort: null, inUse: false };
    const fetchMock = vi.fn(async (_input?: RequestInfo | URL, init?: RequestInit) =>
      (init?.method ?? "GET") === "GET"
        ? json({ ...CHOICES, sessions: [CHOICES.sessions![0], chromeDefault] })
        : json({ error: "Google Chrome does not let the assistant control its default profile.", code: "chrome_default_profile" }, 400));
    vi.stubGlobal("fetch", fetchMock);
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    const row = await screen.findByTestId("browser-session-google-chrome");
    expect(row.querySelector("input")).toBeDisabled();
    expect(screen.getByTestId("browser-session-reason-chrome_default_profile")).toHaveTextContent("browser.picker.chromeDefaultProfile");
    expect(row).not.toHaveTextContent("browser.picker.sessionUnusable");
    fireEvent.change(screen.getByTestId("browser-session-custom-path"), { target: { value: "~/.config/google-chrome" } });
    fireEvent.click(screen.getByTestId("browser-session-custom-save"));
    // The row's reason, and now the refusal in the owner's language too.
    await waitFor(() => expect(screen.getAllByText("browser.picker.chromeDefaultProfile")).toHaveLength(2));
    expect(screen.queryByTestId("browser-picker-saved")).toBeNull();
  });

  it("says why a saved folder of the owner's that is Chrome's default cannot work", async () => {
    const saved = { path: "/h/chrome-link", dir: "/h/chrome-link", name: "/h/chrome-link", kind: "custom" as const, usable: false, reason: "chrome_default_profile" as const, open: false, debugPort: null, inUse: true };
    stub({ ...CHOICES, sessions: [{ ...CHOICES.sessions![0], inUse: false }, saved] });
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    const row = await screen.findByTestId("browser-session-custom");
    expect(row).toHaveTextContent("browser.picker.chromeDefaultProfile");
    expect(screen.getByTestId("browser-session-custom-path")).toHaveValue("/h/chrome-link");
  });

  it("shows the session locked when the environment sets the profile", async () => {
    stub({ ...CHOICES, locked: { executable: false, profileDir: true, cdpPort: false } });
    render(<BrowserPickers onChanged={() => {}} />);
    await openProfiles();
    expect(await screen.findByTestId("browser-session-locked")).toHaveTextContent("CLAWBOX_BROWSER_PROFILE_DIR");
    expect(screen.getByTestId("browser-session-google-chrome").querySelector("input")).toBeDisabled();
    expect(screen.getByTestId("browser-session-custom-path")).toBeDisabled();
  });

  it("offers to install Google Chrome where Google builds it, and says so where it does not", async () => {
    const fetchMock = stub({ ...CHOICES, chrome: { installed: false, archSupported: true, arch: "arm64" } });
    const { unmount } = render(<BrowserPickers onChanged={() => {}} />);
    fireEvent.click(await screen.findByTestId("browser-picker-install-chrome"));
    await waitFor(() => expect(posts(fetchMock, "/setup-api/browser/manage")).toEqual([{ action: "install-chrome" }]));
    unmount();

    stub({ ...CHOICES, chrome: { installed: false, archSupported: false, arch: "riscv64" } });
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-picker-chrome")).toHaveTextContent("browser.picker.chromeNoBuildArch");
    expect(screen.queryByTestId("browser-picker-install-chrome")).toBeNull();
  });

  it("offers no button on a PC whose install has no Chrome step, and says so", async () => {
    stub({ ...CHOICES, chrome: { installed: false, archSupported: true, arch: "x64", stepAvailable: false } });
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-picker-chrome")).toHaveTextContent("browser.picker.chromeStepMissing");
    expect(screen.queryByTestId("browser-picker-install-chrome")).toBeNull();
  });

  it("offers nothing to install when Chrome is there", async () => {
    stub({ ...CHOICES, chrome: { installed: true, archSupported: true, arch: "x64" } });
    render(<BrowserPickers onChanged={() => {}} />);
    await screen.findByTestId("browser-picker");
    expect(screen.queryByTestId("browser-picker-chrome")).toBeNull();
  });

  it("says a new box's own Chrome install is running, with no second install offered (TASK-3481)", async () => {
    stub({ ...CHOICES, chrome: { installed: false, archSupported: true, arch: "arm64", defaultInstall: { outcome: "installing", reason: null } } });
    render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-picker-chrome")).toHaveTextContent("browser.picker.chromeAutoInstalling");
    expect(screen.queryByTestId("browser-picker-install-chrome")).toBeNull();
    expect(screen.queryByTestId("browser-picker-chrome-default-failed")).toBeNull();
  });

  it("reads the list again while a new box's own Chrome install runs, until it ends or the panel closes (TASK-3481)", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      const chrome = { installed: false, archSupported: true, arch: "arm64" };
      const running = { ...CHOICES, chrome: { ...chrome, defaultInstall: { outcome: "installing" as const, reason: null } } };
      stub(running);
      const first = render(<BrowserPickers onChanged={() => {}} />);
      expect(await screen.findByTestId("browser-picker-chrome")).toHaveTextContent("browser.picker.chromeAutoInstalling");

      // Chrome landed but is not selected yet: still reading.
      stub({ ...CHOICES, chrome: { ...chrome, installed: true, defaultInstall: { outcome: "installing" as const, reason: null } } });
      await act(async () => { vi.advanceTimersByTime(5000); });
      await waitFor(() => expect(screen.queryByTestId("browser-picker-chrome")).toBeNull());
      expect(vi.getTimerCount()).toBe(1);

      // The install fails while the panel stays open: the next read shows why, and the button.
      stub({ ...CHOICES, chrome: { ...chrome, defaultInstall: { outcome: "failed", reason: "apt-get update failed" } } });
      await act(async () => { vi.advanceTimersByTime(5000); });
      expect(await screen.findByTestId("browser-picker-chrome-default-failed")).toHaveTextContent("browser.picker.chromeAutoFailed");
      expect(screen.getByTestId("browser-picker-install-chrome")).toBeInTheDocument();
      // Ended: nothing reads again.
      expect(vi.getTimerCount()).toBe(0);
      first.unmount();

      // A panel closed while the install runs stops reading too.
      stub(running);
      const second = render(<BrowserPickers onChanged={() => {}} />);
      await screen.findByTestId("browser-picker-chrome");
      expect(vi.getTimerCount()).toBe(1);
      second.unmount();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("says why a new box stayed on ClawBox's Chromium, beside the install it still offers (TASK-3481)", async () => {
    const failed = { installed: false, archSupported: true, arch: "arm64", defaultInstall: { outcome: "failed" as const, reason: "apt-get install google-chrome-stable failed" } };
    stub({ ...CHOICES, chrome: failed });
    const { unmount } = render(<BrowserPickers onChanged={() => {}} />);
    expect(await screen.findByTestId("browser-picker-chrome-default-failed")).toHaveTextContent("browser.picker.chromeAutoFailed");
    expect(screen.getByTestId("browser-picker-install-chrome")).toBeInTheDocument();
    unmount();

    // Once the owner picked another browser the reason no longer describes the box.
    stub({ ...CHOICES, browsers: CHOICES.browsers.map((b) => ({ ...b, inUse: b.path === "/opt/google/chrome/chrome" })), chrome: { ...failed, installed: true } });
    render(<BrowserPickers onChanged={() => {}} />);
    await screen.findByTestId("browser-picker");
    expect(screen.queryByTestId("browser-picker-chrome-default-failed")).toBeNull();
  });

  it("tells how to load the vault's extension by hand into branded Chrome, until the profile has it", async () => {
    const chromeInUse = {
      ...CHOICES,
      browsers: CHOICES.browsers.map((b) => ({ ...b, inUse: b.path === "/opt/google/chrome/chrome" })),
      vault: { extensionDir: "/srv/vault/extension", extensionId: "jocjbochakfephdondgfaiekhffhailb", inProfile: false },
    };
    stub(chromeInUse);
    const { unmount } = render(<BrowserPickers onChanged={() => {}} />);
    const steps = await screen.findByTestId("browser-picker-vault-by-hand");
    expect(steps).toHaveTextContent("browser.picker.vaultStep3");
    expect(steps).toHaveTextContent("/srv/vault/extension");
    unmount();

    stub({ ...chromeInUse, vault: { ...chromeInUse.vault, inProfile: true } });
    const second = render(<BrowserPickers onChanged={() => {}} />);
    await screen.findByTestId("browser-picker-vault-loaded");
    expect(screen.queryByTestId("browser-picker-vault-by-hand")).toBeNull();
    second.unmount();

    // Chromium loads it with --load-extension by itself: nothing to say.
    stub({ ...CHOICES, vault: chromeInUse.vault });
    render(<BrowserPickers onChanged={() => {}} />);
    await screen.findByTestId("browser-picker");
    expect(screen.queryByTestId("browser-picker-vault-by-hand")).toBeNull();
  });
});

