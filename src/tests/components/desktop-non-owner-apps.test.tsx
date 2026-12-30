import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@/tests/helpers/test-utils";
import ChromeDesktop from "@/app/page";
import { resetHarnessCache } from "@/lib/client-harness";
import { _resetSessionUserForTest } from "@/lib/use-session-user";
import { nonOwnerVerdict } from "@/lib/non-owner-scope";
import { readSequence, type IconLayout } from "@/lib/desktop-icon-layout";
import { UPDATE_LOCK_HEADER, UPDATING_PAGE } from "@/lib/update-constants";
import { SESSION_EXPIRED_EVENT, sessionExpiredHeaders } from "@/lib/session-expiry";

// Multi-user ClawBox OS. A second ClawBox user gets the owner's desktop: the
// store-installed apps — skills and web apps — in the icon grid, the launcher
// and the shelf, the assistant (their own chat), the mascot, the notices. And
// it still asks the server nothing the server would refuse them: every
// request is judged by the very table the middleware answers with.

// The widgets that fetch on mount are counted rather than rendered, so a case
// can tell "mounted and quiet" from "never mounted".
const mounted = vi.hoisted(() => ({ chat: 0, mascot: 0, timezone: 0 }));
vi.mock("@/components/Mascot", () => ({ default: () => { mounted.mascot++; return null; } }));
vi.mock("@/components/ChatPopup", () => ({
  default: () => { mounted.chat++; return null; },
  CHAT_PANEL_GAP: 12,
}));
vi.mock("@/components/TimezoneAdopter", () => ({ default: () => { mounted.timezone++; return null; } }));

// Mounts the whole desktop shell per case — see test-timeout-hygiene.test.ts.
vi.setConfig({ testTimeout: 20_000, hookTimeout: 20_000 });

const APP_NAME = "Weather Now";
const OLD_VAULT_NAME = "Old Vault";
const OWNER = { username: "clawbox", isOwner: true, multiUser: true };
const ALICE = { username: "alice", isOwner: false, multiUser: true };
let me: unknown = {};
/** The box's shared `icon_grid`; undefined is a box that never saved one. */
let iconGrid: Record<string, { row: number; col: number }> | undefined;
/** How long /users/me takes to answer. */
let meDelayMs = 0;
let updateLocked = false;
let signedOut = false;
let filesAnswer: "ok" | "session-gate" | "wrong-password" = "ok";
/** The session probe (/users/me) refused too: the session really is over. */
let probeRefused = false;

