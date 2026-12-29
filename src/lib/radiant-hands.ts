/**
 * The assistant's hands inside the Prime Radiant window (TASK-4107): the page
 * end of `prime_radiant_window` and `prime_radiant_window_look`.
 *
 * As in desktop-hands.ts, which brings the window up and loads this when it is
 * first asked for: nothing here has a way of its own to do a thing. The window
 * hands out the functions its buttons and the mouse call (radiant-window.ts);
 * a command calls them, waits until the change is drawn, and answers from what
 * the window then shows. Names that fit several pages move nothing.
 *
 * Nothing here writes to the wiki. Titles are other people's words: one line,
 * bounded, in quotes.
 */

import { NO_FILTERS, type Filters } from "@/components/prime-radiant/use-pages";
import type { MapHands } from "@/components/prime-radiant-map/use-map";
import { summaries, summaryKey } from "@/components/prime-radiant-map/model";
import { PAGE_TYPES } from "@/components/prime-radiant-ui";
import { RADIANT_TABS, type DesktopCommand, type RadiantLook, type RadiantMapLook, type RadiantPage, type RadiantTab } from "@/lib/desktop-command";
import { listed, Refusal, title, until, windowElement } from "@/lib/desktop-hands";
import { radiantView, type RadiantView } from "@/lib/radiant-window";
import { unsavedIn } from "@/lib/unsaved-work";

/** All that one command waits for, the window's coming up included: the box gives the page 9 s (ANSWER_WAIT_MS in desktop-line.ts). */
const PATIENCE_MS = 7_000;
/** A flight over the map takes 0.65 s, and the whole graph about as long to come into view (view.ts). */
const FLIGHT_MS = 1_500;
/** The layout of a new map: most stand still well within it. */
const LAYOUT_MS = 3_000;
const ZOOM_STEP = 1.6;
/** What a drag of so many pixels would do: about 45 degrees round, 30 up or down. */
const TURN = { side: 130, tilt: 90 };
/** A quarter of the picture. */
const MOVE = 0.25;
const SIDES: Readonly<Record<string, readonly [number, number]>> = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };
/** So many names in a sentence, a list to choose from, and what a look tells of a list. */
const SAID = 8, CHOICES = 12, SEEN = 20;
const NOTICES: Readonly<Record<string, string>> = {
  unavailable: "searching inside pages is not on this ClawBox yet",
  shardOff: "Memory Shard, which does the searching, is switched off",
  indexing: "the pages are still being indexed, so some are missing",
  noResults: "nothing was found",
};

