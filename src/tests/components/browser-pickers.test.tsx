import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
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
});
