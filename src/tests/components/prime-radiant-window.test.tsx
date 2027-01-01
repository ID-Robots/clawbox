import { useEffect, useLayoutEffect, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, renderHook, screen, waitFor, within } from "@/tests/helpers/test-utils";
import PrimeRadiantApp from "@/components/PrimeRadiantApp";
import { usePages } from "@/components/prime-radiant/use-pages";
import { keepMap } from "@/components/prime-radiant-map/model";
import { MapView } from "@/components/prime-radiant-map/view";
import { RADIANT_ACTIONS, RADIANT_TABS, readCommand, type RadiantLook } from "@/lib/desktop-command";
import { runDesktopCommand, type DeskControls } from "@/lib/desktop-hands";
import { ANSWER_WAIT_MS } from "@/lib/desktop-line";
import { I18nProvider } from "@/lib/i18n";
import { LIST_MAX_CHARS } from "../../../mcp/lib/register";
import { radiantView, useRadiantWindow, type RadiantView } from "@/lib/radiant-window";

/**
 * TASK-4107: the Prime Radiant window worked by the assistant. The window, its
 * Map (with WebGL2 mocked, as in prime-radiant-map.test.tsx) and the page end
 * of the tools are the real ones, over a fake set of the wiki's routes and a
 * desktop that has this one app. A command goes in as the box hands it over,
 * and what it did is read off the window. Fixtures are synthetic company data.
 */
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const PAGES = [
  { path: "entities/acme-widgets.md", title: "Acme Widgets Ltd", domain: "acme-sales" },
  { path: "concepts/widget-pricing.md", title: "Widget pricing", domain: "acme-sales" },
  { path: "concepts/acme-returns.md", title: "Acme returns", domain: "acme-sales" },
  { path: "concepts/support-hours.md", title: "Support hours", domain: "acme-support" },
  { path: "concepts/holidays.md", title: "Office holidays", domain: "acme-support" },
  { path: "archive/holidays.md", title: "Office holidays", domain: "acme-support" },
];
const DEGREES = [3, 2, 1, 2, 0, 0];
const EDGES = [[0, 1, 1], [0, 2, 1], [0, 3, 1], [1, 3, 0.5]];
const graph = () => ({
  revision: "a".repeat(40), truncated: false,
  nodes: wiki.map(({ path, title, domain }, i) => ({ id: path, title, domain, degree: wiki === PAGES ? DEGREES[i] : 0, sources: 1 })),
  edges: wiki === PAGES ? EDGES : [],
});
const STATUS = {
  initialised: true, starterPagesDone: true,
  vault: { path: "/tmp/vault", pages: PAGES.length, invalidPages: 0, verifiedPages: 1, claims: 3, domains: ["acme-sales", "acme-support"], truncated: false },
  git: { branch: "main", head: null, commits: 4 }, plugin: { state: "wired", vault: "/tmp/vault" }, lint: { errors: 0, warnings: 0, ok: true },
};
const entry = (page: (typeof PAGES)[number]) => ({
  ...page, valid: true, type: "concept", owner: "sales-team", status: "stable", privacy: "internal", verified: false, claims: 0, summary: `About ${page.title}.`, bodyChars: 30, mtimeMs: 1,
});
const detail = (page: (typeof PAGES)[number]) => ({
  path: page.path, valid: true, errors: null, body: `${page.title} in full.`, summary: "", verified: false, backlinks: [], links: [], inIndex: true,
  frontmatter: { type: "concept", title: page.title, domain: page.domain, owner: "sales-team", status: "stable", generated: { at: "2026-01-02T10:00:00.000Z", by: "flash" }, verified: null, stale_after: null, sources: [], privacy: "internal", checked_by: "flash", claims: [], retiredClaimIds: [] },
  lint: { scope: [], checked: 1, findings: [], errors: 0, warnings: 0, ok: true },
});

/** The pages the box has. */
let wiki: typeof PAGES;
let webgl: boolean;
let shardEnabled: boolean;
/** What the box takes its time for: awaited before it answers that address. */
let slow: (url: string) => Promise<void> | undefined;
let asked: { url: string; method: string }[];

const anything = (canvas: HTMLCanvasElement) => new Proxy({}, {
  get: (_t, key: string) => (key === "canvas" ? canvas : /^[A-Z0-9_]+$/.test(key) ? 0x9000 + key.length : (...args: unknown[]) => (/Parameter$/.test(key) ? true : /InfoLog$/.test(key) ? "" : /^(create|getUniform)/.test(key) ? { name: args[1] ?? key } : undefined)),
  set: () => true,
});

