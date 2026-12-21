"use client";

import { useState, useEffect, useLayoutEffect, useCallback, useId, useRef, useMemo } from "react";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useT } from "@/lib/i18n";
import { useTr } from "@/lib/i18n-floor";
import { CATEGORY_COLORS, CLAWBOX_APP_SOURCE, DEFAULT_CATEGORY_COLOR, isClawboxListing, mergeStoreCategories } from "@/lib/store-categories";
import { clawhubSkillUrl } from "@/lib/clawhub-url";
import { categoryLabelFromKey } from "@/lib/hermes-skill-facets";
import { announceSkillChange } from "@/lib/skill-change-message";
import AgentRolesSection from "@/components/AgentRolesSection";

const STORE_API = "/setup-api/apps/store";
// The "Agent roles" tab (TASK-3711): like "Installed", a view of the box's own
// rather than a ClawHub category, so it never fetches the catalogue.
const AGENT_ROLES_TAB = "AgentRoles";
const STORE_ICONS_BASE = "https://clawbox.com/store/icons";
// Upstream `/api/store/apps` caps any single response at 200 apps. The newer
// portal pages with `nextCursor`; an older one has no paging at all, so on its
// "All" view we walk through each category (also capped at 200) to surface
// more of the catalogue as the user scrolls. Either way later pages are
// deduped by slug against what we already have.
const STORE_PAGE_LIMIT = 200;

// Brand orange from clawbox.com
const BRAND_ORANGE = "#fe6e00";
const BRAND_ORANGE_LIGHT = "#ff8b1a";

interface StoreApp {
  id: string;
  name: string;
  description: string;
  rating: number;
  color: string;
  category: string;
  iconUrl: string;
  developer?: string;
  installs?: string;
  version?: string;
  url?: string;
  tags?: string[];
  /** First-party app (ClawHub channel === "official"). The `verified` flag is
   *  true for every listing, so `channel` is the only meaningful trust signal. */
  official?: boolean;
  /** "clawbox" for a ClawBox app published from a box; absent for a ClawHub skill. */
  source?: typeof CLAWBOX_APP_SOURCE;
  /** A ClawBox app's kind, from its clawbox.json (server, webapp, site, tool). */
  kind?: string | null;
  /** What the desktop opens for a ClawBox app the install put there. */
  webappUrl?: string;
  launch?: "window";
  /** Real ClawHub downloads; absent from an older portal. */
  downloads?: number;
  /** An OpenClaw plugin (installed by its package, `ref`) rather than a skill. */
  plugin?: boolean;
  ref?: string;
}

interface ApiApp {
  name: string;
  slug: string;
  summary: string;
  category: string;
  rating: number;
  installs: string;
  developer?: string;
  version?: string;
  url?: string;
  tags?: string[];
  channel?: string;
  /** A ClawBox app's record (src/lib/store-install.ts): its own description, no rating or installs yet. */
  source?: string;
  /** "skill" | "plugin" from the newer portal (absent = skill); a ClawBox app's own kind otherwise. */
  kind?: string | null;
  description?: string;
  downloads?: number;
  /** A plugin's package name. */
  ref?: string;
}

// ClawHub has no ratings, so there is no rating sort: "popular" is the
// portal's own order (sort=downloads), "name" is A–Z.
type SortBy = "popular" | "name";
type KindFilter = "all" | "skill" | "plugin";

// Ordering is applied when a list is BUILT (the fresh page, an explicit sort
// pick, each load-more batch on its own) and never on render — re-sorting the
// whole loaded set as batches arrive inserted newcomers above what the user
// was reading.
function sortApps(list: StoreApp[], sortBy: SortBy): StoreApp[] {
  if (sortBy === "popular") return list;
  return [...list].sort((a, b) => a.name.localeCompare(b.name));
}

// An older portal ignores `kind` and answers skills: the filter holds anyway.
function ofKind(app: StoreApp, kind: KindFilter): boolean {
  return kind === "all" || (kind === "plugin") === !!app.plugin;
}

interface ApiCategory {
  id: string;
  name: string;
  count: number;
}

interface ApiResponse {
  total: number;
  categories: ApiCategory[];
  apps: ApiApp[];
  /** The next page; null at the end; absent from an older portal, which has no paging. */
  nextCursor?: string | null;
  /** The kind it answered; absent from an older portal. */
  kind?: string;
}

/** Richer per-skill metadata from the detail endpoint (not in the list). */
interface AppDetail {
  featured?: boolean;
  createdAt?: string;
  updatedAt?: string;
  installsAllTime?: number;
  executesCode?: boolean;
  /** The publisher ClawHub itself names — null when it could not name one. */
  ownerHandle?: string | null;
  clawhubUrl?: string;
}

function apiToStoreApp(app: ApiApp): StoreApp {
  const clawbox = isClawboxListing(app);
  return {
    id: app.slug,
    name: app.name,
    description: typeof app.summary === "string" ? app.summary : (app.description ?? ""),
    rating: typeof app.rating === "number" ? app.rating : 0,
    color: CATEGORY_COLORS[app.category] || DEFAULT_CATEGORY_COLOR,
    category: app.category,
    iconUrl: `${STORE_ICONS_BASE}/${app.slug}.png`,
    developer: app.developer,
    installs: app.installs,
    version: app.version,
    url: app.url,
    tags: app.tags,
    official: app.channel === "official",
    ...(typeof app.downloads === "number" ? { downloads: app.downloads } : {}),
    ...(app.kind === "plugin" ? { plugin: true, ref: app.ref } : {}),
    ...(clawbox ? { source: CLAWBOX_APP_SOURCE, kind: app.kind ?? null } : {}),
  };
}

// One source only: the icon route walks local-then-remote itself, so the
// client never needs a second URL to fall back to — just the letter tile.
function StoreAppIcon({ appId, name, color, size = "w-12 h-12" }: { appId: string; name: string; color: string; size?: string }) {
  const [failed, setFailed] = useState(false);
  return (
    <div className={`${size} shrink-0 rounded-xl flex items-center justify-center text-white font-bold text-lg overflow-hidden`} style={{ backgroundColor: color }}>
      {failed ? name[0] : (
        <img
          src={`/setup-api/apps/icon/${appId}`}
          alt={name}
          className="w-full h-full object-cover"
          // The catalogue is ~200 cards: fetched all at once, every icon was a
          // request to the box (and, for an app not installed, upstream), all
          // decoded on the main thread as the grid opened. Lazy and async,
          // only the cards on screen pay.
          loading="lazy"
          decoding="async"
          onError={() => setFailed(true)}
        />
      )}
    </div>
  );
}

/** One publisher's skill under an ambiguous slug, from the install route's 409. */
interface PublisherMatch {
  ownerHandle: string;
  /** `@owner/slug` — what the install route takes as `appId` on the re-post. */
  ref: string;
  url?: string;
}

interface InstallProgress {
  appId: string;
  /** "disabled": a plugin installed but left switched off; `message` says how to turn it on. */
  status: "installing" | "success" | "error" | "ambiguous" | "disabled";
  message?: string;
  rateLimited?: boolean;
  /** False when retrying the same request cannot succeed (Retry is hidden). */
  retryable?: boolean;
  /** The publishers to choose between when the slug is ambiguous on ClawHub. */
  matches?: PublisherMatch[];
}

interface AppStoreProps {
  installedAppIds: string[];
  onInstall: (app: StoreApp) => void;
  onUninstall: (appId: string) => void;
}

