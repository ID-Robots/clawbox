import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import GoogleConnectPanel from "@/components/GoogleConnectPanel";

// The key, and the values the card hands it, so a test can see both.
vi.mock("@/lib/i18n", () => ({
  useT: () => ({ t: (key: string, params?: Record<string, string>) => [key, ...Object.values(params ?? {})].join(" ") }),
}));

/**
 * "Connect Google" in Settings → Connections (TASK-1731, TASK-3709). Pinned: not
 * available, with no button, until the box has ClawBox's Google client; one click opens Google's consent in a tab
 * opened inside the click (or offers the link when the browser blocks it);
 * the card polls while the sign-in is out and then shows the account, its
 * scopes and Disconnect.
 */

const CAL_READ = "https://www.googleapis.com/auth/calendar.readonly";
const CAL_EVENTS = "https://www.googleapis.com/auth/calendar.events";
const DRIVE = "https://www.googleapis.com/auth/drive.file";
const DISCONNECTED = {
  configured: true, connected: false, email: null, scopes: [], pending: false,
  runtimes: { openclaw: true, hermes: false }, ownClient: false,
};
const PENDING = { ...DISCONNECTED, pending: true };
const CONNECTED = { ...DISCONNECTED, connected: true, email: "owner@example.com", scopes: [CAL_READ, CAL_EVENTS, DRIVE] };
const CONSENT_URL = "https://accounts.google.com/o/oauth2/v2/auth?client_id=test&state=s1";

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