beforeEach(() => {
  wiki = PAGES;
  webgl = true;
  shardEnabled = true;
  slow = () => undefined;
  asked = [];
  window.localStorage.clear();
  // The Map a visit leaves behind, with what was selected on it.
  keepMap(null as unknown as Parameters<typeof keepMap>[0]);
  vi.stubGlobal("Path2D", class { moveTo() {} arc() {} });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function (this: HTMLCanvasElement, type: string) {
    return type === "webgl2" && !webgl ? null : anything(this);
  } as typeof HTMLCanvasElement.prototype.getContext);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, left: 0, top: 0, width: 800, height: 600, right: 800, bottom: 600, toJSON: () => ({}) } as DOMRect);
  vi.spyOn(HTMLCanvasElement.prototype, "clientWidth", "get").mockReturnValue(800);
  vi.spyOn(HTMLCanvasElement.prototype, "clientHeight", "get").mockReturnValue(600);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    asked.push({ url, method: (init?.method ?? "GET").toUpperCase() });
    await slow(url);
    const ok = (json: unknown, code = 200) => ({ ok: code < 400, status: code, json: async () => json });
    const p = "/setup-api/prime-radiant";
    if (url.startsWith("/setup-api/preferences")) return ok({ ui_language: "en" });
    if (url === `${p}/status`) return ok(STATUS);
    if (url === `${p}/graph`) return ok(graph());
    if (url.startsWith(`${p}/pages?`)) {
      const ask = new URL(url, "http://box.test").searchParams;
      const q = ask.get("q")?.toLowerCase() ?? "";
      const pages = wiki.filter((page) => !(ask.get("domain") && page.domain !== ask.get("domain")) && (page.path.includes(q) || page.title.toLowerCase().includes(q))).map(entry);
      const from = Number(ask.get("offset") ?? 0);
      return ok(ask.get("verified") ? { total: 0, pages: [] } : { total: pages.length, pages: pages.slice(from, from + Number(ask.get("limit") ?? 100)) });
    }
    if (url.startsWith(`${p}/history/`)) return ok({ path: "", commits: [] });
    if (url.startsWith(`${p}/search?`)) return ok({ initialised: true, shardEnabled, results: shardEnabled ? [{ path: PAGES[1].path, id: PAGES[1].path, kind: "page", type: "concept", title: PAGES[1].title, snippet: "Prices.", score: 0.9, verified: false }] : [] });
    if (url.startsWith(`${p}/review?`)) return ok({ total: 0, counts: { open: 0, later: 0, resolved: 0 }, items: [] });
    if (url === `${p}/nightly`) return ok({ running: null, nextRunAt: null, runs: [] });
    const page = wiki.find((one) => url.startsWith(`${p}/pages/${one.path}`));
    if (page) return ok(url.endsWith("?view=summary") ? { path: page.path, summary: `About ${page.title}.` } : detail(page));
    return ok({}, 404);
  }));
});
afterEach(() => { vi.unstubAllGlobals(); });

const WINDOW = "prime-radiant-1";
/** The desktop's controls as drawn. `open` null: the window is closed. */
let desk: DeskControls;
/** How long an app takes to come up. */
let opensInMs = 0;

function Desktop({ open: first }: { open: boolean }) {
  const [open, setOpen] = useState<"open" | "minimized" | null>(first ? "open" : null);
  useEffect(() => {
    desk = {
      layout: "desktop", backSettled: () => true, chatWindows: [], chat: { open: false },
      windows: open ? [{ id: WINDOW, appId: "prime-radiant", title: "Prime Radiant", zIndex: 5, minimized: open === "minimized" }] : [],
      apps: [{ id: "prime-radiant", name: "Prime Radiant", kind: "window" }, { id: "files", name: "Files", kind: "window" }],
      openApp: () => { if (opensInMs) setTimeout(() => setOpen("open"), opensInMs); else setOpen("open"); }, showWindow: () => setOpen("open"), minimizeWindow: () => setOpen("minimized"),
    } as unknown as DeskControls;
  }, [open]);
  return open === "open" ? <div data-window-id={WINDOW}><PrimeRadiantApp windowId={WINDOW} /></div> : null;
}
function desktop(open = true) {
  render(<I18nProvider><Desktop open={open} /></I18nProvider>);
}

/** What the assistant's tool gets back. Outside act(), which would hold every render back until the answer that waits for it. */
async function send(command: Record<string, unknown>) {
  const read = readCommand(command);
  if (!read) throw new Error("not a command");
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const was = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    return await runDesktopCommand(read, () => desk);
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = was;
  }
}
async function did(action: string, target?: string): Promise<string> {
  const result = await send({ action, target });
  if (!result.ok) throw new Error(`${action} ${target ?? ""}: ${result.code}: ${result.message}`);
  return result.did;
}
async function refused(action: string, target?: string) {
  const result = await send({ action, target });
  if (result.ok) throw new Error(`done: ${result.did}`);
  return result;
}
async function look(): Promise<RadiantLook> {
  const result = await send({ action: "radiant_look" });
  if (!result.ok || !result.radiant) throw new Error("no look");
  return result.radiant;
}

const tabOnScreen = () => document.querySelector('[data-testid^="prime-radiant-app-nav-"][aria-current="page"]')?.getAttribute("data-testid")?.replace("prime-radiant-app-nav-", "");
const card = () => screen.queryByTestId("prime-radiant-map-selected");