export default function AppStore({ installedAppIds, onInstall, onUninstall }: AppStoreProps) {
  const { t, locale } = useT();
  const tr = useTr();
  const [search, setSearch] = useState("");
  const [installProgress, setInstallProgress] = useState<Record<string, InstallProgress>>({});
  const [category, setCategory] = useState<string>("All");
  // Most downloaded on open (the portal's own order): an unranked list of
  // 9,000 skills is a list nobody can act on.
  const [sortBy, setSortBy] = useState<SortBy>("popular");
  const [kind, setKind] = useState<KindFilter>("all");
  // Off: only what the portal has validated. On: everything ClawHub lists.
  const [showAll, setShowAll] = useState(false);
  // The newer portal's next page; null when there is none (or no paging).
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  // The list query the cursor belongs to, for the next page's request.
  const listQueryRef = useRef("");
  // The kind the portal says it answered; null from an older portal, which
  // ignores `kind` and counts its whole skills catalogue.
  const [answeredKind, setAnsweredKind] = useState<string | null>(null);
  const [apps, setApps] = useState<StoreApp[]>([]);
  const [categories, setCategories] = useState<ApiCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  // A failed list fetch is a state of its own — an empty grid after it would
  // read as "no apps found", which claims an empty catalogue when the store
  // was simply unreachable. `attempt` is the Retry button's fetch-effect dep.
  const [loadError, setLoadError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [totalApps, setTotalApps] = useState(0);
  const [selectedApp, setSelectedApp] = useState<StoreApp | null>(null);
  const [detail, setDetail] = useState<AppDetail | null>(null);
  const [confirmInstall, setConfirmInstall] = useState<StoreApp | null>(null);
  // Categories still to lazy-fetch when the user scrolls the "All" view.
  // Resets to the full list on every category/search change. Each batch is
  // appended below what is already on screen (sorted within itself by
  // `sortApps`), so the user sees a stable, growing list rather than a
  // reshuffle — the whole list re-sorts only on an explicit sort pick.
  const [pendingCategories, setPendingCategories] = useState<string[]>([]);
  const seenSlugsRef = useRef<Set<string>>(new Set());
  // Installed ids the catalogue answered 404 for. Most of what is installed on
  // a box is not a store skill at all — an app the coding agent built is an id
  // in `installed_apps` and nothing on ClawHub — and every visit to Installed
  // asked about each of them again, so the tab fired the same three failing
  // requests (and three console errors) every time it was opened.
  const unknownSlugsRef = useRef<Set<string>>(new Set());
  // The active sort, readable from the fetch effect and loadMore without
  // making either re-run on a sort change (same pattern as loadMoreRef below).
  const sortByRef = useRef(sortBy);
  const sentinelRef = useRef<HTMLDivElement | null>(null);
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (category === "Installed" || category === AGENT_ROLES_TAB) return;
    const controller = new AbortController();
    const doFetch = async () => {
      // A page of the previous query still on its way must not land in this one.
      loadMoreControllerRef.current?.abort();
      setLoading(true);
      setLoadError(false);
      try {
        const params = new URLSearchParams({ limit: String(STORE_PAGE_LIMIT), kind, scope: showAll ? "all" : "validated", sort: "downloads" });
        if (category && category !== "All") params.set("category", category);
        if (search) params.set("q", search);
        listQueryRef.current = params.toString();
        const res = await fetch(`${STORE_API}?${params}`, { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data: ApiResponse = await res.json();
        // A response whose filter was abandoned must not overwrite the list
        // the next filter is already building. `fetch` normally rejects when
        // aborted, but a mock, cache hit, or fully-received body may still
        // resolve after cleanup has fired.
        if (controller.signal.aborted) return;
        const fetched = data.apps.map(apiToStoreApp).filter(app => ofKind(app, kind));
        setApps(sortApps(fetched, sortByRef.current));
        // In the order the apps came, whatever the sort: Popular goes back to it.
        seenSlugsRef.current = new Set(fetched.map(a => a.id));
        // "ClawBox Apps" first, named even before the portal's category list
        // carries it (src/lib/store-categories.ts).
        setCategories((previous) => {
          const merged = mergeStoreCategories(data.categories ?? [], data.apps, previous);
          return merged.length > 0 ? merged : previous;
        });
        // The header's count is the CATALOGUE size; a search/category fetch
        // answers the filter's total and must not rewrite it.
        if (category === "All" && !search) {
          setTotalApps(data.total);
          setAnsweredKind(typeof data.kind === "string" ? data.kind : null);
        }
        // A portal that pages says where the next page is. On one that does
        // not, only the firehose "All" view (no search) gets the per-category
        // sweep — a category-filtered or search-filtered request already
        // exhausts what the upstream can return for that scope.
        const pages = data.nextCursor !== undefined;
        setNextCursor(typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null);
        if (!pages && category === "All" && !search && data.categories.length > 0) {
          setPendingCategories(data.categories.map(c => c.id));
        } else {
          setPendingCategories([]);
        }
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          console.error("[AppStore] fetch failed:", err);
          // A failed re-fetch must not leave the previous scope's cards on
          // screen under the new filter — the same stale-response rule the
          // load-more cancellation below enforces.
          setLoadError(true);
          setApps([]);
          seenSlugsRef.current = new Set();
          setPendingCategories([]);
          setNextCursor(null);
        }
      } finally {
        // The replacement request owns loading now. Clearing it from this
        // stale effect would flash an empty-state over its in-flight result.
        if (!controller.signal.aborted) setLoading(false);
      }
    };
    const timer = setTimeout(doFetch, search ? 300 : 0);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [category, search, attempt, kind, showAll]);

  /**
   * Complete the Installed view from its real source of truth: installed ids.
   *
   * The catalogue's first response is capped at 200 rows. Filtering only that
   * page made a perfectly healthy installed skill disappear whenever its row
   * lived in a later category batch. The per-slug endpoint is deliberately
   * used here so entering Installed fetches only the missing rows, while rows
   * already present in `apps` remain instant and incur no extra request.
   */
  useEffect(() => {
    if (category !== "Installed") return;

    const missingIds = installedAppIds.filter(
      (id) => !seenSlugsRef.current.has(id) && !unknownSlugsRef.current.has(id),
    );
    if (missingIds.length === 0) {
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    setLoading(true);

    void Promise.all(missingIds.map(async (id): Promise<StoreApp | null> => {
      try {
        const res = await fetch(`${STORE_API}?slug=${encodeURIComponent(id)}`, { signal: controller.signal });
        // 404 is the ordinary answer for a locally built app, and it is a
        // FACT about this id: asking again on the next visit cannot change it.
        if (res.status === 404) { unknownSlugsRef.current.add(id); return null; }
        if (!res.ok) return null;
        const app = await res.json() as Partial<ApiApp>;
        // A ClawBox app has its own description and no install count yet; a
        // skill record without them is not one the Store wrote.
        const clawbox = isClawboxListing(app);
        if (
          app.slug !== id
          || typeof app.name !== "string"
          || (typeof app.summary !== "string" && !clawbox)
          || typeof app.category !== "string"
          || (typeof app.installs !== "string" && !clawbox)
        ) return null;
        return apiToStoreApp(app as ApiApp);
      } catch (err) {
        if ((err as Error).name !== "AbortError") {
          console.error(`[AppStore] installed app lookup failed for ${id}:`, err);
        }
        return null;
      }
    })).then((found) => {
      if (controller.signal.aborted) return;
      const additions = found.filter((app): app is StoreApp => app !== null);
      if (additions.length === 0) return;
      additions.forEach((app) => seenSlugsRef.current.add(app.id));
      setApps((current) => {
        const currentIds = new Set(current.map((app) => app.id));
        const unseen = additions.filter((app) => !currentIds.has(app.id));
        return unseen.length > 0
          ? [...current, ...sortApps(unseen, sortByRef.current)]
          : current;
      });
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });

    return () => controller.abort();
  }, [category, installedAppIds]);

  // Pull richer per-skill metadata when a detail view opens (featured, dates,
  // precise install count, executes-code). Best-effort — the modal still works
  // from the list data if this fails.
  useEffect(() => {
    setDetail(null);
    if (!selectedApp) return;
    const controller = new AbortController();
    fetch(`${STORE_API}?slug=${encodeURIComponent(selectedApp.id)}`, { signal: controller.signal })
      .then(r => (r.ok ? r.json() : null))
      .then(d => { if (d) setDetail(d as AppDetail); })
      .catch(err => { if ((err as Error).name !== "AbortError") console.error("[AppStore] detail fetch failed:", err); });
    return () => { controller.abort(); };
  }, [selectedApp]);

  // Pull the next category off the queue, fetch its apps, append the unseen
  // slugs. Idempotent against rapid-fire scroll triggers via loadingMore.
  // The fetch is cancellable so a pending request from the previous
  // category/search/filter resolves into setApps after the user has
  // already moved on.
  const loadMore = useCallback(async () => {
    if (loadingMore || loading) return;
    if (!nextCursor && pendingCategories.length === 0) return;
    const nextCat = pendingCategories[0];
    setLoadingMore(true);
    loadMoreControllerRef.current?.abort();
    const ctrl = new AbortController();
    loadMoreControllerRef.current = ctrl;
    try {
      // The newer portal: the same query, one page on. An older one: the next
      // category of the sweep.
      const params = nextCursor
        ? new URLSearchParams(listQueryRef.current)
        : new URLSearchParams({ limit: String(STORE_PAGE_LIMIT), category: nextCat });
      if (nextCursor) params.set("cursor", nextCursor);
      const res = await fetch(`${STORE_API}?${params}`, { signal: ctrl.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data: ApiResponse = await res.json();
      if (ctrl.signal.aborted) return;
      const additions: StoreApp[] = [];
      for (const raw of data.apps) {
        if (seenSlugsRef.current.has(raw.slug)) continue;
        const app = apiToStoreApp(raw);
        if (!ofKind(app, kind)) continue;
        seenSlugsRef.current.add(raw.slug);
        additions.push(app);
      }
      if (nextCursor) setNextCursor(typeof data.nextCursor === "string" && data.nextCursor ? data.nextCursor : null);
      if (additions.length > 0) {
        // Sorted within the batch, appended below everything already
        // rendered — never merged into it (see the pendingCategories comment).
        setApps(prev => [...prev, ...sortApps(additions, sortByRef.current)]);
      }
    } catch (err) {
      // Aborts are expected (category/search changed mid-flight); only
      // log genuine failures.
      if ((err as { name?: string })?.name !== "AbortError") {
        console.error("[AppStore] load-more failed:", err);
      }
    } finally {
      if (loadMoreControllerRef.current === ctrl) {
        loadMoreControllerRef.current = null;
      }
      if (!ctrl.signal.aborted) {
        // Drop the just-fetched category regardless of outcome — retrying
        // the same category in a tight scroll loop wastes round trips. A
        // failed cursor page keeps its cursor: the observer asks again only
        // when the sentinel comes back into view.
        if (!nextCursor) setPendingCategories(prev => prev.slice(1));
      }
      setLoadingMore(false);
    }
  }, [loading, loadingMore, pendingCategories, nextCursor, kind]);

  // Stable observer callback via ref — without this, the IntersectionObserver
  // effect below was tearing down + rebuilding on every loadMore identity
  // change (which is every pendingCategories slice). The ref keeps the
  // observer attached to the same DOM node for the lifetime of the
  // sentinel + scroll container.
  const loadMoreRef = useRef(loadMore);
  useEffect(() => { loadMoreRef.current = loadMore; }, [loadMore]);

  // IntersectionObserver against a sentinel just below the grid. Fires
  // loadMore (via the ref) whenever the sentinel enters the scroll viewport.
  useEffect(() => {
    const sentinel = sentinelRef.current;
    const root = scrollContainerRef.current;
    if (!sentinel || !root) return;
    if (pendingCategories.length === 0 && !nextCursor) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) {
        loadMoreRef.current();
      }
    }, { root, rootMargin: "400px" });
    obs.observe(sentinel);
    return () => obs.disconnect();
    // selectedApp/category: the grid (and its sentinel) remounts after a
    // detail view or the Installed tab, with the same cursor.
  }, [pendingCategories.length, nextCursor, selectedApp, category]);

  // Cancel any in-flight load-more when the category/search filter changes
  // — those filters reset `pendingCategories` upstream, and a stale
  // response slipping into `setApps` would mix the old filter's apps in.
  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    };
  }, [category, search, kind, showAll]);

  const requestInstall = useCallback((app: StoreApp) => {
    setConfirmInstall(app);
  }, []);

  const dismissConfirmInstall = useCallback(() => setConfirmInstall(null), []);
  // Generated, not hardcoded: dialogs on this desktop can stack, and two
  // elements sharing an id would point aria-labelledby at whichever the
  // browser found first.
  const confirmTitleId = useId();
  // Focus containment for the install confirmation below. `open` is the hook's
  // normal contract for a dialog whose panel is rendered conditionally from a
  // component that stays mounted — not a workaround for anything here.
  const confirmPanelRef = useModalDialog<HTMLDivElement>({
    open: confirmInstall !== null,
    onClose: dismissConfirmInstall,
  });

  // Grid ↔ detail navigation gives focus back on both crossings, the way the
  // Hermes skill store does (HermesSkillsStore.tsx). Opening a card unmounts
  // the grid, so focus fell to <body>: a keyboard user had to Tab in from the
  // top of the document and a screen reader announced nothing. The detail's
  // heading takes it instead — it says what just opened, and the next Tab is
  // Back. Back unmounts the detail the same way, so the card the owner came
  // from is found again by id once the grid is back.
  const returnFocusId = useRef<string | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement>(null);
  const openDetail = useCallback((app: StoreApp) => {
    returnFocusId.current = app.id;
    setSelectedApp(app);
  }, []);
  useEffect(() => {
    if (selectedApp) detailHeadingRef.current?.focus();
  }, [selectedApp]);
  useLayoutEffect(() => {
    if (selectedApp || !scrollContainerRef.current) return;
    const id = returnFocusId.current;
    if (!id) return;
    returnFocusId.current = null;
    // Matched on the dataset rather than through a built selector: a slug is
    // ClawHub's to shape and is not guaranteed to be selector-safe.
    for (const node of scrollContainerRef.current.querySelectorAll<HTMLElement>("[data-app-open]")) {
      if (node.dataset.appOpen === id) {
        node.focus();
        break;
      }
    }
  }, [selectedApp]);

  // A plugin left switched off keeps its instruction until it is really gone:
  // the desktop drops it from installedAppIds only once the uninstall
  // succeeded, so a cancelled or failed one leaves it shown.
  const [knownInstalled, setKnownInstalled] = useState(installedAppIds);
  if (knownInstalled !== installedAppIds) {
    setKnownInstalled(installedAppIds);
    const gone = knownInstalled.filter((id) => !installedAppIds.includes(id) && installProgress[id]?.status === "disabled");
    if (gone.length) setInstallProgress(prev => { const n = { ...prev }; for (const id of gone) delete n[id]; return n; });
  }

  const clearProgress = useCallback((appId: string) => {
    setInstallProgress(prev => { const n = { ...prev }; delete n[appId]; return n; });
  }, []);

  // The latest install attempt per app: an earlier attempt's timer must not
  // clear what a retry shows (installing, or a plugin left switched off).
  const attemptsRef = useRef(new Map<string, number>());

  // `ref` is the `@owner/slug` a publisher pick posts back; a first attempt
  // sends the bare slug and lets the route resolve the publisher.
  const handleInstall = useCallback(async (app: StoreApp, ref?: string) => {
    setConfirmInstall(null);
    const attempt = (attemptsRef.current.get(app.id) ?? 0) + 1;
    attemptsRef.current.set(app.id, attempt);
    const clearLater = (ms: number) => setTimeout(() => { if (attemptsRef.current.get(app.id) === attempt) clearProgress(app.id); }, ms);
    setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "installing" } }));
    try {
      const res = await fetch("/setup-api/apps/install", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // A ClawBox app is downloaded and unpacked as a project, not installed
        // through ClawHub (src/lib/store-install.ts); the route reads its
        // package and checksum from the Store itself.
        // A plugin installs by its package (`openclaw plugins install <ref>`).
        body: JSON.stringify(app.source === CLAWBOX_APP_SOURCE ? { appId: app.id, source: CLAWBOX_APP_SOURCE }
          : app.plugin ? { appId: app.id, kind: "plugin", ref: app.ref }
          : { appId: ref ?? app.id }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok || data?.ok === false || (data?.clawhub && !data.clawhub.success)) {
        // A 409 "ambiguous" is not a failure to retry: ClawHub lists several
        // publishers for this slug and the choice is the owner's. The picker
        // stays up until they pick or dismiss — no auto-clear timer.
        const matches = Array.isArray(data?.matches)
          ? (data.matches as PublisherMatch[]).filter(m => m && typeof m.ownerHandle === "string" && typeof m.ref === "string")
          : [];
        if (data?.code === "ambiguous" && matches.length > 0) {
          setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "ambiguous", matches } }));
          return;
        }
        const rateLimited = data?.code === "rate_limited" || !!data?.clawhub?.rateLimited;
        // Absent on an older server: assume retryable, which keeps the old
        // behaviour of always offering Retry.
        const retryable = typeof data?.retryable === "boolean" ? data.retryable
          : typeof data?.clawhub?.retryable === "boolean" ? data.clawhub.retryable
          : true;
        const errMsg = rateLimited
          ? t("store.rateLimited")
          : (data?.clawhub?.error || data?.error || t("store.installFailed"));
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: errMsg, rateLimited, retryable } }));
        // Linger longer on rate-limit so the user has time to read it before
        // hitting Retry — the typical ClawHub bucket refills within ~10s.
        clearLater(rateLimited ? 12000 : 6000);
        return;
      }
      if (app.source === CLAWBOX_APP_SOURCE) {
        // The files are in the owner's projects either way; only a registered
        // app is on the desktop. One that is not (its server would not start)
        // is not reported as installed — Install again retries the
        // registration over the files already there.
        if (data?.registered === false) {
          setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: typeof data?.detail === "string" && data.detail ? data.detail : t("store.installFailed"), retryable: true } }));
          clearLater(12000);
          return;
        }
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "success" } }));
        onInstall(typeof data?.webappUrl === "string" ? { ...app, webappUrl: data.webappUrl, launch: data.launch === "window" ? "window" : undefined } : app);
        clearLater(2000);
        return;
      }
      // A plugin OpenClaw left switched off is on the desktop, but not
      // "Installed": the answer says how to turn it on, and it stays up.
      if (app.plugin && data?.enabled === false) {
        setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "disabled", message: typeof data?.detail === "string" && data.detail ? data.detail : tr("store.pluginOff", "Installed, but switched off.") } }));
        onInstall(app);
        return;
      }
      setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "success" } }));
      onInstall(app);
      // Notify chat to refresh agent skills
      // The store installs OpenClaw skills; it is registered on no other
      // harness (`store` is OpenClaw-only), so the kind is not in doubt. A
      // plugin is not a skill the agent could confirm it has.
      if (!app.plugin) announceSkillChange({ action: 'install', name: app.name, id: app.id, kind: 'skill' });
      clearLater(2000);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error";
      setInstallProgress(prev => ({ ...prev, [app.id]: { appId: app.id, status: "error", message: msg } }));
      clearLater(6000);
    }
  }, [clearProgress, onInstall, t, tr]);

  const compactCount = useMemo(() => new Intl.NumberFormat(locale, { notation: "compact", maximumFractionDigits: 1 }), [locale]);
  const categoryTabs = ["All", ...categories.map(c => c.name)];
  const categoryIdMap: Record<string, string> = {};
  categories.forEach(c => { categoryIdMap[c.name] = c.id; });

  const handleCategoryClick = (cat: string) => {
    if (cat === "All" || cat === "Installed" || cat === AGENT_ROLES_TAB) {
      setCategory(cat);
    } else {
      setCategory(categoryIdMap[cat] || cat);
    }
  };

  const activeCategoryLabel = category === "All" || category === "Installed" || category === AGENT_ROLES_TAB ? category : categories.find(c => c.id === category)?.name || category;

  // ClawHub stamps category ids on apps that its own categories list omits
  // ("ai" on thousands of them), so an unlisted id gets a readable label
  // instead of the raw slug. Used by the cards and the detail view alike.
  const categoryLabel = (id: string) => categories.find(c => c.id === id)?.name || categoryLabelFromKey(id);

  // An explicit sort pick is the one place a full reshuffle of the loaded set
  // is what the user asked for; everything else keeps `apps` in display order
  // (see sortApps).
  const handleSortChange = (next: SortBy) => {
    setSortBy(next);
    sortByRef.current = next;
    // Popular is the order the apps came in (the portal's download order; a
    // record with no download count keeps its place), which seenSlugsRef keeps.
    const arrival = new Map([...seenSlugsRef.current].map((id, i) => [id, i]));
    setApps(prev => next === "popular"
      ? [...prev].sort((a, b) => (arrival.get(a.id) ?? arrival.size) - (arrival.get(b.id) ?? arrival.size))
      : sortApps(prev, next));
  };

  // ClawHub ignores sort params, so `apps` is kept sorted client-side as it is
  // built — this only applies the Installed filter. Memoized so an incidental
  // re-render (install progress, modal open) doesn't re-filter the whole
  // loaded catalogue.
  const displayApps = useMemo(() => {
    return category === "Installed"
      ? apps.filter(app => installedAppIds.includes(app.id) && ofKind(app, kind)).filter(app => !search || app.name.toLowerCase().includes(search.toLowerCase()))
      : apps;
  }, [apps, installedAppIds, search, category, kind]);

  const renderInstallButton = (app: StoreApp, compact = false) => {
    const isInstalled = installedAppIds.includes(app.id);
    const progress = installProgress[app.id];
    const isInstalling = progress?.status === "installing";
    const isError = progress?.status === "error";
    const isSuccess = progress?.status === "success";
    const isAmbiguous = progress?.status === "ambiguous";

    if (isInstalled && !progress) {
      return (
        <button onClick={(e) => { e.stopPropagation(); onUninstall(app.id); }}
          className="px-3 py-1 rounded-md text-xs font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors cursor-pointer">
          {t("store.uninstall")}
        </button>
      );
    }
    if (isInstalling) {
      return (
        <div className="flex items-center gap-2 flex-1">
          <span className="text-xs text-white/50 shrink-0">{t("store.installing")}</span>
          <div className="flex-1 h-1.5 rounded-full bg-white/10 overflow-hidden min-w-[60px]">
            {/* Two pieces, one bar: globals.css, .indeterminate-bar. */}
            <div className="indeterminate-bar" style={{ ["--indeterminate-duration" as string]: "1.5s" }}>
              <div className="rounded-full" style={{ backgroundColor: BRAND_ORANGE }} />
              <div className="indeterminate-bar-tail rounded-full" style={{ backgroundColor: BRAND_ORANGE }} />
            </div>
          </div>
        </div>
      );
    }
    if (progress?.status === "disabled") {
      return (
        <div className="flex flex-col items-start gap-1.5 min-w-0">
          <span className="flex items-start gap-1 text-xs text-yellow-200/80 break-words select-text min-w-0" title={progress.message} data-testid="plugin-disabled">
            <span className="material-symbols-rounded shrink-0" style={{ fontSize: 14 }} aria-hidden="true">toggle_off</span>
            <span className={`min-w-0 ${compact ? "line-clamp-3" : ""}`}>{progress.message}</span>
          </span>
          {/* It is installed: removing it stays one click away. */}
          {isInstalled && (
            <button onClick={(e) => { e.stopPropagation(); onUninstall(app.id); }}
              className="px-3 py-1 rounded-md text-xs font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors cursor-pointer">
              {t("store.uninstall")}
            </button>
          )}
        </div>
      );
    }
    if (isSuccess) {
      return (
        <span className="flex items-center gap-1 text-xs font-medium" style={{ color: BRAND_ORANGE_LIGHT }}>
          <span className="material-symbols-rounded" style={{ fontSize: 14 }}>check_circle</span>
          {t("store.installed")}
        </span>
      );
    }
    if (isAmbiguous && progress.matches) {
      return (
        <div className="flex flex-col gap-1.5 min-w-0" onClick={(e) => e.stopPropagation()}>
          <span className="text-xs text-white/60">{t("store.choosePublisher")}</span>
          <div className="flex items-center gap-1.5 flex-wrap">
            {progress.matches.map((m) => (
              <button key={m.ref}
                onClick={(e) => { e.stopPropagation(); handleInstall(app, m.ref); }}
                className="px-2 py-0.5 rounded text-xs font-medium transition-colors cursor-pointer"
                style={{ backgroundColor: `${BRAND_ORANGE}1a`, color: BRAND_ORANGE_LIGHT }}>
                @{m.ownerHandle}
              </button>
            ))}
            <button onClick={(e) => { e.stopPropagation(); clearProgress(app.id); }}
              className="px-2 py-0.5 rounded text-xs text-white/40 hover:text-white/70 transition-colors cursor-pointer">
              {t("cancel")}
            </button>
          </div>
        </div>
      );
    }
    if (isError) {
      return (
        <div className={`flex items-center gap-2 ${compact ? "" : "flex-wrap"}`}>
          <span className="text-xs text-red-400 line-clamp-1" title={progress.message}>
            {progress.message}
          </span>
          {/* No Retry on a definitive refusal — repeating the same request
              cannot make ClawHub grow the skill. */}
          {progress.retryable !== false && (
            <button onClick={(e) => { e.stopPropagation(); requestInstall(app); }}
              className="px-2 py-0.5 rounded text-xs font-medium bg-red-500/10 text-red-400 hover:bg-red-500/20 transition-colors cursor-pointer shrink-0">
              {t("store.retry")}
            </button>
          )}
        </div>
      );
    }
    return (
      <button onClick={(e) => { e.stopPropagation(); requestInstall(app); }}
        className={`rounded-md font-medium transition-colors cursor-pointer ${compact ? "px-3 py-1 text-xs" : "px-6 py-2 text-sm"}`}
        style={{ backgroundColor: `${BRAND_ORANGE}1a`, color: BRAND_ORANGE_LIGHT }}
        onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = `${BRAND_ORANGE}33`)}
        onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = `${BRAND_ORANGE}1a`)}>
        {t("store.install")}
      </button>
    );
  };

  // Install confirmation modal — shared across all views.
  //
  // The dialog role sits on the PANEL, not on the full-screen backdrop: on the
  // backdrop the accessible dialog is the entire viewport and its accessible
  // name absorbs everything behind the scrim. Escape used to be an onKeyDown on
  // that same backdrop div, which never fired — a div is not focusable, so the
  // key event was never routed to it. useModalDialog owns Escape, the Tab
  // cycle, focus-in on open and focus-restore on close.
  const confirmModal = confirmInstall && (
    // No backdrop blur under the dim: a full-screen blur is redone over the whole
    // desktop on every frame anything beneath it moves (the mascot always does).
    // One step darker keeps the look.
    <div className="main-screen-scrim fixed inset-0 z-[9999] flex items-center justify-center bg-black/65"
      onClick={dismissConfirmInstall}>
      <div
        ref={confirmPanelRef}
        role="dialog" aria-modal="true" aria-labelledby={confirmTitleId}
        className="bg-[var(--bg-elevated)] border border-white/10 rounded-2xl p-6 max-w-sm mx-4 shadow-2xl" onClick={e => e.stopPropagation()}>
        <div className="flex items-center gap-3 mb-4">
          <div className="w-10 h-10 rounded-xl flex items-center justify-center" style={{ backgroundColor: BRAND_ORANGE }}>
            <span className="material-symbols-rounded text-white" style={{ fontSize: 22 }} aria-hidden="true">download</span>
          </div>
          <h3 id={confirmTitleId} className="text-lg font-semibold">{t("store.confirmTitle", { name: confirmInstall.name })}</h3>
        </div>
        <div className="bg-yellow-500/10 border border-yellow-500/20 rounded-lg p-3 mb-4">
          <div className="flex gap-2">
            <span className="material-symbols-rounded text-yellow-400 shrink-0" style={{ fontSize: 18 }} aria-hidden="true">warning</span>
            <p className="text-sm text-yellow-200/80">
              {confirmInstall.source === CLAWBOX_APP_SOURCE ? t("store.clawboxConfirmMessage")
                : confirmInstall.plugin ? tr("store.pluginConfirmMessage", "This plugin is code that runs inside OpenClaw. It is switched on straight away; some plugins need a setting or a key before they do anything.")
                : t("store.confirmMessage")}
            </p>
          </div>
        </div>
        <div className="flex gap-3 justify-end">
          <button
            type="button"
            onClick={dismissConfirmInstall}
            className="px-4 py-2 rounded-lg text-sm text-white/60 hover:text-white hover:bg-white/10 transition-colors cursor-pointer"
          >
            {t("cancel")}
          </button>
          <button
            type="button"
            onClick={() => handleInstall(confirmInstall)}
            className="px-4 py-2 rounded-lg text-sm font-medium text-white transition-colors cursor-pointer"
            style={{ backgroundColor: BRAND_ORANGE }}
          >
            {confirmInstall.source === CLAWBOX_APP_SOURCE ? t("store.installClawboxApp") : confirmInstall.plugin ? tr("store.installPlugin", "Install plugin") : t("store.installAnyway")}
          </button>
        </div>
      </div>
    </div>
  );

  // Detail view
  if (selectedApp) {
    const isInstalled = installedAppIds.includes(selectedApp.id);
    const catName = categoryLabel(selectedApp.category);
    // installsAllTime from the detail endpoint is unreliable — it comes back 0
    // even for apps with thousands of installs — so only trust it when positive
    // and otherwise fall back to the list's bucketed "2800+" string. One value
    // feeds both the header and the Downloads stat so they can't disagree.
    const installDisplay = detail?.installsAllTime && detail.installsAllTime > 0 ? detail.installsAllTime.toLocaleString(locale) : selectedApp.installs;
    // The publisher namespace is what makes a ClawHub URL real. Best is the
    // handle ClawHub itself named (`ownerHandle`, via the detail proxy); the
    // store's `developer` is a guess that is only for an old server whose
    // LOADED detail has no ownerHandle field at all — an explicit null means
    // ClawHub could not name the publisher, and rebuilding the link from
    // `developer` would resurrect the dead URL the server removed. While the
    // detail is still in flight (`detail === null`) nothing is known yet, so
    // the guess must not fire either — a click in that window would open the
    // dead page under a "view on ClawHub" label. The store's own page is the
    // honest fallback — labelled as the store page, not as ClawHub. See
    // src/lib/clawhub-url.ts.
    // A ClawBox app (published from a box) has no ClawHub page at all: only
    // the Store's own link, never a guess built from its developer's name.
    const hubUrl = selectedApp.source === CLAWBOX_APP_SOURCE
      ? selectedApp.url
      : clawhubSkillUrl(selectedApp.id, detail?.ownerHandle || undefined)
        || (detail === null || "ownerHandle" in detail ? undefined : clawhubSkillUrl(selectedApp.id, selectedApp.developer))
        || selectedApp.url;
    const hubIsClawhub = !!hubUrl && hubUrl.startsWith("https://clawhub.ai/");

    return (
      <div className="h-full flex flex-col bg-[var(--bg-deep)] text-white" data-testid="app-store">
        {confirmModal}
        {/* Back header */}
        <div className="shrink-0 px-4 py-3 border-b border-white/10 flex items-center gap-3">
          {/* The glyph is a Material ligature, so without a name of its own
              the button is announced as "arrow_back". */}
          <button type="button" onClick={() => setSelectedApp(null)} aria-label={t("store.back")}
            className="w-8 h-8 flex items-center justify-center rounded-lg hover:bg-white/10 transition-colors cursor-pointer">
            <span className="material-symbols-rounded text-white/70" style={{ fontSize: 20 }} aria-hidden="true">arrow_back</span>
          </button>
          <span className="text-sm font-medium text-white/70">{t("store.appStore")}</span>
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {/* App header */}
          <div className="flex gap-4 mb-6">
            <StoreAppIcon appId={selectedApp.id} name={selectedApp.name} color={selectedApp.color} size="w-20 h-20" />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 ref={detailHeadingRef} tabIndex={-1} className="text-xl font-bold focus:outline-none">{selectedApp.name}</h2>
                {detail?.featured && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold" style={{ backgroundColor: `${BRAND_ORANGE}26`, color: BRAND_ORANGE_LIGHT }}>{t("store.featured")}</span>
                )}
                {selectedApp.official && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-white/60" title={t("store.official")}>
                    <span className="material-symbols-rounded" style={{ fontSize: 13, color: BRAND_ORANGE_LIGHT }}>verified</span>
                    {t("store.official")}
                  </span>
                )}
                {selectedApp.source === CLAWBOX_APP_SOURCE && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-white/60" title={t("store.clawboxAppHint")} data-testid="store-clawbox-app-badge">
                    <span className="material-symbols-rounded" style={{ fontSize: 13, color: BRAND_ORANGE_LIGHT }}>deployed_code</span>
                    {t("store.clawboxApp")}
                  </span>
                )}
              </div>
              <p className="text-sm text-white/50">{selectedApp.developer || t("store.unknownDeveloper")}</p>
              <div className="flex items-center gap-3 mt-2 flex-wrap">
                {installDisplay && (
                  <span className="text-xs text-white/40">{t("store.installs", { count: installDisplay })}</span>
                )}
                {selectedApp.version && (
                  <span className="text-xs text-white/30">v{selectedApp.version}</span>
                )}
                {detail?.updatedAt && (
                  <span className="text-xs text-white/30">{t("store.updated", { date: detail.updatedAt })}</span>
                )}
                {detail?.executesCode && (
                  <span className="inline-flex items-center gap-0.5 text-xs text-amber-400/80" title={t("store.runsCode")}>
                    <span className="material-symbols-rounded" style={{ fontSize: 13 }}>code</span>
                    {t("store.runsCode")}
                  </span>
                )}
              </div>
              <div className="mt-3 flex items-center gap-2">
                {renderInstallButton(selectedApp)}
                {isInstalled && installProgress[selectedApp.id]?.status !== "disabled" && (
                  <span className="flex items-center gap-1 text-xs" style={{ color: BRAND_ORANGE_LIGHT }}>
                    <span className="material-symbols-rounded" style={{ fontSize: 14 }}>check_circle</span>
                    {t("store.installed")}
                  </span>
                )}
              </div>
            </div>
          </div>

          {/* Description. The store summary is hard-capped at 200 chars
              upstream, often mid-word — mark the cut, and put the link to the
              full write-up right under it rather than at the bottom. */}
          <div className="mb-6">
            <h3 className="text-xs font-semibold text-white/40 uppercase tracking-wider mb-2">{t("store.about")}</h3>
            <p className="text-sm text-white/70 leading-relaxed whitespace-pre-line">
              {selectedApp.description}{selectedApp.description.length >= 200 && "…"}
            </p>
            {hubUrl && (
              <a href={hubUrl} target="_blank" rel="noopener noreferrer"
                className="mt-2 inline-flex items-center gap-1.5 text-xs transition-colors"
                style={{ color: BRAND_ORANGE_LIGHT }}>
                {hubIsClawhub ? t("store.viewOnHub") : t("store.viewInStore")}
                <span className="material-symbols-rounded" style={{ fontSize: 12 }}>open_in_new</span>
              </a>
            )}
          </div>

          {/* Info grid */}
          <div className="grid grid-cols-2 gap-3 mb-6">
            <div className="bg-white/5 rounded-lg p-3">
              <span className="text-xs text-white/40">{t("store.category")}</span>
              <div className="text-sm text-white/80 mt-0.5">{catName}</div>
            </div>
            <div className="bg-white/5 rounded-lg p-3">
              <span className="text-xs text-white/40">{t("store.developer")}</span>
              <div className="text-sm text-white/80 mt-0.5">{selectedApp.developer || "—"}</div>
            </div>
            <div className="bg-white/5 rounded-lg p-3">
              <span className="text-xs text-white/40">{t("store.downloads")}</span>
              <div className="text-sm text-white/80 mt-0.5">{selectedApp.downloads !== undefined ? selectedApp.downloads.toLocaleString(locale) : installDisplay || "—"}</div>
            </div>
            <div className="bg-white/5 rounded-lg p-3">
              <span className="text-xs text-white/40">{t("store.version")}</span>
              <div className="text-sm text-white/80 mt-0.5">{selectedApp.version || "—"}</div>
            </div>
          </div>

          {/* Tags */}
          {selectedApp.tags && selectedApp.tags.length > 0 && (
            <div className="mb-6">
              <h3 className="text-xs font-semibold text-white/40 uppercase tracking-wider mb-2">{t("store.tags")}</h3>
              <div className="flex flex-wrap gap-1.5">
                {selectedApp.tags.map(tag => (
                  <span key={tag} className="px-2.5 py-1 rounded-full text-xs bg-white/5 text-white/60">
                    {tag}
                  </span>
                ))}
              </div>
            </div>
          )}

        </div>
      </div>
    );
  }

  return (
    // @container on the root so the header can size itself to the WINDOW, not
    // the viewport — this is a desktop window the owner can resize freely.
    <div className="h-full flex flex-col bg-[var(--bg-deep)] text-white @container" data-testid="app-store">
      {confirmModal}
      {/* Header */}
      <div className="shrink-0 px-4 py-3 border-b border-white/10">
        <div className="flex items-center gap-3 mb-3">
          <div className="w-8 h-8 rounded-lg flex items-center justify-center" style={{ backgroundColor: BRAND_ORANGE }}>
            <span className="material-symbols-rounded text-white" style={{ fontSize: 20 }}>storefront</span>
          </div>
          <div>
            <h1 className="text-lg font-semibold">{t("store.title")}</h1>
            {/* No made-up count: before the first successful load (and after a
                failed one) the subtitle carries no number at all. The count is
                formatted in the UI's locale the way the detail view formats
                installs — "9397" up here beside "18,389" down there read as
                two conventions on one screen. A portal that did not answer
                for plugins has no plugin count: the Plugins view shows none. */}
            <p className="text-xs text-white/50">{totalApps <= 0 || (kind === "plugin" && answeredKind !== "plugin") ? t("store.poweredByNoCount")
              : answeredKind === "plugin" ? tr("store.poweredByPlugins", "Powered by ClawHub — {count} plugins", { count: totalApps.toLocaleString(locale) })
              : answeredKind === "skill" ? tr("store.poweredBySkills", "Powered by ClawHub — {count} skills", { count: totalApps.toLocaleString(locale) })
              : answeredKind ? tr("store.poweredByItems", "Powered by ClawHub — {count} skills and plugins", { count: totalApps.toLocaleString(locale) })
              : t("store.poweredBy", { count: totalApps.toLocaleString(locale) })}</p>
          </div>
        </div>

        {/* Search and sort share one row: the sort had a whole line to itself
            and a label the select already says. */}
        <div className="flex items-center gap-2 mb-2">
          <div className="relative flex-1 min-w-0">
            <span className="material-symbols-rounded absolute left-3 top-1/2 -translate-y-1/2 text-white/40" style={{ fontSize: 16 }}>search</span>
            <input
              type="text"
              placeholder={t("store.searchApps")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full h-9 pl-9 pr-3 bg-white/5 border border-white/10 rounded-lg text-sm text-white placeholder-white/40 focus:outline-none"
              style={{ ["--tw-ring-color" as string]: BRAND_ORANGE }}
              onFocus={(e) => (e.currentTarget.style.borderColor = `${BRAND_ORANGE}80`)}
              onBlur={(e) => (e.currentTarget.style.borderColor = "")}
            />
          </div>
          <select
            value={sortBy}
            onChange={(e) => handleSortChange(e.target.value as SortBy)}
            aria-label={t("store.sort")}
            className="h-9 px-2 shrink-0 bg-white/5 border border-white/10 rounded-lg text-xs text-white/80 focus:outline-none cursor-pointer"
          >
            <option value="popular" className="bg-[var(--bg-elevated)]">{t("store.sortPopular")}</option>
            <option value="name" className="bg-[var(--bg-elevated)]">{t("store.sortName")}</option>
          </select>
        </div>

        {/* What to show: skills, plugins or both, and whether only what the
            portal has validated (the default) or everything ClawHub lists. */}
        <div className={`flex items-center gap-2 mb-2 flex-wrap${category === AGENT_ROLES_TAB ? " hidden" : ""}`}>
          <div role="group" aria-label={tr("store.kind", "Kind")} className="flex rounded-lg bg-white/5 p-0.5">
            {([["all", tr("store.allKinds", "Skills & plugins")], ["skill", tr("store.skills", "Skills")], ["plugin", tr("store.plugins", "Plugins")]] as const).map(([value, label]) => (
              <button key={value} type="button" aria-pressed={kind === value} onClick={() => setKind(value)}
                className={`px-3 py-1 rounded-md text-xs font-medium transition-colors cursor-pointer ${kind === value ? "text-white" : "text-white/60 hover:text-white/80"}`}
                style={kind === value ? { backgroundColor: BRAND_ORANGE } : undefined}>
                {label}
              </button>
            ))}
          </div>
          <label className="ml-auto flex items-center gap-2 text-xs text-white/70 cursor-pointer select-none">
            <input type="checkbox" role="switch" checked={showAll} onChange={(e) => setShowAll(e.target.checked)}
              className="h-4 w-4 cursor-pointer" style={{ accentColor: BRAND_ORANGE }} />
            {tr("store.showAll", "Show all")}
          </label>
        </div>
        {showAll && category !== AGENT_ROLES_TAB && (
          <p className="text-[11px] text-yellow-200/70 mb-2">
            {tr("store.showAllNote", "Show all includes skills and plugins nobody has checked. Install only what you trust.")}
          </p>
        )}

        {/* Fourteen categories wrapped to three rows on a phone and pushed the
            apps off the screen. Narrow: one row that scrolls sideways. Wide:
            wrap as before, since there is room. */}
        <div className="flex gap-1.5 pb-1 overflow-x-auto @2xl:flex-wrap @2xl:overflow-x-visible [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {[AGENT_ROLES_TAB, "Installed", ...categoryTabs].map((cat) => (
            <button
              key={cat}
              data-testid={cat === AGENT_ROLES_TAB ? "store-tab-agent-roles" : undefined}
              onClick={() => handleCategoryClick(cat)}
              className={`px-3 py-1 rounded-full text-xs font-medium transition-colors cursor-pointer shrink-0 ${
                activeCategoryLabel === cat
                  ? "text-white"
                  : "bg-white/5 text-white/60 hover:bg-white/10"
              }`}
              style={activeCategoryLabel === cat ? { backgroundColor: BRAND_ORANGE } : undefined}
            >
              {cat === "All" ? t("store.all") : cat === "Installed" ? t("store.installed") : cat === AGENT_ROLES_TAB ? t("agentRoles.tab") : cat}
            </button>
          ))}
        </div>
      </div>

      {/* Agent roles: the box's own catalogue, searched by the same box. */}
      {category === AGENT_ROLES_TAB && (
        <div className="flex-1 overflow-y-auto p-4 @container">
          <AgentRolesSection query={search} />
        </div>
      )}

      {/* App Grid */}
      {category !== AGENT_ROLES_TAB && <div ref={scrollContainerRef} className="flex-1 overflow-y-auto p-4 @container">
        {/* The same words as clawbox.com/store. */}
        {category !== "Installed" && (
          <section className="mb-4 grid gap-3 @lg:grid-cols-2 text-xs text-white/60">
            <h2 className="@lg:col-span-2 text-xs font-semibold text-white/40 uppercase tracking-wider">{tr("store.aboutKinds", "What are skills and plugins")}</h2>
            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
              <h3 className="text-sm font-medium text-white/90 mb-1">{tr("store.aboutSkillsTitle", "Skills: know-how for your AI")}</h3>
              <p>{tr("store.aboutSkills", "A skill is a set of instructions (sometimes with small scripts) that teaches your assistant how to do one job, e.g. check the weather, work with GitHub, summarise your email. Light, installs in seconds, the AI reads it when the job comes up.")}</p>
            </div>
            <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
              <h3 className="text-sm font-medium text-white/90 mb-1">{tr("store.aboutPluginsTitle", "Plugins: new abilities for OpenClaw itself")}</h3>
              <p>{tr("store.aboutPlugins", "A plugin is code that adds something the assistant could not do before: a new chat channel (WhatsApp, Discord, Matrix), a new AI model provider, long-term memory, web search. It runs inside OpenClaw and may need a setting or a key.")}</p>
            </div>
          </section>
        )}
        {loading && apps.length === 0 ? (
          <div className="flex items-center justify-center py-12">
            <div className="w-6 h-6 border-2 border-white/20 rounded-full motion-safe:animate-spin" style={{ borderTopColor: BRAND_ORANGE }} />
          </div>
        ) : (
          <div className="grid grid-cols-1 @sm:grid-cols-2 @3xl:grid-cols-3 @5xl:grid-cols-4 gap-3">
            {displayApps.map((app) => {
              const progress = installProgress[app.id];
              const isInstalling = progress?.status === "installing";
              const isInstalled = installedAppIds.includes(app.id);
              const isError = progress?.status === "error";
              const isSuccess = progress?.status === "success";
              return (
                <div
                  key={app.id}
                  // Off-screen cards skip layout and paint until scrolled to:
                  // the whole catalogue laid out at once was a 150 ms task the
                  // moment the Store opened. The intrinsic size keeps the
                  // scrollbar honest before a card has been laid out once.
                  className={`relative rounded-xl border p-3 transition-all duration-300 [content-visibility:auto] [contain-intrinsic-size:auto_132px] ${
                    isInstalling ? "scale-[0.98]" : ""
                  } ${
                    isError
                      ? "border-red-500/30 bg-red-500/5"
                      : "border-white/10 bg-white/[0.02] hover:bg-white/[0.05]"
                  }`}
                  style={
                    (isInstalled || isSuccess) && !isError
                      ? { borderColor: `${BRAND_ORANGE}4d`, backgroundColor: `${BRAND_ORANGE}0d` }
                      : undefined
                  }
                >
                  <div className="flex gap-3">
                    <StoreAppIcon appId={app.id} name={app.name} color={app.color} />
                    <div className="flex-1 min-w-0">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1 min-w-0">
                            {/* The card is the way into the detail view, and
                                as a div with an onClick it was unreachable from
                                the keyboard: Tab landed on the Install button
                                inside it, so Enter would start an install while
                                the detail stayed out of reach. A stretched
                                button on the name — the Hermes store's shape —
                                keeps the whole card opening by mouse with
                                exactly ONE tab stop for it and nothing
                                interactive nested: a `role=button` on the card
                                itself would make its children presentational,
                                and VoiceOver then neither reaches the Install
                                button nor hears the heading. The install row
                                sits above the overlay. */}
                            <h3 className="font-medium text-sm min-w-0">
                              <button
                                type="button"
                                onClick={() => openDetail(app)}
                                data-app-open={app.id}
                                className="text-left w-full truncate cursor-pointer after:absolute after:inset-0 after:rounded-xl focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-white/40"
                              >
                                {app.name}
                              </button>
                            </h3>
                            {app.official && (
                              <span title={t("store.official")} aria-label={t("store.official")} className="shrink-0 inline-flex" style={{ color: BRAND_ORANGE_LIGHT }}>
                                <span className="material-symbols-rounded" style={{ fontSize: 14 }}>verified</span>
                              </span>
                            )}
                            {app.source === CLAWBOX_APP_SOURCE && (
                              <span title={t("store.clawboxApp")} aria-label={t("store.clawboxApp")} className="shrink-0 inline-flex" style={{ color: BRAND_ORANGE_LIGHT }}>
                                <span className="material-symbols-rounded" style={{ fontSize: 14 }}>deployed_code</span>
                              </span>
                            )}
                          </div>
                          <span className="block text-xs text-white/40 truncate">{app.plugin && `${tr("store.plugin", "Plugin")} · `}{categoryLabel(app.category)}</span>
                        </div>
                        <div className="flex flex-col items-end gap-0.5 shrink-0">
                          {/* Real downloads where the portal has them; an older one has only its install label. */}
                          {app.downloads !== undefined ? (
                            <span className="inline-flex items-center gap-0.5 text-[10px] text-white/40"
                              title={tr("store.downloadCount", "{count} downloads", { count: app.downloads.toLocaleString(locale) })}
                              aria-label={tr("store.downloadCount", "{count} downloads", { count: app.downloads.toLocaleString(locale) })}>
                              <span className="material-symbols-rounded" style={{ fontSize: 12 }} aria-hidden="true">download</span>
                              {compactCount.format(app.downloads)}
                            </span>
                          ) : app.installs && <span className="text-[10px] text-white/40">{app.installs}</span>}
                        </div>
                      </div>
                      <p className="text-xs text-white/50 mt-1 line-clamp-2">{app.description}</p>
                      <div className="mt-2 flex items-center gap-2 relative z-10">
                        {renderInstallButton(app, true)}
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* A load failure is its own state; "No apps found" is reserved for a
            successful fetch that genuinely matched nothing. The Installed view
            never fetches, so it keeps its own empty copy even after a failure. */}
        {!loading && loadError && category !== "Installed" && (
          <div className="text-center py-12">
            <span className="material-symbols-rounded text-white/30" style={{ fontSize: 40 }} aria-hidden="true">cloud_off</span>
            <p className="text-sm text-white/50 mt-2">{t("store.loadError")}</p>
            <button onClick={() => setAttempt(a => a + 1)}
              className="mt-3 px-4 py-1.5 rounded-lg text-sm font-medium transition-colors cursor-pointer"
              style={{ backgroundColor: `${BRAND_ORANGE}1a`, color: BRAND_ORANGE_LIGHT }}>
              {t("store.retry")}
            </button>
          </div>
        )}

        {/* "You haven't installed any apps yet" is only true when nothing is
            installed. A box whose desktop is full of apps the coding agent
            built has plenty installed and none of it on ClawHub, and telling
            that owner they have installed nothing is simply wrong. */}
        {!loading && displayApps.length === 0 && (category === "Installed" || !loadError) && (
          <div className="text-center py-12 text-white/40">
            <p className="text-sm" data-testid="store-empty-state">
              {category !== "Installed"
                ? t("store.noAppsFound")
                : installedAppIds.length === 0
                  ? t("store.noInstalledApps")
                  : search || apps.some(app => installedAppIds.includes(app.id))
                    // The Installed view is cut by the search box as well, so
                    // an empty list here is just as likely to mean "nothing
                    // you typed matched" — including a box whose installed
                    // apps ALL have store listings. Answering that with "these
                    // apps did not come from the store" states something the
                    // list does not show and that may be flatly untrue, so a
                    // search gets the answer every other tab gives it, and so
                    // does a kind filter that hides installed Store apps.
                    ? t("store.noAppsFound")
                    : tr(
                      "store.installedNotFromStore",
                      "The apps installed on this box did not come from the store — an app built here has no store listing.",
                    )}
            </p>
          </div>
        )}

        {/* Infinite-scroll sentinel + loading spinner. Only shown on the
            "All" view while there are still per-category pages to fetch. */}
        {category !== "Installed" && (nextCursor || (category === "All" && !search && pendingCategories.length > 0)) && (
          <div ref={sentinelRef} className="flex items-center justify-center py-6">
            {loadingMore && (
              <div className="w-5 h-5 border-2 border-white/20 rounded-full motion-safe:animate-spin" style={{ borderTopColor: BRAND_ORANGE }} />
            )}
          </div>
        )}
      </div>}
    </div>
  );
}

export type { StoreApp };
