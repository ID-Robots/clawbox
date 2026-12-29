/**
 * TASK-3160: the Store app (src/components/AppStore.tsx) on the newer portal
 * API — skills and plugins, validated by default with a "Show all" switch,
 * the portal's download order, cursor paging and plugin installs by package —
 * and still whole on the older API, which ignores every new parameter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@/tests/helpers/test-utils";
import AppStore from "@/components/AppStore";

const SKILL = { name: "Self Improving", slug: "self-improving-agent", summary: "Learns.", category: "ai-automation", rating: 0, installs: "18,559", kind: "skill", downloads: 497245, ref: "@pskoett/self-improving-agent" };
const PLUGIN = { name: "WhatsApp", slug: "openclaw-whatsapp-plugin", summary: "WhatsApp channel.", category: "social-media", rating: 0, installs: "1,219", kind: "plugin", downloads: 220503, ref: "@openclaw/whatsapp", validated: true };
const LATER = { name: "Matrix", slug: "openclaw-matrix", summary: "Matrix channel.", category: "social-media", rating: 0, installs: "9", kind: "plugin", downloads: 58088, ref: "@openclaw/matrix" };
// The older portal: no kind, no downloads, no paging, a rating.
const OLD_SKILL = { name: "Weather Deck", slug: "weather-deck", summary: "Forecast cards.", category: "Utilities", rating: 4.5, installs: "2800+" };

let answer: (url: URL) => unknown;
let installAnswer: unknown;
const lists: URL[] = [];
const posts: unknown[] = [];

function jsonResponse(body: unknown, status = 200) {
  return Promise.resolve({ ok: status < 300, status, json: () => Promise.resolve(body) } as unknown as Response);
}

beforeEach(() => {
  lists.length = 0;
  posts.length = 0;
  answer = (u) => ({ total: 2, categories: [], apps: [SKILL, PLUGIN], nextCursor: null, kind: u.searchParams.get("kind") });
  installAnswer = { ok: true, appId: "openclaw-whatsapp-plugin", kind: "plugin" };
  // The sentinel is always in view: a next page is asked for as soon as there is one.
  vi.stubGlobal("IntersectionObserver", class {
    constructor(private cb: IntersectionObserverCallback) {}
    observe() { this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver); }
    unobserve() {}
    disconnect() {}
  });
  vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/setup-api/apps/install")) {
      posts.push(JSON.parse(String(init?.body)));
      return jsonResponse(installAnswer);
    }
    if (url.startsWith("/setup-api/apps/store?slug=")) return jsonResponse({}, 404);
    if (url.startsWith("/setup-api/apps/store")) {
      const u = new URL(url, "http://box");
      lists.push(u);
      return jsonResponse(answer(u));
    }
    return jsonResponse({});
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const store = () => render(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
const cardOf = async (name: string) => (await screen.findByText(name)).closest("[data-app-card]") as HTMLElement;
/** Kind, order and "show all" are behind one button. */
const openFilter = () => fireEvent.click(screen.getByRole("button", { expanded: false, name: "st.filter" }));
const kindKey = (name: string) => { if (!screen.queryByRole("group", { name: "Kind" })) openFilter(); return within(screen.getByRole("group", { name: "Kind" })).getByRole("button", { name }); };
const goInstalled = () => fireEvent.click(screen.getByTestId("app-store-nav-Installed"));