function answer(body: unknown, headers: Record<string, string> = {}) {
  return {
    ok: true,
    status: 200,
    headers: new Headers(headers),
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

function installFetch() {
  vi.stubGlobal("fetch", vi.fn(async (input: unknown) => {
    const url = String(input);
    // The middleware's answer to a session the box no longer accepts, on every
    // /setup-api request alike.
    if (signedOut && url.includes("/setup-api/")) {
      return { ok: false, status: 401, headers: new Headers(sessionExpiredHeaders()), json: async () => ({ error: "Authentication required" }), text: async () => "" };
    }
    // One app's own request, answered by the session gate or by the route's
    // own refusal of a wrong password — while the desktop's polls still pass.
    if (url.includes("/setup-api/files")) {
      if (filesAnswer === "session-gate") {
        return { ok: false, status: 401, headers: new Headers(sessionExpiredHeaders()), json: async () => ({ error: "Authentication required" }), text: async () => "" };
      }
      if (filesAnswer === "wrong-password") {
        return { ok: false, status: 401, headers: new Headers(), json: async () => ({ error: "Incorrect password" }), text: async () => "" };
      }
    }
    // The middleware stamps the update lock on every /setup-api answer alike.
    const lock: Record<string, string> = updateLocked && url.includes("/setup-api/") ? { [UPDATE_LOCK_HEADER]: "1" } : {};
    if (probeRefused && url.includes("/setup-api/users/me")) {
      return { ok: false, status: 401, headers: new Headers(sessionExpiredHeaders()), json: async () => ({ error: "Authentication required" }), text: async () => "" };
    }
    if (url.includes("/setup-api/users/me")) {
      if (meDelayMs) await wait(meDelayMs);
      return answer(me, lock);
    }
    if (url.includes("/setup-api/kv")) return answer({}, lock);
    if (url.includes("/setup-api/setup/status")) return answer({ setup_complete: true });
    if (url.includes("/setup-api/harness/active")) return answer({ active: "openclaw", edition: "openclaw", activeKnown: true });
    if (url.includes("/setup-api/preferences?all=1")) {
      return answer({
        ...(iconGrid ? { icon_grid: iconGrid } : {}),
        installed_apps: ["weather", "clawbox-vault"],
        installed_meta: {
          weather: { name: APP_NAME, color: "#0ea5e9", webappUrl: "/setup-api/webapps?app=weather" },
          "clawbox-vault": { name: OLD_VAULT_NAME, color: "#f97316", webappUrl: "/apps/clawbox-vault/" },
        },
      });
    }
    return answer({});
  }));
  fetchStub = vi.mocked(fetch);
}

// The desktop wraps `fetch` while it is mounted (src/lib/session-expiry.ts),
// so the stub is read through its own reference.
let fetchStub = vi.mocked(fetch);

/** Every request the desktop has made so far, as `METHOD path?query`. */
function requests(): { method: string; url: URL; label: string }[] {
  return fetchStub.mock.calls.map(([input, init]) => {
    const url = new URL(String(input), "http://clawbox.local");
    const method = (init?.method ?? "GET").toUpperCase();
    return { method, url, label: `${method} ${url.pathname}${url.search}` };
  });
}

function asked(fragment: string): boolean {
  return requests().some((r) => r.label.includes(fragment));
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * An owner's desktop leaves debounced writes behind — client-kv's 500 ms
 * flush (a MODULE-level timer, so it outlives the render) and the preference
 * writer's. Let them land in the case that caused them, or they fire into the
 * next case's fetch mock and read as that desktop's requests.
 */
const drainOwnerWrites = () => wait(650);

async function openLauncher() {
  fireEvent.click((await screen.findAllByTestId("shelf-launcher-button"))[0]);
}

/** What the launcher's search offers for `query`: every app it has, not only the page it opened on. */
async function searchLauncher(query: string): Promise<string> {
  await openLauncher();
  const launcher = await screen.findByTestId("app-launcher");
  fireEvent.change(launcher.querySelector("input")!, { target: { value: query } });
  await wait(50);
  return launcher.textContent ?? "";
}

beforeEach(() => {
  resetHarnessCache();
  _resetSessionUserForTest();
  mounted.chat = 0;
  mounted.mascot = 0;
  mounted.timezone = 0;
  iconGrid = undefined;
  meDelayMs = 0;
  updateLocked = false;
  signedOut = false;
  filesAnswer = "ok";
  probeRefused = false;
  installFetch();
  // The launcher asks matchMedia on its focus timer; the setup file's mock
  // loses its implementation to `mockReset` between cases.
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

describe("the desktop's installed apps — every signed-in person's", () => {
  it("offers the owner their installed app (so the case below means something)", async () => {
    me = OWNER;
    render(<ChromeDesktop />);
    expect((await screen.findAllByText(APP_NAME)).length).toBeGreaterThan(0);
    await openLauncher();
    await wait(150);
    expect((await screen.findAllByText(APP_NAME)).length).toBeGreaterThan(0);
    await drainOwnerWrites();
  });

  it("offers a second ClawBox user the same installed apps, and every built-in app but the harness console", async () => {
    me = ALICE;
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    expect((await screen.findAllByText(APP_NAME)).length).toBeGreaterThan(0);

    await openLauncher();
    const launcher = await screen.findByTestId("app-launcher");
    // The launcher's list once the harness and the copy have landed.
    await waitFor(() => {
      const offered = launcher.textContent ?? "";
      for (const name of ["Settings", "Terminal", "Files", "Coding Agent", "ClawKeep", "Memory Shard", "Prime Radiant"]) {
        expect(offered, name).toContain(name);
      }
    });
    // The harness's own console lists every conversation on the box.
    expect(launcher.textContent ?? "").not.toContain("OpenClaw");
    await drainOwnerWrites();
  });

  // The older installed Vault app (TASK-4121): its page is the owner's.
  it("keeps the installed Vault app on the owner's desktop and in their launcher", async () => {
    me = OWNER;
    render(<ChromeDesktop />);
    expect((await screen.findAllByText(OLD_VAULT_NAME)).length).toBeGreaterThan(0);
    expect(await searchLauncher(OLD_VAULT_NAME)).toContain(OLD_VAULT_NAME);
    await drainOwnerWrites();
  });

  it.each([false, true])("never offers a second ClawBox user the installed Vault app (OpenClaw shared: %s)", async (openclawShared) => {
    me = { ...ALICE, openclawShared };
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    expect((await screen.findAllByText(APP_NAME)).length).toBeGreaterThan(0);
    expect(screen.queryAllByText(OLD_VAULT_NAME)).toEqual([]);
    expect(await searchLauncher(OLD_VAULT_NAME)).not.toContain(OLD_VAULT_NAME);
    await drainOwnerWrites();
  });

  it("offers a second ClawBox user OpenClaw too while the owner shares it with every user", async () => {
    me = { ...ALICE, openclawShared: true };
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    await openLauncher();
    const launcher = await screen.findByTestId("app-launcher");
    await waitFor(() => expect(launcher.textContent ?? "").toContain("OpenClaw"));
    await drainOwnerWrites();
  });
});

// `icon_grid` is the box's (TASK-4121): a desktop that does not draw the
// owner-only icons must not take their places off the owner's.
describe("the shared icon grid — what each person's desktop saves", () => {
  const savedGrids = () => fetchStub.mock.calls
    .filter(([input, init]) => String(input).includes("/setup-api/preferences") && init?.method === "POST")
    .map(([, init]) => JSON.parse(String(init?.body)).icon_grid as IconLayout | undefined)
    .filter((grid) => grid !== undefined);
  /** The first icons of the last grid saved, in the order it holds. */
  const savedOrder = (count: number) => {
    const last = savedGrids().at(-1) ?? {};
    return readSequence(Object.keys(last), last, []).slice(0, count);
  };
  const PLACED = ["clawbox-vault", "desktop-settings", "desktop-vault", "weather"];
  /** Past the preference writer's 500 ms debounce. */
  const settle = () => wait(800);

  async function openDesktop() {
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    await settle();
  }

  beforeEach(() => {
    iconGrid = Object.fromEntries(PLACED.map((id, row) => [id, { row, col: 0 }]));
  });

  it.each([["the owner", OWNER], ["a second ClawBox user", ALICE]])("keeps the owner-only icons' places, and settles: %s", async (_who, viewer) => {
    me = viewer;
    await openDesktop();
    expect(savedOrder(4)).toEqual(PLACED);
    const saves = savedGrids().length;
    await settle();
    expect(savedGrids()).toHaveLength(saves);
  });

  it.each([["the owner", OWNER], ["a second ClawBox user", ALICE]])("keeps them while who is signed in is not known yet: %s", async (_who, viewer) => {
    me = viewer;
    meDelayMs = 1_000;
    render(<ChromeDesktop />);
    await settle();
    expect(screen.queryByTestId("shelf-user-badge")).toBeNull();
    for (const grid of savedGrids()) expect(Object.keys(grid)).toEqual(expect.arrayContaining(PLACED));
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    await settle();
    expect(savedOrder(4)).toEqual(PLACED);
  });

  it("keeps them when a second ClawBox user drags an icon", async () => {
    me = ALICE;
    await openDesktop();
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 1_000, 700));
    try {
      const icon = screen.getAllByText(APP_NAME)[0];
      fireEvent.pointerDown(icon, { button: 0, clientX: 40, clientY: 150 });
      fireEvent.pointerMove(window, { clientX: 10, clientY: 10 });
      fireEvent.pointerUp(window, { clientX: 10, clientY: 10 });
    } finally {
      rect.mockRestore();
    }
    await settle();
    expect(savedOrder(4)).toEqual(["clawbox-vault", "weather", "desktop-vault", "desktop-settings"]);
  });

  it("keeps them when a second ClawBox user removes an icon from the desktop", async () => {
    me = ALICE;
    await openDesktop();
    fireEvent.contextMenu(screen.getAllByText(APP_NAME)[0], { clientX: 40, clientY: 150 });
    fireEvent.click(await screen.findByText("Remove from desktop"));
    await settle();
    expect(savedOrder(3)).toEqual(["clawbox-vault", "desktop-settings", "desktop-vault"]);
    expect(Object.keys(savedGrids().at(-1) ?? {})).not.toContain("weather");
  });
});

describe("the desktop's requests — only what the signed-in user may ask", () => {
  it("a second ClawBox user's desktop sends nothing the server would refuse them", async () => {
    me = ALICE;
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    // Past the preference writer's 500 ms debounce, so a write it would have
    // sent is on the record too.
    await wait(700);

    // Judged by the very table the middleware answers with, so this cannot
    // pass while the desktop asks for something the server would 403.
    const refused = requests().filter(({ method, url }) =>
      nonOwnerVerdict({ pathname: url.pathname, method, searchParams: url.searchParams, intent: "fetch", username: "alice" }) !== "allow");
    expect(refused.map((r) => r.label)).toEqual([]);

    // …while asking what the owner's desktop asks: it IS the owner's desktop.
    await waitFor(() => {
      for (const fragment of [
        "GET /setup-api/preferences?all=1",
        "GET /setup-api/kv",
        "/setup-api/harness/active",
        "/setup-api/ai-models/status",
        "/setup-api/clawkeep",
      ]) {
        expect(asked(fragment), fragment).toBe(true);
      }
    });
    // Updating the box is the owner's on every box (TASK-2435): a user's
    // desktop asks nothing about it, and so never draws the card.
    expect(asked("/setup-api/update/versions")).toBe(false);
    expect(asked("/setup-api/whats-new")).toBe(false);
    // The assistant (their own chat), the mascot and the timezone adopter are mounted.
    expect(mounted.chat).toBeGreaterThan(0);
    expect(mounted.mascot).toBeGreaterThan(0);
    expect(mounted.timezone).toBeGreaterThan(0);
    await drainOwnerWrites();
  });

  it("the owner's desktop still asks for all of it", async () => {
    me = OWNER;
    render(<ChromeDesktop />);
    await waitFor(() => {
      for (const fragment of [
        "GET /setup-api/preferences?all=1",
        "GET /setup-api/kv",
        "/setup-api/harness/active",
        "/setup-api/update/versions",
        "/setup-api/telegram/pairing?poll=1",
        "/setup-api/whats-new",
        "/setup-api/ai-models/status",
        "/setup-api/clawkeep",
        "/setup-api/system/power/approval",
        "GET /setup-api/system/battery",
      ]) {
        expect(asked(fragment), fragment).toBe(true);
      }
    });
    expect(mounted.chat).toBeGreaterThan(0);
    expect(mounted.mascot).toBeGreaterThan(0);
    expect(mounted.timezone).toBeGreaterThan(0);
    await drainOwnerWrites();
  });

  it("a desktop that cannot learn who is signed in behaves as the owner's always did", async () => {
    me = {};
    render(<ChromeDesktop />);
    await waitFor(() => expect(asked("GET /setup-api/preferences?all=1")).toBe(true));
    await waitFor(() => expect(asked("/setup-api/update/versions")).toBe(true));
    await drainOwnerWrites();
  });

  it("a second ClawBox user's desktop still follows an update to the updating page", async () => {
    me = ALICE;
    const saved = Object.getOwnPropertyDescriptor(window, "location");
    const real = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        href: real.href,
        origin: real.origin,
        protocol: real.protocol,
        host: real.host,
        hostname: real.hostname,
        port: real.port,
        pathname: real.pathname,
        search: real.search,
        hash: real.hash,
        assign: vi.fn(),
        reload: vi.fn(),
        replace,
        toString: () => real.href,
      },
    });
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      updateLocked = true;
      // The desktop's 2 s poll of the notice ring, which the middleware
      // stamps with the update lock like any /setup-api answer.
      await waitFor(() => expect(replace).toHaveBeenCalledWith(UPDATING_PAGE), { timeout: 6_000 });
    } finally {
      if (saved) Object.defineProperty(window, "location", saved);
    }
  });
});