async function settle() {
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

function stubRoutes(routes: Record<string, () => Response>) {
  const mock = vi.fn(async (input: string | URL) => {
    const route = routes[String(input)];
    return route ? route() : json({ error: "Not found." }, 404);
  });
  vi.stubGlobal("fetch", mock);
  return mock;
}

beforeEach(() => {
  stubRoutes({ "/setup-api/google/connect": () => json(DISCONNECTED) });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("GoogleConnectPanel", () => {
  it("says that it is not available, with no button, until the box has ClawBox's Google client", async () => {
    stubRoutes({ "/setup-api/google/connect": () => json({ ...DISCONNECTED, configured: false }) });
    render(<GoogleConnectPanel />);
    expect(screen.getByTestId("google-connect-state").textContent).toBe("set.home.checking");
    await settle();
    expect(screen.getByTestId("google-connect-state").textContent).toBe("set.connections.unavailable");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps an account connected here on screen, and its Disconnect, when the client is gone", async () => {
    stubRoutes({ "/setup-api/google/connect": () => json({ ...CONNECTED, configured: false }) });
    render(<GoogleConnectPanel />);
    expect(await screen.findByTestId("google-connect-disconnect")).toBeTruthy();
  });

  it("says that the box did not answer for a refusal or a body that is not the status", async () => {
    stubRoutes({});
    const first = render(<GoogleConnectPanel />);
    await settle();
    expect(screen.getByTestId("google-connect-state").textContent).toBe("set.noAnswer");
    expect(screen.queryByRole("button")).toBeNull();
    first.unmount();
    stubRoutes({ "/setup-api/google/connect": () => json({ connected: "yes" }) });
    render(<GoogleConnectPanel />);
    await settle();
    expect(screen.getByTestId("google-connect-state").textContent).toBe("set.noAnswer");
  });

  it("opens Google's consent in a tab opened inside the click", async () => {
    const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    let started = false;
    stubRoutes({
      "/setup-api/google/connect": () => json(started ? PENDING : DISCONNECTED),
      "/setup-api/google/connect/start": () => { started = true; return json({ url: CONSENT_URL }); },
    });
    render(<GoogleConnectPanel />);
    fireEvent.click(await screen.findByTestId("google-connect-connect"));
    expect(open).toHaveBeenCalledWith("", "_blank");
    await waitFor(() => expect(tab.location.href).toBe(CONSENT_URL));
    expect(tab.opener).toBeNull();
    expect(await screen.findByTestId("google-connect-waiting")).toBeTruthy();
    open.mockRestore();
  });

  it("offers the link when the browser blocked the tab, and closes nothing on a refusal", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    stubRoutes({
      "/setup-api/google/connect": () => json(DISCONNECTED),
      "/setup-api/google/connect/start": () => json({ url: CONSENT_URL }),
    });
    render(<GoogleConnectPanel />);
    fireEvent.click(await screen.findByTestId("google-connect-connect"));
    const link = await screen.findByTestId("google-connect-open");
    expect(link.getAttribute("href")).toBe(CONSENT_URL);
    expect(link.getAttribute("target")).toBe("_blank");
    open.mockRestore();
  });

  it("shows the route's own sentence when the start is refused, and closes the tab it opened", async () => {
    const tab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    stubRoutes({
      "/setup-api/google/connect": () => json(DISCONNECTED),
      "/setup-api/google/connect/start": () => json({ error: "Use the box's local address.", code: "unsupported_address" }, 400),
    });
    render(<GoogleConnectPanel />);
    fireEvent.click(await screen.findByTestId("google-connect-connect"));
    expect((await screen.findByTestId("google-connect-failed")).textContent).toContain("Use the box's local address.");
    expect(tab.close).toHaveBeenCalled();
    open.mockRestore();
  });

  it("polls while the sign-in is out, then shows the account, its scopes and Disconnect", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let calls = 0;
    stubRoutes({ "/setup-api/google/connect": () => json(++calls < 3 ? PENDING : CONNECTED) });
    render(<GoogleConnectPanel />);
    await screen.findByTestId("google-connect-waiting");
    await act(async () => { await vi.advanceTimersByTimeAsync(7000); });
    expect((await screen.findByTestId("google-connect-state")).textContent).toContain("owner@example.com");
    expect(screen.getByTestId("google-connect-scopes").textContent?.split(" · ")).toHaveLength(3);
    expect(screen.getByTestId("google-connect-disconnect")).toBeTruthy();
    expect(screen.queryByTestId("google-connect-connect")).toBeNull();
  });

  it("warns that Disconnect signs the account out of every ClawBox, then disconnects and draws the status", async () => {
    const fetchMock = stubRoutes({
      "/setup-api/google/connect": () => json(CONNECTED),
      "/setup-api/google/connect/disconnect": () => json({ ...DISCONNECTED, revoked: true }),
    });
    const posted = () => fetchMock.mock.calls.some(([input]) => String(input) === "/setup-api/google/connect/disconnect");
    render(<GoogleConnectPanel />);
    fireEvent.click(await screen.findByTestId("google-connect-disconnect"));
    expect(screen.getByTestId("google-connect-disconnect-warning").textContent).toBe("settings.googleConnect.disconnectWarning");
    // The warning is the dialog's accessible description, announced with the focused Disconnect.
    expect(screen.getByRole("dialog", { description: "settings.googleConnect.disconnectWarning" })).toBeTruthy();
    expect(posted()).toBe(false);
    fireEvent.click(within(screen.getByRole("dialog")).getByText("cancel"));
    expect(screen.queryByTestId("google-connect-disconnect-warning")).toBeNull();
    expect(posted()).toBe(false);
    fireEvent.click(screen.getByTestId("google-connect-disconnect"));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "settings.googleConnect.disconnect" }));
    expect(await screen.findByTestId("google-connect-connect")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledWith("/setup-api/google/connect/disconnect", expect.objectContaining({ method: "POST" }));
  });

  it("confirms Disconnect for the account it shows, and asks again when another one is connected by then", async () => {
    const fetchMock = stubRoutes({
      "/setup-api/google/connect": () => json(CONNECTED),
      "/setup-api/google/connect/disconnect": () => json(
        { ...CONNECTED, email: "second@example.com", code: "connection_changed", error: "A different Google account is connected now." },
        409,
      ),
    });
    render(<GoogleConnectPanel />);
    fireEvent.click(await screen.findByTestId("google-connect-disconnect"));
    expect(screen.getByTestId("google-connect-disconnect-account").textContent).toBe("settings.googleConnect.connectedAs owner@example.com");
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "settings.googleConnect.disconnect" }));
    await waitFor(() => expect(screen.getByTestId("google-connect-disconnect-account").textContent)
      .toBe("settings.googleConnect.connectedAs second@example.com"));
    const posted = fetchMock.mock.calls.filter(([input]) => String(input) === "/setup-api/google/connect/disconnect");
    expect(posted.map((call) => JSON.parse(String(((call as unknown[])[1] as RequestInit).body)))).toEqual([{ email: "owner@example.com" }]);
    expect(screen.getByTestId("google-connect-failed").textContent).toContain("A different Google account is connected now.");
  });

  it("says why Connect is off while Hermes holds the owner's own Google sign-in", async () => {
    stubRoutes({ "/setup-api/google/connect": () => json({ ...DISCONNECTED, ownClient: true }) });
    render(<GoogleConnectPanel />);
    expect(await screen.findByTestId("google-connect-own-client")).toBeTruthy();
    expect((screen.getByTestId("google-connect-connect") as HTMLButtonElement).disabled).toBe(true);
  });
});