describe("the Store on the newer portal API", () => {
  it("asks for skills and plugins, validated, in download order, and says what each is", async () => {
    store();
    await screen.findByText("WhatsApp");
    expect(Object.fromEntries(lists[0].searchParams)).toMatchObject({ kind: "all", scope: "validated", sort: "downloads" });
    expect(lists[0].searchParams.has("cursor")).toBe(false);
    // What each of them is, is said once: on the question before an install.
    fireEvent.click(within(await cardOf("WhatsApp")).getByRole("button", { name: "store.install" }));
    expect(within(await screen.findByRole("dialog")).getByText("st.what.plugin")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "cancel" }));
    fireEvent.click(within(await cardOf("Self Improving")).getByRole("button", { name: "store.install" }));
    expect(within(await screen.findByRole("dialog")).getByText("st.what.skill")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "cancel" }));
    // No rating sort, no stars: ClawHub has no ratings.
    openFilter();
    expect(screen.queryByText("★")).toBeNull();
    expect(screen.queryByRole("button", { name: "store.sortRating" })).toBeNull();
    expect(screen.getByRole("button", { name: "store.sortPopular" })).toHaveAttribute("aria-pressed", "true");
  });

  it("shows the real download count and marks a plugin", async () => {
    store();
    const card = await cardOf("WhatsApp");
    expect(within(card).getByLabelText("220,503 downloads")).toHaveTextContent("220.5K");
    expect(within(card).getByText(/^Plugin · /)).toBeInTheDocument();
    expect(within(await cardOf("Self Improving")).queryByText(/^Plugin · /)).toBeNull();
  });

  it("filters by kind, and Show all asks for everything with a note that it is not checked", async () => {
    store();
    await screen.findByText("WhatsApp");
    expect(screen.getByText("Powered by ClawHub — 2 skills and plugins")).toBeInTheDocument();
    fireEvent.click(kindKey("Plugins"));
    await waitFor(() => expect(lists.at(-1)?.searchParams.get("kind")).toBe("plugin"));
    expect(await screen.findByText("Powered by ClawHub — 2 plugins")).toBeInTheDocument();
    expect(screen.queryByText(/nobody has checked/)).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Show all" }));
    await waitFor(() => expect(lists.at(-1)?.searchParams.get("scope")).toBe("all"));
    expect(lists.at(-1)?.searchParams.get("kind")).toBe("plugin");
    expect(screen.getByText(/nobody has checked/)).toBeInTheDocument();
  });

  it("pages with nextCursor, keeping the query", async () => {
    answer = (u) => u.searchParams.get("cursor") === "200"
      ? { total: 3, categories: [], apps: [LATER], nextCursor: null }
      : { total: 3, categories: [{ id: "social-media", name: "Social Media", count: 2 }], apps: [SKILL, PLUGIN], nextCursor: "200" };
    store();
    expect(await screen.findByText("Matrix")).toBeInTheDocument();
    const page = lists.find((u) => u.searchParams.get("cursor") === "200")!;
    expect(Object.fromEntries(page.searchParams)).toMatchObject({ kind: "all", scope: "validated", sort: "downloads", limit: "200" });
    // The end of the list: no third request, and no per-category sweep.
    await waitFor(() => expect(lists).toHaveLength(2));
    expect(lists.some((u) => u.searchParams.has("category"))).toBe(false);
  });

  it("keeps the cursor when a page fails, so scrolling back asks for it again", async () => {
    let failed = false;
    answer = (u) => {
      if (u.searchParams.get("cursor") === "200") {
        if (!failed) { failed = true; throw new Error("network down"); }
        return { total: 3, categories: [], apps: [LATER], nextCursor: null };
      }
      return { total: 3, categories: [], apps: [SKILL, PLUGIN], nextCursor: "200" };
    };
    store();
    await waitFor(() => expect(lists.filter((u) => u.searchParams.get("cursor") === "200")).toHaveLength(1));
    expect(screen.queryByText("Matrix")).toBeNull();
    // The grid remounts (a detail view and back): the observer is attached again and asks again.
    fireEvent.click(await screen.findByText("WhatsApp"));
    fireEvent.click(await screen.findByRole("button", { name: "store.back" }));
    expect(await screen.findByText("Matrix")).toBeInTheDocument();
  });

  it("installs a plugin by its package", async () => {
    store();
    fireEvent.click(within(await cardOf("WhatsApp")).getByRole("button", { name: "store.install" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/This plugin is code that runs inside OpenClaw/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Install plugin" }));
    await waitFor(() => expect(posts).toEqual([{ appId: "openclaw-whatsapp-plugin", kind: "plugin", ref: "@openclaw/whatsapp" }]));
  });

  it("keeps a plugin OpenClaw left switched off on the desktop, and says how to turn it on instead of Installed", async () => {
    const detail = "Installed, but OpenClaw left it switched off; it may need a setting first. Turn it on from the Terminal: openclaw plugins enable whatsapp";
    installAnswer = { ok: true, appId: "openclaw-whatsapp-plugin", kind: "plugin", enabled: false, detail };
    const onInstall = vi.fn();
    const onUninstall = vi.fn();
    const view = render(<AppStore installedAppIds={[]} onInstall={onInstall} onUninstall={onUninstall} />);
    const card = await cardOf("WhatsApp");
    fireEvent.click(within(card).getByRole("button", { name: "store.install" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install plugin" }));
    expect(await within(card).findByText(detail)).toBeInTheDocument();
    expect(onInstall).toHaveBeenCalledWith(expect.objectContaining({ id: "openclaw-whatsapp-plugin" }));
    expect(within(card).queryByText("store.installed")).toBeNull();
    // On the desktop it is now installed: the detail view says it is off, not
    // Installed, and Uninstall stays one click away.
    view.rerender(<AppStore installedAppIds={["openclaw-whatsapp-plugin"]} onInstall={onInstall} onUninstall={onUninstall} />);
    fireEvent.click(within(card).getByRole("button", { name: "WhatsApp" }));
    expect(await screen.findByText(detail)).toBeInTheDocument();
    expect(within(document.querySelector<HTMLElement>(".k-main")!).queryByText("store.installed")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "store.uninstall" }));
    expect(onUninstall).toHaveBeenCalledWith("openclaw-whatsapp-plugin");
  });

  describe("keeps the switched-off state until the uninstall succeeds", () => {
    const detail = "Installed, but OpenClaw left it switched off; it may need a setting first. Turn it on from the Terminal: openclaw plugins enable whatsapp";
    const switchedOff = async (onUninstall: (id: string) => void) => {
      installAnswer = { ok: true, appId: "openclaw-whatsapp-plugin", kind: "plugin", enabled: false, detail };
      const view = render(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={onUninstall} />);
      const card = await cardOf("WhatsApp");
      fireEvent.click(within(card).getByRole("button", { name: "store.install" }));
      fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install plugin" }));
      await within(card).findByText(detail);
      view.rerender(<AppStore installedAppIds={["openclaw-whatsapp-plugin"]} onInstall={vi.fn()} onUninstall={onUninstall} />);
      return { view, card };
    };

    it("when the owner cancels the confirmation", async () => {
      // Cancel in the desktop's dialog: the app stays in installedAppIds.
      const { card } = await switchedOff(vi.fn());
      fireEvent.click(within(card).getByRole("button", { name: "store.uninstall" }));
      expect(within(card).getByText(detail)).toBeInTheDocument();
      fireEvent.click(within(card).getByRole("button", { name: "WhatsApp" }));
      expect(await screen.findByText(detail)).toBeInTheDocument();
      expect(within(document.querySelector<HTMLElement>(".k-main")!).queryByText("store.installed")).toBeNull();
    });

    it("when the uninstall fails, and drops it once the plugin is gone", async () => {
      const onUninstall = vi.fn();
      const { view, card } = await switchedOff(onUninstall);
      fireEvent.click(within(card).getByRole("button", { name: "store.uninstall" }));
      // A failed uninstall re-renders the desktop with the app still installed.
      view.rerender(<AppStore installedAppIds={["openclaw-whatsapp-plugin"]} onInstall={vi.fn()} onUninstall={onUninstall} />);
      expect(within(card).getByText(detail)).toBeInTheDocument();
      expect(within(card).getByRole("button", { name: "store.uninstall" })).toBeInTheDocument();
      // One that succeeded takes it off the desktop: the instruction goes with it.
      view.rerender(<AppStore installedAppIds={[]} onInstall={vi.fn()} onUninstall={onUninstall} />);
      await waitFor(() => expect(within(card).queryByText(detail)).toBeNull());
      expect(within(card).getByRole("button", { name: "store.install" })).toBeInTheDocument();
    });

    it("when a failed attempt's timer runs out after a retry left it switched off", async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        installAnswer = { ok: false, error: "Gateway busy", retryable: true };
        store();
        const card = await cardOf("WhatsApp");
        fireEvent.click(within(card).getByRole("button", { name: "store.install" }));
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install plugin" }));
        fireEvent.click(await within(card).findByRole("button", { name: "store.retry" }));
        installAnswer = { ok: true, appId: "openclaw-whatsapp-plugin", kind: "plugin", enabled: false, detail };
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Install plugin" }));
        await within(card).findByText(detail);
        // The failed attempt cleared its error after 6 s.
        await act(async () => { vi.advanceTimersByTime(12_000); });
        expect(within(card).getByText(detail)).toBeInTheDocument();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("goes back to the download order when Popular follows Name, a record with no count keeping its place", async () => {
    answer = () => ({ total: 3, categories: [], apps: [PLUGIN, OLD_SKILL, LATER], nextCursor: null });
    const { container } = store();
    await screen.findByText("Matrix");
    const order = () => [...container.querySelectorAll<HTMLElement>("[data-app-open]")].map((node) => node.dataset.appOpen);
    const popular = ["openclaw-whatsapp-plugin", "weather-deck", "openclaw-matrix"];
    expect(order()).toEqual(popular);
    openFilter();
    fireEvent.click(within(screen.getByRole("group", { name: "store.sort" })).getByRole("button", { name: "store.sortName" }));
    expect(order()).toEqual(["openclaw-matrix", "weather-deck", "openclaw-whatsapp-plugin"]);
    fireEvent.click(screen.getByRole("button", { name: "store.sortPopular" }));
    expect(order()).toEqual(popular);
  });

  it("says nothing matched when the kind filter hides every installed Store app, and keeps the not-from-the-store text for the rest", async () => {
    const view = render(<AppStore installedAppIds={["self-improving-agent"]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    await screen.findByText("WhatsApp");
    goInstalled();
    expect(await screen.findByText("Self Improving")).toBeInTheDocument();
    fireEvent.click(kindKey("Plugins"));
    expect(await screen.findByTestId("store-empty-state")).toHaveTextContent("store.noAppsFound");
    // An installed id the Store has no listing for.
    view.rerender(<AppStore installedAppIds={["my-local-app"]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    await waitFor(() => expect(screen.getByTestId("store-empty-state")).toHaveTextContent(/did not come from the store/));
  });

  it("applies the kind filter to the Installed view", async () => {
    render(<AppStore installedAppIds={["openclaw-whatsapp-plugin", "self-improving-agent"]} onInstall={vi.fn()} onUninstall={vi.fn()} />);
    await screen.findByText("WhatsApp");
    goInstalled();
    expect(await screen.findByText("Self Improving")).toBeInTheDocument();
    fireEvent.click(kindKey("Plugins"));
    await waitFor(() => expect(screen.queryByText("Self Improving")).toBeNull());
    expect(screen.getByText("WhatsApp")).toBeInTheDocument();
    fireEvent.click(kindKey("Skills"));
    await waitFor(() => expect(screen.queryByText("WhatsApp")).toBeNull());
    expect(screen.getByText("Self Improving")).toBeInTheDocument();
  });
});

describe("the Store on the older portal API", () => {
  beforeEach(() => {
    answer = (u) => ({ total: 1, categories: [{ id: "Utilities", name: "Utilities", count: 1 }], apps: u.searchParams.has("category") ? [] : [OLD_SKILL] });
  });

  it("renders an item without kind as a skill, with its install label and no stars, and still sweeps categories", async () => {
    store();
    const card = await cardOf("Weather Deck");
    expect(within(card).getByText("2800+")).toBeInTheDocument();
    expect(within(card).queryByText(/^Plugin · /)).toBeNull();
    expect(screen.queryByText("★")).toBeNull();
    // No nextCursor in the answer: the old per-category sweep pages instead.
    await waitFor(() => expect(lists.some((u) => u.searchParams.get("category") === "Utilities")).toBe(true));
    fireEvent.click(within(card).getByRole("button", { name: "store.install" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "store.installAnyway" }));
    await waitFor(() => expect(posts).toEqual([{ appId: "weather-deck" }]));
  });

  it("keeps the Plugins filter honest when the portal ignores `kind`", async () => {
    store();
    await screen.findByText("Weather Deck");
    fireEvent.click(kindKey("Plugins"));
    expect(await screen.findByTestId("store-empty-state")).toHaveTextContent("store.noAppsFound");
    expect(screen.queryByText("Weather Deck")).toBeNull();
    // Its count is its skills catalogue: not shown over the Plugins view.
    expect(screen.queryByText(/^Powered by ClawHub/)).toBeNull();
    expect(screen.queryByText("store.poweredBy")).toBeNull();
    expect(screen.getByText("store.poweredByNoCount")).toBeInTheDocument();
    // The Skills view keeps it.
    fireEvent.click(kindKey("Skills"));
    expect(await screen.findByText("store.poweredBy")).toBeInTheDocument();
  });
});