const TABS = Object.keys(RADIANT_TABS) as RadiantTab[];
/** For comparing names: small letters and digits, one space between words. The signs a word ends in stay, "C++" is not "C#". */
const plain = (text: string) => (text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+(?:[+#]+(?![\p{L}\p{N}+#]))?/gu) ?? []).join(" ");
const named = (page: RadiantPage) => `"${title(page.title)}" (${page.path})`;
const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
/** The first few by name, and how many more. */
const some = (names: string[], most = SAID) => listed(names.length > most ? [...names.slice(0, most), `${names.length - most} more`] : names);

export function tabNamed(said: string | undefined): RadiantTab {
  const words = plain(said ?? "").replace(/^the /, "").replace(/ (tab|page)$/, "");
  const tab = TABS.find((id) => id === words || plain(RADIANT_TABS[id]) === words);
  if (tab) return tab;
  const all = TABS.map((id) => (plain(RADIANT_TABS[id]) === id ? id : `${id} (${RADIANT_TABS[id]})`));
  throw new Refusal("bad_request", `${said ? `Prime Radiant has no tab "${title(said)}".` : "Say which tab."} Its tabs are ${listed(all)}.`);
}

function sideNamed(said: string | undefined): readonly [number, number] {
  const side = said?.trim().toLowerCase() ?? "";
  if (Object.hasOwn(SIDES, side)) return SIDES[side];
  throw new Refusal("bad_request", "Say which way: left, right, up or down.");
}

function densitySaid(said: string | undefined): number {
  const value = /^(\d{1,3})\s*%?$/.exec(said?.trim() ?? "")?.[1];
  if (value === undefined || Number(value) > 100) throw new Refusal("bad_request", "Say how much of the map shows, from 0 (the best connected pages only) to 100 (every page).");
  return Number(value);
}

/**
 * The place in `pages` of the one meant, -1 when there is none: the page of
 * that path, else what fits best, and of that there must be one only. Best is
 * the title as it was said, then the title without its punctuation, then a page
 * with all the words. A file named just so is one that fits, beside any title.
 */
function pick(said: string, pages: readonly RadiantPage[]): number {
  const path = said.trim();
  const at = path.endsWith(".md") ? pages.findIndex((page) => page.path === path) : -1;
  // To its last letter: `title` cuts a long one short for an answer.
  const written = (text: string) => text.normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();
  const words = plain(said);
  if (at >= 0 || !path) return at;
  const fits: ((page: RadiantPage) => boolean)[] = [(page) => page.path === `${path}.md` || written(page.title) === written(path)];
  if (words) {
    fits.push((page) => plain(page.title) === words);
    fits.push((page) => { const text = plain(`${page.title} ${page.path}`); return words.split(" ").every((word) => text.includes(word)); });
  }
  const file = (page: RadiantPage) => written(page.path.replace(/^.*\/|\.md$/g, "")) === written(path);
  for (const fit of fits) {
    const found = pages.some(fit) ? pages.flatMap((page, i) => (fit(page) || file(page) ? [i] : [])) : [];
    if (found.length > 1) throw new Refusal("which_one", `${found.length} pages fit "${title(said)}", so nothing was changed: ${some(found.map((i) => named(pages[i])), CHOICES)}.`);
    if (found.length === 1) return found[0];
  }
  return bare(words) === words ? -1 : pick(bare(words), pages);
}

/** "The pricing page", as it is said. */
const bare = (words: string) => words.replace(/^the /, "").replace(/ page$/, "");

/** The window's own functions, one command long. */
class Radiant {
  constructor(readonly id: string, private readonly end: number) {}

  get view(): RadiantView {
    const view = radiantView(this.id);
    if (!view) throw new Refusal("not_possible", "The Prime Radiant window is not on the screen any more.");
    return view;
  }

  get map(): MapHands {
    const map = this.view.map();
    if (!map) throw new Refusal("not_possible", "Prime Radiant does not show the map any more.");
    return map;
  }

  private get left(): number {
    return Math.max(0, this.end - Date.now());
  }

  wait(check: () => boolean, most = Infinity): Promise<boolean> {
    return until(check, Math.min(most, this.left));
  }

  shown(testId: string): HTMLElement | null {
    return windowElement(this.id)?.querySelector<HTMLElement>(`[data-testid="${testId}"]`) ?? null;
  }

  /** The window has read the wiki. */
  async ready(): Promise<void> {
    await this.wait(() => (radiantView(this.id)?.state ?? "loading") !== "loading");
    const state = radiantView(this.id)?.state;
    if (state === "failed") throw new Refusal("not_possible", "Prime Radiant is open, and could not read the wiki: the window says why, with a button to try again.");
    if (state !== "ready") throw new Refusal("not_possible", "Prime Radiant is open and still loading. Ask again in a moment.");
  }

  /** From the list of tabs, all that a small window shows then, to the tab. */
  async leaveList(): Promise<void> {
    if (!atList(this.id)) return;
    this.view.leaveList();
    await this.wait(() => !atList(this.id));
  }

  /** Words the user typed on this page go when another one comes. Settings keeps its own. */
  private async mayLeave(): Promise<void> {
    const { tab, page } = this.view;
    if (tab === "settings" && !page) return;
    const holds = await unsavedIn(windowElement(this.id));
    if (holds === "text" || holds === "unseen") {
      throw new Refusal("unsaved", `The ${RADIANT_TABS[tab]} tab may hold text that is not saved, so it stays on the screen. The user saves it, or changes the tab themselves.`);
    }
  }

  async toTab(tab: RadiantTab): Promise<void> {
    const there = () => this.view.tab === tab && !this.view.page;
    if (there()) return;
    await this.mayLeave();
    this.view.showTab(tab);
    if (!await this.wait(there)) throw new Refusal("not_possible", `Prime Radiant did not show the ${RADIANT_TABS[tab]} tab.`);
  }

  /** The Map on screen, with every page in a place. */
  async toMap(): Promise<void> {
    await this.toTab("map");
    await this.wait(() => mapState(this.view) !== "loading");
    const state = mapState(this.view);
    if (state === "loading") throw new Refusal("not_possible", "Prime Radiant shows the Map tab, and the map is still being drawn. Ask again in a moment.");
    if (state !== "ready") throw new Refusal("not_possible", `Prime Radiant shows the Map tab, and there is no map to work: ${state === "empty" ? "the wiki has no pages yet" : state === "not read" ? "it could not be read" : "this browser draws none and lists the pages instead"}.`);
  }

  /** Every page has its place and the camera has arrived: what is done to it from here on stays done. */
  async still(): Promise<void> {
    await this.wait(() => this.map.settled, LAYOUT_MS);
    await this.wait(() => !this.map.flying(), FLIGHT_MS);
  }

  /** As with the mouse, a hand on the camera stops the slow turn: the window says so a moment later. A flat map has none. */
  stopped(): Promise<boolean> {
    return this.wait(() => this.map.mode !== "webgl" || !this.map.spin);
  }

  async toPage(path: string): Promise<void> {
    const now = this.view.page;
    if (now?.path !== path || now.history) {
      await this.mayLeave();
      this.view.openPage(path);
    }
    const body = () => this.shown("prime-radiant-page-body") !== null;
    const unread = () => !body() && !!this.shown("prime-radiant-page")?.querySelector("[role=alert]");
    const read = await this.wait(() => this.view.page?.path === path && !this.view.page.history && (body() || unread()));
    if (this.view.page?.path !== path) throw new Refusal("not_possible", "Prime Radiant did not open that page.");
    if (unread()) throw new Refusal("not_possible", `Prime Radiant opened ${named(this.view.page)}, and the page could not be read.`);
    if (!read) throw new Refusal("not_possible", `Prime Radiant opened ${named(this.view.page)}, and the page is still loading. Ask again in a moment.`);
  }

  /** The path of the page meant, whichever tab is on screen. */
  async pathOf(said: string): Promise<string> {
    const signal = AbortSignal.timeout(this.left);
    // The box looks for the words as they are written; one long word of them finds the pages written otherwise.
    const longest = bare(plain(said)).split(" ").sort((a, b) => b.length - a.length)[0];
    const asks = [...new Set([said.trim(), longest].filter(Boolean))];
    const lists = await Promise.all(asks.map((words) => this.view.find(words, signal))).catch((err: unknown) => {
      throw signal.aborted ? new Refusal("not_possible", "The wiki did not say in time which pages it has, so nothing was opened. Ask again in a moment.") : err;
    });
    const pages = [...new Map(lists.flat().map((page) => [page.path, page])).values()];
    const path = pages[pick(said, pages)]?.path;
    if (!path) throw new Refusal("not_found", `No page of the wiki is called "${title(said)}".`);
    return path;
  }
}

// ── What it shows ──────────────────────────────────────────────────────────

/** A small window draws its list or its page (`Frame` in components/kit): this one has no page on it. */
const atList = (id: string) => windowElement(id)?.querySelector(".k-main") === null;

function mapState(view: RadiantView): RadiantMapLook["state"] {
  const map = view.map();
  if (!map?.model) return map?.error ? "not read" : "loading";
  if (map.model.n === 0) return "empty";
  if (map.mode === "none") return "a list of pages: this browser draws no map";
  return map.placed() ? "ready" : "loading";
}

/** What the last search found, off the screen; null while it is still looking. */
function found(id: string): { results: RadiantPage[]; says?: string } | null {
  const part = (name: string) => windowElement(id)?.querySelector<HTMLElement>(`[data-testid="prime-radiant-search-${name}"]`) ?? null;
  const list = part("results"), notice = part("notice"), error = part("error");
  if (!list && !notice && !error) return null;
  const says = notice ? NOTICES[notice.dataset.notice ?? ""] : error ? "the search failed" : undefined;
  return {
    results: [...(list?.querySelectorAll<HTMLElement>("[data-path]") ?? [])].map((hit) => ({ title: title(hit.dataset.title ?? ""), path: hit.dataset.path ?? "" })),
    ...(says ? { says } : {}),
  };
}

function filterSaid({ q, domain, type, verified }: Filters): string {
  return [q && `words=${title(q)}`, domain && `domain=${title(domain)}`, type && `type=${type}`, verified && `verified=${verified === "true" ? "yes" : "no"}`].filter(Boolean).join(", ");
}

const domainName = (name: string) => (name === "" ? "no domain" : name);

function lookAtMap(view: RadiantView): RadiantMapLook {
  const state = mapState(view);
  const map = view.map();
  const model = map?.model;
  if (!map || !model || state !== "ready") return { state };
  const page = (i: number): RadiantPage => ({ title: title(model.titles[i]), path: model.ids[i] });
  const domain = (k: number) => title(domainName(model.domains[k]));
  const i = map.selected;
  const near = i === null ? [] : [...new Set(model.adj.subarray(model.offsets[i], model.offsets[i + 1]))].sort((a, b) => model.degree[b] - model.degree[a] || a - b);
  const about = i === null ? null : summaries.get(summaryKey(model.revision, model.ids[i]));
  const insights = map.insightsOpen ? map.analysis?.insights : null;
  const first = (nodes: readonly number[]) => nodes.slice(0, SAID).map((node) => title(model.titles[node]));
  return {
    state,
    ...(map.settled ? {} : { arranging: true as const }),
    pages: model.n,
    shown: map.edges?.pages ?? model.n,
    selected: i === null ? null : {
      ...page(i),
      domain: domain(model.domainOf[i]),
      connections: model.degree[i],
      ...(about ? { about: about.replace(/\s+/g, " ").slice(0, 300) } : {}),
      neighbours: near.slice(0, SEEN).map(page),
      ...(near.length > SEEN ? { more_neighbours: near.length - SEEN } : {}),
    },
    zoom_percent: Math.round((map.nearness() ?? 1) * 100),
    animation: map.mode !== "webgl" ? "none: the map is flat here" : map.spin ? "on" : "off",
    domains: model.domains.slice(0, SEEN).map((_, k) => ({ name: domain(k), pages: model.domainSize[k] })),
    ...(model.domains.length > SEEN ? { more_domains: model.domains.length - SEEN } : {}),
    hidden_domains: [...map.hidden].slice(0, SEEN).map(domain),
    ...(map.hidden.size > SEEN ? { more_hidden_domains: map.hidden.size - SEEN } : {}),
    colours: map.colourMode,
    density: map.density,
    legend_open: map.legendOpen,
    insights_open: !!insights,
    ...(insights ? { insights: { orphans: first(insights.orphans), hubs: first(insights.hubs), bridges: first(insights.bridges) } } : {}),
    focus_mode: view.mapFocus,
    ...(map.matches ? { find: { words: title(map.query), pages: map.matches.length } } : {}),
    names_on_screen: map.named().slice(0, SEEN).map((node) => title(model.titles[node])),
  };
}

/** What `prime_radiant_window_look` tells of the window of that id. */
export function lookInRadiant(id: string): Omit<RadiantLook, "window"> {
  const view = radiantView(id);
  if (!view) return {};
  if (view.state !== "ready") return { wiki: view.state === "failed" ? "not read" : "loading" };
  if (atList(id)) return { list_of_tabs: true };
  const { tab, page } = view;
  if (page) return { tab, page: { title: title(page.title), path: page.path, ...(page.history ? { history: true as const } : {}) } };
  if (tab === "map") return { tab, map: lookAtMap(view) };
  if (tab === "home" && view.asked.searched) return { tab, search: { words: title(view.asked.searched.q), ...found(id) } };
  if (tab === "browse") {
    const filter = filterSaid(view.pages.filters);
    const { pages } = view;
    const { list } = pages;
    return { tab, list: { ...(filter ? { filter } : {}), ...(list && pages.listed ? { pages: list.total } : pages.answered ? { not_read: true as const } : {}) } };
  }
  return { tab };
}

/** The same in a sentence or two: every action ends with it. */
function says(id: string): string {
  const { tab = "home", page, map, search, list } = lookInRadiant(id);
  if (page) return `Prime Radiant shows ${page.history ? "the history of " : ""}the page ${named(page)}, opened from the ${RADIANT_TABS[tab]} tab.`;
  if (search) {
    const pages = search.results?.map((hit) => named(hit)) ?? [];
    return `Prime Radiant shows the search for "${search.words}": ${!search.results ? "it is still looking" : [...(search.says ? [search.says] : []), ...(pages.length ? [`${count(pages.length, "result")}, ${some(pages)}`] : [])].join("; ")}.`;
  }
  if (list) return `Prime Radiant shows the Pages tab: ${list.not_read ? "the list could not be read" : list.pages === undefined ? "the list is still loading" : `${count(list.pages, "page")}${list.filter ? ` with ${list.filter}` : ""}`}.`;
  if (!map) return `Prime Radiant shows the ${RADIANT_TABS[tab]} tab.`;
  if (map.state !== "ready") return `Prime Radiant shows the Map tab: ${map.state}.`;
  const { selected } = map;
  const near = selected?.neighbours.map((one) => `"${one.title}"`) ?? [];
  const all = near.length + (selected?.more_neighbours ?? 0);
  return [
    `Prime Radiant shows the Map: ${map.shown} of ${count(map.pages ?? 0, "page")}, zoom ${map.zoom_percent}%, the slow turn is ${map.animation}.`,
    selected ? `Selected: ${named(selected)}, ${all === 0 ? "with no neighbours" : `with ${count(all, "neighbour")}: ${listed(all > SAID ? [...near.slice(0, SAID), `${all - SAID} more`] : near)}`}.` : "No page is selected.",
    ...(map.find ? [`${count(map.find.pages, "page")} light up for "${map.find.words}".`] : []),
    ...(map.hidden_domains?.length ? [`Hidden domains: ${listed([...map.hidden_domains, ...(map.more_hidden_domains ? [`${map.more_hidden_domains} more`] : [])])}.`] : []),
    ...(map.legend_open ? ["The domain legend is open."] : []),
    ...(map.insights ? [`The insights are open: ${Object.entries(map.insights).map(([what, names]) => `${what} ${names.length ? listed(names.map((name) => `"${name}"`)) : "none"}`).join("; ")}.`] : []),
    ...(map.arranging ? ["The pages are still finding their places."] : []),
  ].join(" ");
}

// ── Doing ──────────────────────────────────────────────────────────────────

function filtersSaid(said: string | undefined, domains: readonly string[]): Filters {
  const filters = { ...NO_FILTERS };
  for (const part of (said ?? "").split(",").map((one) => one.trim()).filter(Boolean)) {
    const [, key = "words", value = part] = /^(domain|type|verified|words)\s*[=:]\s*(.+)$/i.exec(part) ?? [];
    const known = (names: readonly string[]) => {
      const name = names.find((one) => plain(one) === plain(value));
      if (!name) throw new Refusal("bad_request", `There is no ${key} "${title(value)}". There is ${some([...names], SEEN)}.`);
      return name;
    };
    if (/^domain$/i.test(key)) filters.domain = known(domains);
    else if (/^type$/i.test(key)) filters.type = known(PAGE_TYPES);
    else if (/^verified$/i.test(key)) filters.verified = known(["yes", "no"]) === "yes" ? "true" : "false";
    else filters.q = `${filters.q} ${value}`.trim();
  }
  return filters;
}

/** The domains meant, by name; every one of `from` for none and "all". */
function domainsNamed(said: string | undefined, from: readonly string[], all: readonly string[]): string[] {
  if (!said || /^(all|every)( domains?)?$/i.test(said.trim())) return [...from];
  const words = plain(said).replace(/ domain$/, "") || plain(said);
  const name = all.find((one) => plain(domainName(one)) === plain(said) || plain(one) === words);
  if (name === undefined) throw new Refusal("not_found", `The map has no domain "${title(said)}". It has ${some(all.map(domainName), SEEN)}.`);
  return [name];
}

/** `path`: the page meant, null when it is to be found on the map. */
async function selectOnMap(at: Radiant, said: string, path: string | null): Promise<void> {
  await at.toMap();
  const { model } = at.map;
  if (!model) return;
  const i = path === null ? pick(said, model.ids.map((id, n) => ({ path: id, title: model.titles[n] }))) : model.index.get(path) ?? -1;
  if (i < 0) throw new Refusal("not_found", `No page on the map is called "${title(said)}".${model.truncated ? ` The map draws the first ${model.n} pages only.` : ""}`);
  if (at.map.hidden.has(model.domainOf[i])) {
    throw new Refusal("not_possible", `${named({ title: model.titles[i], path: model.ids[i] })} is in the domain ${domainName(model.domains[model.domainOf[i]])}, which is hidden on the map, so nothing was selected. Show it with map_show_domain first.`);
  }
  await at.still();
  const now = at.map.model?.index.get(model.ids[i]);
  if (now === undefined) throw new Refusal("not_found", "That page has just left the wiki.");
  at.map.focusNode(now);
  if (!await at.wait(() => at.map.selected === now) || !await at.stopped()) throw new Refusal("not_possible", "The map did not select that page.");
  await at.wait(() => !at.map.flying(), FLIGHT_MS);
}

/** One action, from the window on screen to what it then shows. `show` brings the window up and gives its id. */
export async function actInRadiant({ action, target }: DesktopCommand, show: () => Promise<string>): Promise<string> {
  const need = (what: string) => { if (!target) throw new Refusal("bad_request", `Say ${what}.`); return target; };
  // What can be refused without the window is, before anything comes up.
  const tab = action === "open_tab" ? tabNamed(target) : null;
  const side = action === "map_turn" || action === "map_move" ? sideNamed(target) : null;
  const density = action === "map_density" ? densitySaid(target) : null;
  if (action === "open_page" || action === "map_select") need("which page, by its title or path");
  if (action === "map_hide_domain") need("which domain");
  if (action === "map_colour" && target !== "domain" && target !== "community") throw new Refusal("bad_request", "Say domain or community.");

  const end = Date.now() + PATIENCE_MS;
  const at = new Radiant(await show(), end);
  await at.ready();
  // Which page, before anything on the screen changes: a name that fits several leaves it as it is.
  const mapThere = at.view.tab === "map" && !at.view.page && !atList(at.id);
  const path = target && (action === "open_page" || action === "page_history" || (action === "map_select" && !mapThere)) ? await at.pathOf(target) : null;
  await at.leaveList();
  let first = "";
  /** A change React draws, on the map. */
  const onMap = async (change: () => void, drawn: () => boolean) => {
    if (!drawn()) change();
    if (!await at.wait(drawn)) throw new Refusal("not_possible", "The map did not take that.");
  };
  const camera = async (change: () => void) => {
    await at.toMap();
    await at.still();
    change();
    await at.stopped();
  };

  switch (action) {
    case "open_tab":
      await at.toTab(tab!);
      if (tab === "browse") await at.wait(() => at.view.pages.list !== null || at.view.pages.error !== null);
      break;
    case "open_page":
      await at.toPage(path!);
      break;
    case "page_history":
      if (path) await at.toPage(path);
      else if (!at.view.page) throw new Refusal("bad_request", "No page is open. Say whose history, by the page's title or path.");
      at.view.showHistory();
      if (!await at.wait(() => at.view.page?.history === true)) throw new Refusal("not_possible", "The page's history did not open.");
      break;
    case "go_back": {
      const was = at.view.page;
      if (!was) throw new Refusal("not_possible", `No page is open, so there is nothing to go back from. ${says(at.id)}`);
      at.view.back();
      if (!await at.wait(() => at.view.page?.path !== was.path || at.view.page.history !== was.history)) throw new Refusal("not_possible", "Prime Radiant did not go back.");
      break;
    }
    case "search": {
      await at.toTab("home");
      if (target && at.view.total === 0) throw new Refusal("not_possible", "The wiki has no pages yet, so there is nothing to search.");
      const n = (at.view.asked.searched?.n ?? 0) + 1;
      at.view.ask(target ? { text: target, searched: { q: target, n } } : { text: "", searched: null });
      await at.wait(() => (target ? at.view.asked.searched?.n === n && found(at.id) !== null : at.view.asked.searched === null));
      break;
    }
    case "filter": {
      const filters = filtersSaid(target, at.view.domains);
      await at.toTab("browse");
      const was = at.view.pages.filters;
      at.view.pages.set(filters);
      await at.wait(() => at.view.pages.filters !== was && at.view.pages.answered);
      if (at.view.pages.error) throw new Refusal("not_possible", "Prime Radiant shows the Pages tab, and the list could not be read.");
      break;
    }
    case "refresh":
      at.view.refresh();
      first = "The window is reading the wiki again, so this may still change.";
      break;
    case "map_select":
      await selectOnMap(at, target!, path);
      break;
    case "map_clear":
      await at.toMap();
      await onMap(() => at.map.clear(), () => at.map.selected === null);
      break;
    case "map_open_page": {
      await at.toMap();
      const { model, selected } = at.map;
      if (!model || selected === null) throw new Refusal("not_possible", "No page is selected on the map. Select one with map_select, or open a page by its title with open_page.");
      await at.toPage(model.ids[selected]);
      break;
    }
    case "map_find":
      await at.toMap();
      await onMap(() => at.map.setQuery(target ?? ""), () => at.map.query === (target ?? "") && at.map.needle === (target ?? "").trim().toLowerCase());
      break;
    case "map_zoom_in": await camera(() => at.map.zoomBy(1 / ZOOM_STEP)); break;
    case "map_zoom_out": await camera(() => at.map.zoomBy(ZOOM_STEP)); break;
    case "map_fit":
      await at.toMap();
      at.map.fit();
      break;
    case "map_turn":
      await at.toMap();
      if (at.map.mode !== "webgl") throw new Refusal("not_possible", "The map is drawn flat on this screen, so it does not turn. Move it with map_move.");
      await camera(() => at.map.turn(side![0] * TURN.side, side![1] * TURN.tilt));
      first = `The map turned ${target}.`;
      break;
    case "map_move":
      await camera(() => at.map.move(side![0] * MOVE, side![1] * MOVE));
      first = `The map moved ${target}.`;
      break;
    case "map_animation_start": case "map_animation_stop": {
      await at.toMap();
      if (at.map.mode !== "webgl") throw new Refusal("not_possible", "The map is drawn flat on this screen, so it has no turn to start or stop.");
      const on = action === "map_animation_start";
      await onMap(() => at.map.toggleSpin(), () => at.map.spin === on);
      break;
    }
    case "map_show_domain": case "map_hide_domain": {
      await at.toMap();
      const { model, hidden } = at.map;
      const on = action === "map_show_domain";
      const all = model?.domains ?? [];
      const names = domainsNamed(target, on ? all.filter((_, k) => hidden.has(k)) : all, all);
      await onMap(() => { for (const name of names) at.map.showDomain(name, on); }, () => names.every((name) => at.map.hidden.has(at.map.model?.domains.indexOf(name) ?? -1) !== on));
      break;
    }
    case "map_colour":
      await at.toMap();
      if (target === "community" && !at.map.analysis) throw new Refusal("not_possible", "The communities are still being worked out. Ask again in a moment.");
      await onMap(() => at.map.setColourMode(target as "domain" | "community"), () => at.map.colourMode === target);
      first = `The pages are coloured by ${target}.`;
      break;
    case "map_density":
      await at.toMap();
      await onMap(() => at.map.changeDensity(density!), () => at.map.density === density);
      break;
    case "map_legend_open": case "map_legend_close": case "map_insights_open": case "map_insights_close": {
      await at.toMap();
      const on = action.endsWith("open");
      const legend = action.startsWith("map_legend");
      if (!legend && on && !at.map.analysis) throw new Refusal("not_possible", "The insights are still being worked out. Ask again in a moment.");
      // Focus mode puts both away.
      if (on) at.view.setMapFocus(false);
      await onMap(() => (legend ? at.map.setLegendOpen(on) : at.map.setInsightsOpen(on)), () => (legend ? at.map.legendOpen : at.map.insightsOpen) === on);
      break;
    }
    case "map_focus_on": case "map_focus_off": {
      await at.toMap();
      const on = action === "map_focus_on";
      await onMap(() => at.view.setMapFocus(on), () => at.view.mapFocus === on);
      first = `Focus mode is ${on ? "on: the map fills the window" : "off"}.`;
      break;
    }
    default: throw new Refusal("bad_request", "That is not something the Prime Radiant window does.");
  }
  // The map is drawn anew when it comes back on screen: told once it is.
  if (at.view.tab === "map" && !at.view.page) await at.wait(() => mapState(at.view) !== "loading");
  return `${first} ${says(at.id)}`.trim();
}