describe("a desktop whose session is gone", () => {
  // The poll the desktop makes anyway (the notice ring for the owner,
  // /users/me for another user) is answered 401 once the session has expired
  // or been revoked. An open page never navigates, so without this it stayed a
  // frozen desktop and kept asking every route it polls, refused each time.
  function stubLocation() {
    const saved = Object.getOwnPropertyDescriptor(window, "location");
    const real = window.location;
    const replace = vi.fn();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        href: real.href,
        origin: real.origin,
        protocol: real.protocol,
        host: real.host,
        hostname: real.hostname,
        port: real.port,
        pathname: real.pathname,
        search: real.search,
        hash: real.hash,
        assign: vi.fn(),
        reload: vi.fn(),
        replace,
        toString: () => real.href,
      },
    });
    return { replace, restore: () => { if (saved) Object.defineProperty(window, "location", saved); } };
  }

  it("the owner's desktop goes to the login page, carrying where it was", async () => {
    me = OWNER;
    const { replace, restore } = stubLocation();
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      await waitFor(() => expect(asked("/setup-api/kv")).toBe(true), { timeout: 6_000 });
      signedOut = true;
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/login?redirect=%2F"), { timeout: 6_000 });
    } finally {
      restore();
    }
  });

  it("a second ClawBox user's desktop does too, off its own poll", async () => {
    me = ALICE;
    const { replace, restore } = stubLocation();
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      signedOut = true;
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/login?redirect=%2F"), { timeout: 6_000 });
    } finally {
      restore();
    }
  });

  it("a second ClawBox user's ordinary desktop is not sent to login", async () => {
    // Their session is fine; the few owner-only routes answer them 403, never
    // 401, and the desktop must stay where it is.
    me = ALICE;
    const { replace, restore } = stubLocation();
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      // Wait for the desktop's own notice-ring poll (the one that would carry
      // a 401) to be made and answered, rather than for a fixed time.
      const polls = () => requests().filter((r) => r.url.pathname === "/setup-api/kv").length;
      const before = polls();
      await waitFor(() => expect(polls()).toBeGreaterThan(before), { timeout: 6_000 });
      const results = fetchStub.mock.results;
      await Promise.all(results.map((r) => r.value));
      await act(async () => {});
      expect(replace).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("any app's request the session gate refuses takes the desktop to login, and stops its live connections first", async () => {
    // Not the desktop's own poll: one app's request, between two polls. The
    // chat listens for the event to close its socket before the page leaves.
    me = OWNER;
    const { replace, restore } = stubLocation();
    const stopped = vi.fn();
    window.addEventListener(SESSION_EXPIRED_EVENT, stopped);
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      expect(replace).not.toHaveBeenCalled();
      filesAnswer = "session-gate";
      probeRefused = true;
      const res = await fetch("/setup-api/files?dir=%7E");
      expect(res.status).toBe(401);
      await waitFor(() => expect(replace).toHaveBeenCalledWith("/login?redirect=%2F"));
      expect(stopped).toHaveBeenCalled();
    } finally {
      window.removeEventListener(SESSION_EXPIRED_EVENT, stopped);
      restore();
    }
  });

  it("a late refusal for a session this page has already replaced leaves the desktop where it is", async () => {
    // The request left before a sign-in in another tab; asked now, the box
    // still accepts the page's session.
    me = OWNER;
    const { replace, restore } = stubLocation();
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      filesAnswer = "session-gate";
      const probesBefore = requests().filter((r) => r.url.pathname === "/setup-api/users/me").length;
      expect((await fetch("/setup-api/files?dir=%7E")).status).toBe(401);
      await waitFor(() => expect(requests().filter((r) => r.url.pathname === "/setup-api/users/me").length).toBeGreaterThan(probesBefore));
      await act(async () => {});
      expect(replace).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it("a route's own 401 — a wrong password — leaves the desktop where it is", async () => {
    me = OWNER;
    const { replace, restore } = stubLocation();
    try {
      render(<ChromeDesktop />);
      expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
      filesAnswer = "wrong-password";
      const res = await fetch("/setup-api/files?dir=%7E");
      expect(res.status).toBe(401);
      await act(async () => {});
      expect(replace).not.toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});

describe("the owner-only notice", () => {
  it("tells a non-owner sent back from an owner page why, once, and clears it from the address", async () => {
    me = ALICE;
    window.history.replaceState(null, "", "/?notice=owner-only");
    render(<ChromeDesktop />);
    expect(await screen.findByText(/Only the box owner can open that page/)).toBeInTheDocument();
    expect(window.location.search).toBe("");
    expect(window.location.pathname).toBe("/");
  });

  it("says nothing on an ordinary load", async () => {
    me = ALICE;
    render(<ChromeDesktop />);
    expect(await screen.findByTestId("shelf-user-badge")).toBeInTheDocument();
    await wait(100);
    expect(screen.queryByText(/Only the box owner can open that page/)).toBeNull();
  });
});