describe("the tabs, from the assistant", () => {
  it("opens the map tab, and refuses a tab there is none of with the names there are", async () => {
    desktop();
    await waitFor(() => expect(tabOnScreen()).toBe("home"));
    expect(await did("open_tab", "map")).toMatch(/^Prime Radiant shows the Map: 6 of 6 pages, zoom 100%, the slow turn is on\. No page is selected\./);
    expect(tabOnScreen()).toBe("map");
    expect(screen.getByTestId("prime-radiant-map")).toBeInTheDocument();
    const no = await refused("open_tab", "calendar");
    expect(no).toMatchObject({ code: "bad_request", message: expect.stringContaining('no tab "calendar"') });
    for (const [id, word] of Object.entries(RADIANT_TABS)) {
      expect(no.message).toContain(id);
      expect(no.message).toContain(word === "Map" || word === "Settings" ? id : word);
    }
    expect(tabOnScreen()).toBe("map");
  });

  it("opens every tab by its id and by the word on it", async () => {
    desktop();
    for (const [id, word] of Object.entries(RADIANT_TABS)) {
      await did("open_tab", id);
      expect(tabOnScreen()).toBe(id);
      expect((await look()).tab).toBe(id);
      await did("open_tab", id === "home" ? "Map" : "home");
      await did("open_tab", `the ${word} tab`);
      expect(tabOnScreen()).toBe(id);
    }
  });

  it("opens the window when it is closed or minimized, and `ui_open_app` lands on a tab; a look opens nothing", async () => {
    desktop(false);
    expect(await look()).toEqual({ window: "not open" });
    // Refused before anything opens.
    expect(await refused("open_tab", "calendar")).toMatchObject({ code: "bad_request" });
    expect(await send({ action: "open", target: "prime-radiant", inside: { tab: "calendar" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(await send({ action: "open", target: "prime-radiant", state: "minimized", inside: { tab: "map" } })).toMatchObject({ ok: false, code: "bad_request" });
    expect(desk.windows).toEqual([]);
    expect(await send({ action: "open", target: "Prime Radiant", inside: { tab: "needs you" } })).toEqual({ ok: true, did: "Prime Radiant is open and in front. Prime Radiant shows the Needs you tab." });
    expect(tabOnScreen()).toBe("review");
    desk.minimizeWindow(WINDOW);
    await waitFor(() => expect(screen.queryByTestId("prime-radiant-app")).toBeNull());
    // The desktop's own list follows in an effect, just after the window has gone.
    await waitFor(() => expect(desk.windows).toMatchObject([{ minimized: true }]));
    expect(await look()).toEqual({ window: "minimized" });
    expect(await did("map_zoom_in")).toContain("Prime Radiant shows the Map");
    expect(tabOnScreen()).toBe("map");
  });

  it("stays on a tab with typed words in it that are not saved", async () => {
    desktop();
    await did("open_tab", "questions");
    const box = document.createElement("textarea");
    screen.getByTestId("prime-radiant-app").append(box);
    // What the desktop's own listener notes (watchTyping, unsaved-work.ts).
    const { watchTyping } = await import("@/lib/unsaved-work");
    const stop = watchTyping();
    fireEvent.input(box, { target: { value: "half an answer" } });
    for (const [action, target] of [["open_tab", "map"], ["open_page", "Support hours"], ["map_select", "Support hours"]]) {
      expect(await refused(action, target)).toMatchObject({ code: "unsaved" });
    }
    expect(tabOnScreen()).toBe("questions");
    stop();
  });
});

describe("a phone", () => {
  it("comes back from the list of tabs, or from under the chat, to what was asked for", async () => {
    Object.defineProperty(window, "innerWidth", { value: 390, configurable: true });
    try {
      desktop();
      await waitFor(() => expect(screen.getByTestId("prime-radiant-app-back")).toBeInTheDocument());
      fireEvent.click(screen.getByTestId("prime-radiant-app-back"));
      expect(screen.queryByTestId("prime-radiant-home-q")).toBeNull();
      expect(await look()).toEqual({ window: "in front", list_of_tabs: true });
      for (const action of ["map_select", "open_page", "page_history"]) {
        expect(await refused(action, "acme"), action).toMatchObject({ code: "which_one" });
        expect(await look(), action).toEqual({ window: "in front", list_of_tabs: true });
      }
      expect(await did("open_tab", "home")).toBe("Prime Radiant shows the Search tab.");
      expect(screen.getByTestId("prime-radiant-home-q")).toBeInTheDocument();

      desk = { ...desk, layout: "phone", chat: { ...desk.chat, open: true } };
      const front = vi.spyOn(desk, "showWindow");
      expect((await look()).window).toBe("not on the screen");
      await did("open_tab", "map");
      expect(front).toHaveBeenCalledWith(WINDOW);
      expect(screen.getByTestId("prime-radiant-map")).toBeInTheDocument();
      // From the list with the Map as its tab: nothing is drawn yet to find the page on.
      fireEvent.click(screen.getByTestId("prime-radiant-app-back"));
      expect(await refused("map_select", "acme")).toMatchObject({ code: "which_one" });
      expect((await look()).list_of_tabs).toBe(true);
      expect(await did("map_select", "Widget pricing")).toContain('Selected: "Widget pricing"');
    } finally {
      Object.defineProperty(window, "innerWidth", { value: 1024, configurable: true });
    }
  });
});

describe("the map, from the assistant", () => {
  it("selects the page of an exact title and flies to it; a name that fits two gives both titles and selects none", async () => {
    const fly = vi.spyOn(MapView.prototype, "flyTo");
    desktop();
    const said = await did("map_select", "acme widgets ltd");
    expect(said).toContain('Selected: "Acme Widgets Ltd" (entities/acme-widgets.md), with 3 neighbours: "Widget pricing", "Support hours" and "Acme returns".');
    expect(within(card()!).getByText("Acme Widgets Ltd")).toBeInTheDocument();
    expect(fly).toHaveBeenLastCalledWith([0]);
    expect((await look()).map!.zoom_percent).toBeGreaterThan(100);

    await did("map_clear");
    expect(card()).toBeNull();
    fly.mockClear();
    const several = await refused("map_select", "acme");
    expect(several.code).toBe("which_one");
    expect(several.message).toContain('"Acme Widgets Ltd" (entities/acme-widgets.md)');
    expect(several.message).toContain('"Acme returns" (concepts/acme-returns.md)');
    // Two pages of one title: its path tells them apart.
    expect(await refused("map_select", "Office holidays")).toMatchObject({ code: "which_one", message: expect.stringContaining("(archive/holidays.md)") });
    expect(card()).toBeNull();
    expect((await look()).map!.selected).toBeNull();
    expect(fly).not.toHaveBeenCalled();
    expect(await did("map_select", "archive/holidays.md")).toContain("with no neighbours");
    // As it is said, and by the one part of a name that fits one page only.
    expect(await did("map_select", "the pricing page")).toContain('Selected: "Widget pricing"');
  });

  it("asks which one when a name is one page's title and another's file name as well", async () => {
    wiki = [{ path: "holidays.md", title: "holidays", domain: "acme" }, { path: "archive/holidays.md", title: "Holidays", domain: "acme" }, { path: "hours.md", title: "Support", domain: "acme" }, { path: "support.md", title: "Hours", domain: "acme" }];
    desktop();
    await did("open_tab", "map");
    for (const [name, one, other] of [["holidays", "(holidays.md)", "(archive/holidays.md)"], ["support", '"Support" (hours.md)', '"Hours" (support.md)']]) {
      for (const action of ["map_select", "open_page"]) {
        const no = await refused(action, name);
        expect(no.code, `${action} ${name}`).toBe("which_one");
        expect(no.message).toContain(one);
        expect(no.message).toContain(other);
      }
    }
    expect(card()).toBeNull();
    expect((await look()).map!.selected).toBeNull();
    // The whole path is one page's alone.
    expect(await did("map_select", "holidays.md")).toContain("(holidays.md)");
    expect(await did("map_select", "archive/holidays")).toContain("(archive/holidays.md)");
  });

  it("counts the name of a file in a folder too, beside another page's title", async () => {
    wiki = [["events", "holidays"], ["concepts/holidays", "Days off"], ["prices", "Pricing!"], ["docs/pricing", "Costs"]].map(([file, title]) => ({ path: `${file}.md`, title, domain: "acme" }));
    desktop();
    await did("open_tab", "map");
    for (const [name, one, other] of [["holidays", "(events.md)", "(concepts/holidays.md)"], ["Holidays", "(events.md)", "(concepts/holidays.md)"], ["the holidays page", "(events.md)", "(concepts/holidays.md)"], ["pricing", "(prices.md)", "(docs/pricing.md)"]]) {
      for (const action of ["map_select", "open_page"]) {
        const no = await refused(action, name);
        expect(no.code, `${action} ${name}`).toBe("which_one");
        expect(no.message).toContain(one);
        expect(no.message).toContain(other);
      }
    }
    expect((await look()).map!.selected).toBeNull();
    for (const path of ["concepts/holidays.md", "concepts/holidays"]) expect(await did("map_select", path)).toContain('"Days off" (concepts/holidays.md)');
  });

  it("leaves the tab or the page that is on screen when a name fits several, and goes to the Map for one", async () => {
    desktop();
    await did("open_page", "Support hours");
    expect(await refused("map_select", "acme")).toMatchObject({ code: "which_one", message: expect.stringContaining('"Acme returns"') });
    expect(await look()).toMatchObject({ tab: "home", page: { path: "concepts/support-hours.md" } });
    expect(await refused("map_select", "Globex")).toMatchObject({ code: "not_found" });
    expect((await look()).page?.path).toBe("concepts/support-hours.md");
    expect(await did("map_select", "Acme returns")).toContain('Selected: "Acme returns"');
    expect(tabOnScreen()).toBe("map");
  });

  it("tells titles apart by their signs, and lets a name go without them", async () => {
    wiki = [["cpp", "C++"], ["csharp", "C#"], ["q3-a", "Q3 plan"], ["q3-b", "Q3: plan"], ["sales", "Sales, 2026"]].map(([file, title]) => ({ path: `concepts/${file}.md`, title, domain: "acme" }));
    desktop();
    await did("open_tab", "map");
    for (const [name, path] of [["C++", "cpp"], ["C#", "csharp"], ["c#", "csharp"], ["Q3 plan", "q3-a"], ["Q3: plan", "q3-b"], ["sales 2026", "sales"], ["the C++ page", "cpp"]]) {
      expect(await did("map_select", name), name).toContain(`(concepts/${path}.md)`);
      expect((await look()).map!.selected!.path).toBe(`concepts/${path}.md`);
    }
    for (const name of ["C", "Q3 - plan"]) expect(await refused("map_select", name), name).toMatchObject({ code: "which_one" });
    for (const [name, path] of [["C++", "cpp"], ["C#", "csharp"], ["Q3 plan", "q3-a"], ["Q3: plan", "q3-b"]]) {
      expect(await did("open_page", name), name).toContain(`(concepts/${path}.md)`);
    }
    expect(await refused("open_page", "Q3 - plan")).toMatchObject({ code: "which_one" });
    // Another language's page is not the one meant.
    expect(await refused("map_select", "F#")).toMatchObject({ code: "not_found" });
  });

  it("reads a long title to its end: the one said, never another that begins the same", async () => {
    // 94 letters alike, and the month after them: more than an answer shows of a title.
    const month = (name: string) => `Invoice for the yearly care of the Acme Widgets warehouse and of all its machines, in the month of ${name}`;
    const page = (name: string) => ({ path: `reports/${name.toLowerCase()}.md`, title: month(name), domain: "acme" });
    wiki = [page("April"), page("June")];
    desktop();
    await did("open_tab", "map");
    for (const action of ["map_select", "open_page"]) {
      expect(await did(action, month("June")), action).toContain("(reports/june.md)");
      expect(await did(action, ` ${month("April").toLowerCase()}`), action).toContain("(reports/april.md)");
      // The name as an answer shows it, cut short, fits both.
      expect(await refused(action, month("June").slice(0, 80)), action).toMatchObject({ code: "which_one", message: expect.stringMatching(/april\.md.*june\.md/) });
      expect(await refused(action, month("March")), action).toMatchObject({ code: "not_found" });
    }
  });

  it("does not take the only page with a long title for another month's", async () => {
    const month = (name: string) => `Invoice for the yearly care of the Acme Widgets warehouse and of all its machines, in the month of ${name}`;
    wiki = [{ path: "reports/february.md", title: month("February"), domain: "acme" }];
    desktop();
    await did("open_tab", "map");
    for (const action of ["map_select", "open_page"]) expect(await refused(action, month("March")), action).toMatchObject({ code: "not_found" });
    expect((await look()).map!.selected).toBeNull();
  });

  it("stops and starts the slow turn, and the look says which", async () => {
    const turn = vi.spyOn(MapView.prototype, "setSpin");
    desktop();
    await did("open_tab", "map");
    const button = () => screen.getByTestId("prime-radiant-map-spin");
    expect((await look()).map!.animation).toBe("on");
    expect(await did("map_animation_stop")).toContain("the slow turn is off");
    expect(turn).toHaveBeenLastCalledWith(false);
    expect(button()).toHaveAccessibleName("Rotation off: start it");
    expect((await look()).map!.animation).toBe("off");
    // Asked again, it stays off: never a switch over.
    expect(await did("map_animation_stop")).toContain("the slow turn is off");
    expect(await did("map_animation_start")).toContain("the slow turn is on");
    expect(turn).toHaveBeenLastCalledWith(true);
    expect(button()).toHaveAccessibleName("Rotation on: stop it");
    expect((await look()).map!.animation).toBe("on");
  });

  it("does not call the slow turn changed before the map has been told", async () => {
    const turn = vi.spyOn(MapView.prototype, "setSpin");
    desktop();
    await did("open_tab", "map");
    // Right after each drawing, ahead of what it does afterwards: what a command would read, and what the map was told last.
    const read: [unknown, unknown][] = [];
    const drawings = new MutationObserver(() => { read.push([radiantView(WINDOW)?.map()?.spin, turn.mock.lastCall?.[0]]); });
    drawings.observe(screen.getByTestId("prime-radiant-map-spin"), { attributes: true, childList: true, characterData: true, subtree: true });
    await did("map_animation_stop");
    await did("map_animation_start");
    drawings.disconnect();
    expect(read.length).toBeGreaterThanOrEqual(2);
    for (const [said, told] of read) expect(said).toBe(told);
  });

  it("looks: the tab, the selected page and its neighbours, the zoom and what is hidden", async () => {
    desktop();
    await did("map_select", "Support hours");
    await did("map_hide_domain", "acme-sales");
    await waitFor(async () => expect((await look()).map!.selected!.about).toBe("About Support hours."));
    expect(await look()).toMatchObject({
      window: "in front", tab: "map",
      map: {
        state: "ready", pages: 6, shown: 3, animation: "off", hidden_domains: ["acme-sales"],
        domains: [{ name: "acme-sales", pages: 3 }, { name: "acme-support", pages: 3 }],
        selected: {
          title: "Support hours", path: "concepts/support-hours.md", domain: "acme-support", connections: 2,
          neighbours: [{ title: "Acme Widgets Ltd", path: "entities/acme-widgets.md" }, { title: "Widget pricing", path: "concepts/widget-pricing.md" }],
        },
      },
    });
  });

  it("zooms, fits, turns and moves with the functions the mouse uses", async () => {
    const orbit = vi.spyOn(MapView.prototype, "orbit"), pan = vi.spyOn(MapView.prototype, "pan");
    desktop();
    expect(await did("map_zoom_in")).toContain("zoom 160%, the slow turn is off");
    expect(await did("map_zoom_in")).toContain("zoom 256%");
    expect(await did("map_zoom_out")).toContain("zoom 160%");
    expect(await did("map_fit")).toContain("zoom 100%");
    expect(await did("map_turn", "left")).toMatch(/^The map turned left\./);
    expect(orbit).toHaveBeenLastCalledWith(-130, 0);
    expect(await did("map_move", "down")).toMatch(/^The map moved down\./);
    expect(pan).toHaveBeenLastCalledWith(0, 150);
    for (const [action, target] of [["map_turn", undefined], ["map_move", "sideways"], ["map_density", "lots"], ["map_colour", "red"], ["map_select", undefined], ["map_hide_domain", undefined]]) {
      expect(await refused(action!, target)).toMatchObject({ code: "bad_request" });
    }
  });

  it("hides and shows a domain, and selects no page that is hidden", async () => {
    desktop();
    expect(await did("map_hide_domain", "Acme support")).toContain("3 of 6 pages");
    expect(await refused("map_select", "Support hours")).toMatchObject({ code: "not_possible", message: expect.stringContaining("map_show_domain") });
    expect(card()).toBeNull();
    expect(await refused("map_hide_domain", "marketing")).toMatchObject({ code: "not_found", message: expect.stringContaining("acme-sales and acme-support") });
    expect(await did("map_show_domain")).toContain("6 of 6 pages");
    expect((await look()).map!.hidden_domains).toEqual([]);
  });

  it("tells the first of very many domains and how many more, short enough to reach the assistant whole", async () => {
    wiki = Array.from({ length: 300 }, (_, i) => ({ path: `notes/${i}.md`, title: `Note ${i}`, domain: `acme-${i}-${"x".repeat(i ? 55 : 9_000)}` }));
    desktop();
    expect(await did("map_hide_domain", "all")).toContain("and 280 more.");
    const { map } = await look();
    expect(map).toMatchObject({ more_domains: 280, more_hidden_domains: 280 });
    expect([map!.domains!.length, map!.hidden_domains!.length]).toEqual([20, 20]);
    expect(JSON.stringify(map).length).toBeLessThan(2 * LIST_MAX_CHARS);
  });

  it("is on its way until the graph is in the middle again, not only near enough", async () => {
    desktop();
    await did("map_move", "left");
    await did("map_fit");
    const map = radiantView(WINDOW)!.map()!;
    expect(map.flying()).toBe(true);
    await waitFor(() => expect(map.flying()).toBe(false), { timeout: 5_000 });
  });

  it("opens and closes the legend and the insights, colours, thins out, finds and fills the window", async () => {
    desktop();
    await did("map_focus_on");
    expect(screen.getByTestId("prime-radiant-map")).toHaveAttribute("data-focus");
    expect(await did("map_legend_open")).toContain("The domain legend is open.");
    expect(screen.getByTestId("prime-radiant-map-legend")).toBeInTheDocument();
    expect(screen.getByTestId("prime-radiant-map")).not.toHaveAttribute("data-focus");
    await did("map_legend_close");
    expect(screen.queryByTestId("prime-radiant-map-legend")).toBeNull();
    expect(await did("map_insights_open")).toContain("The insights are open: orphans");
    expect((await look()).map!.insights!.orphans).toContain("Office holidays");
    await did("map_insights_close");
    expect(screen.queryByTestId("prime-radiant-map-insights")).toBeNull();
    await did("map_colour", "community");
    expect(screen.getByTestId("prime-radiant-map-colour-community")).toHaveAttribute("aria-pressed", "true");
    await did("map_density", "80%");
    expect(screen.getByTestId("prime-radiant-map-density")).toHaveValue("80");
    expect(await did("map_find", "acme")).toContain('2 pages light up for "acme".');
    expect(screen.getByTestId("prime-radiant-map-search")).toHaveValue("acme");
    expect(await did("map_find")).not.toContain("light up");
    await did("map_focus_on");
    await did("map_focus_off");
    expect(screen.getByTestId("prime-radiant-map")).not.toHaveAttribute("data-focus");
  });

  it("opens the selected page and goes back to the map", async () => {
    desktop();
    await did("map_clear");
    expect(await refused("map_open_page")).toMatchObject({ code: "not_possible" });
    await did("map_select", "Widget pricing");
    expect(await did("map_open_page")).toBe('Prime Radiant shows the page "Widget pricing" (concepts/widget-pricing.md), opened from the Map tab.');
    expect(screen.getByTestId("prime-radiant-page-body")).toHaveTextContent("Widget pricing in full.");
    expect(await look()).toMatchObject({ tab: "map", page: { title: "Widget pricing", path: "concepts/widget-pricing.md" } });
    // Told once the map is drawn again, not "loading".
    keepMap(null as unknown as Parameters<typeof keepMap>[0]);
    slow = (url) => (url.endsWith("/graph") ? new Promise((resolve) => setTimeout(resolve, 60)) : undefined);
    expect(await did("go_back")).toMatch(/^Prime Radiant shows the Map: \d+ of \d+ pages/);
    expect(await refused("go_back")).toMatchObject({ code: "not_possible" });
  });

  it("says what a map drawn flat cannot do", async () => {
    webgl = false;
    desktop();
    expect(await did("open_tab", "map")).toContain("the slow turn is none: the map is flat here");
    for (const [action, target] of [["map_turn", "left"], ["map_animation_start", undefined]]) {
      expect(await refused(action!, target)).toMatchObject({ code: "not_possible", message: expect.stringContaining("drawn flat") });
    }
    expect(await did("map_zoom_in")).toContain("zoom 160%");
    expect(await did("map_move", "left")).toContain("The map moved left.");
  });
});

describe("pages and the search, from the assistant", () => {
  it("opens a page by title or path, shows its history and goes back; a name that fits two opens none", async () => {
    desktop();
    expect(await did("open_page", "Support, hours")).toBe('Prime Radiant shows the page "Support hours" (concepts/support-hours.md), opened from the Search tab.');
    expect(await did("page_history")).toContain('the history of the page "Support hours"');
    expect(await look()).toMatchObject({ page: { path: "concepts/support-hours.md", history: true } });
    expect(await did("go_back")).not.toContain("history");
    expect(await did("open_page", "concepts/acme-returns.md")).toContain('"Acme returns"');
    expect(await refused("open_page", "acme")).toMatchObject({ code: "which_one" });
    expect(await refused("open_page", "Globex")).toMatchObject({ code: "not_found" });
    expect((await look()).page?.path).toBe("concepts/acme-returns.md");
  });

  it("finds a page with a short name by the way it is said", async () => {
    wiki = [{ path: "concepts/hr.md", title: "HR", domain: "acme" }, { path: "concepts/pages.md", title: "All pages", domain: "acme" }];
    desktop();
    expect(await did("open_page", "the HR page")).toContain('"HR" (concepts/hr.md)');
  });

  it("hands out a page's own name from the moment the page is drawn", () => {
    const seen: (string | undefined)[] = [];
    const { rerender } = renderHook(({ title }) => {
      useRadiantWindow(WINDOW, { page: { path: "concepts/hr.md", title, history: false } } as RadiantView);
      useLayoutEffect(() => { seen.push(radiantView(WINDOW)?.page?.title); });
    }, { initialProps: { title: "Hr" } });
    rerender({ title: "HR" });
    expect(seen.at(-1)).toBe("HR");
  });

  it("tells of the page whose history was chosen in the history itself, and goes back to the one it was opened from", async () => {
    desktop();
    await did("page_history", "Support hours");
    await waitFor(() => expect(within(screen.getByTestId("prime-radiant-history-page")).getByText("Acme returns")).toBeInTheDocument());
    // The history is always that of a page: "none" cannot be chosen.
    expect(screen.getByTestId("prime-radiant-history-page").querySelector('option[value=""]')).toBeDisabled();
    fireEvent.change(screen.getByTestId("prime-radiant-history-page"), { target: { value: "concepts/acme-returns.md" } });
    expect((await look()).page).toEqual({ title: "Acme returns", path: "concepts/acme-returns.md", history: true });
    expect(await did("page_history")).toContain('the history of the page "Acme returns"');
    expect(await did("go_back")).toContain('shows the page "Support hours"');
  });

  it("does not call a page open that is still loading when the time is up", async () => {
    desktop();
    slow = (url) => (url.includes("/pages/concepts/support-hours.md") ? new Promise(() => {}) : undefined);
    const began = Date.now();
    expect(await refused("open_page", "Support hours")).toMatchObject({ code: "not_possible", message: expect.stringContaining("still loading") });
    expect(Date.now() - began).toBeLessThan(ANSWER_WAIT_MS);
  });

  it("asks which of two pages of one title, however many others fit between them", async () => {
    const twin = (path: string) => ({ path, title: "Support", domain: "acme-support" });
    wiki = [twin("a/support.md"), ...Array.from({ length: 600 }, (_, i) => ({ path: `support/ticket-${i}.md`, title: `Ticket ${i}`, domain: "acme-support" })), twin("z/support.md")];
    desktop();
    const no = await refused("open_page", "Support");
    expect(no).toMatchObject({ code: "which_one" });
    for (const path of ["a/support.md", "z/support.md"]) expect(no.message).toContain(path);
    expect((await look()).page).toBeUndefined();
  });

  it("gives up on a wiki that does not answer before the box gives up on the page", async () => {
    desktop();
    await did("open_tab", "home");
    const answers = fetch;
    vi.stubGlobal("fetch", (input: unknown, init?: RequestInit) => (String(input).includes("/pages?q=")
      ? new Promise((_, reject) => { init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)); })
      : answers(input as string, init)));
    const began = Date.now();
    expect(await refused("open_page", "Support hours")).toMatchObject({ code: "not_possible", message: expect.stringContaining("did not say in time") });
    expect(Date.now() - began).toBeLessThan(ANSWER_WAIT_MS);
  });

  it("counts the time an app took to come up when it was asked for on a tab", async () => {
    desktop(false);
    opensInMs = 3_000;
    slow = (url) => (url.endsWith("/status") ? new Promise(() => {}) : undefined);
    const began = Date.now();
    try {
      expect(await send({ action: "open", target: "prime-radiant", inside: { tab: "map" } })).toMatchObject({ ok: false, message: expect.stringContaining("still loading") });
    } finally { opensInMs = 0; }
    expect(Date.now() - began).toBeLessThan(ANSWER_WAIT_MS);
  });

  it("runs a search in the window and tells what it found, or why it could not", async () => {
    desktop();
    expect(await did("search", "what does a widget cost")).toBe('Prime Radiant shows the search for "what does a widget cost": 1 result, "Widget pricing" (concepts/widget-pricing.md).');
    expect(screen.getByTestId("prime-radiant-home-q")).toHaveValue("what does a widget cost");
    expect(screen.getByTestId("prime-radiant-search-hit")).toBeInTheDocument();
    expect((await look()).search).toEqual({ words: "what does a widget cost", results: [{ title: "Widget pricing", path: "concepts/widget-pricing.md" }] });
    shardEnabled = false;
    expect(await did("search", "holidays")).toContain("Memory Shard, which does the searching, is switched off");
    expect(await did("search")).toBe("Prime Radiant shows the Search tab.");
    expect(screen.queryByTestId("prime-radiant-search")).toBeNull();
  });

  it("filters the list of pages, and refuses a domain there is none of", async () => {
    desktop();
    expect(await did("filter", "domain=Acme support, holidays")).toBe("Prime Radiant shows the Pages tab: 2 pages with words=holidays, domain=acme-support.");
    expect(screen.getAllByTestId("prime-radiant-page-row")).toHaveLength(2);
    expect(await refused("filter", "domain=marketing")).toMatchObject({ code: "bad_request", message: expect.stringContaining("acme-sales and acme-support") });
    expect(await did("filter")).toBe("Prime Radiant shows the Pages tab: 6 pages.");
    expect(await did("refresh")).toMatch(/^The window is reading the wiki again/);
  });

  it("does not give the list before as the one of a filter that could not be read", async () => {
    desktop();
    expect(await did("filter", "domain=acme-sales")).toContain("3 pages");
    slow = (url) => (url.includes("domain=acme-support") ? Promise.reject(new Error("offline")) : undefined);
    expect(await refused("filter", "domain=acme-support")).toMatchObject({ code: "not_possible", message: expect.stringContaining("could not be read") });
    expect((await look()).list).toEqual({ filter: "domain=acme-support", not_read: true });
    expect(await did("open_tab", "browse")).toBe("Prime Radiant shows the Pages tab: the list could not be read.");
  });
});

it("does not take the list of the filters before for that of the new ones, however late it comes", async () => {
  let arrives = () => {};
  slow = (url) => (url.includes("domain=") ? undefined : new Promise((resolve) => { arrives = resolve; }));
  const seen: unknown[] = [];
  const { result } = renderHook(() => {
    const pages = usePages(0, true);
    seen.push([pages.filters.domain, pages.answered, pages.list?.total]);
    return pages;
  });
  await waitFor(() => expect(asked).toHaveLength(1));
  // Outside act(): the late answer comes before React has drawn the change.
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    arrives();
    result.current.set({ domain: "acme-support" });
    await vi.waitFor(() => expect(result.current.answered).toBe(true));
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = true;
  }
  expect(seen).toContainEqual(["acme-support", true, 3]);
  expect(seen).toContainEqual(["acme-support", false, PAGES.length]);
  expect(seen).not.toContainEqual(["acme-support", true, PAGES.length]);
});

it("writes nothing to the wiki, whatever is asked", async () => {
  desktop();
  for (const action of RADIANT_ACTIONS) await send({ action, target: action === "open_tab" ? "map" : "Support hours" });
  expect(asked.filter((one) => one.method !== "GET" && one.url.includes("prime-radiant"))).toEqual([]);
});
