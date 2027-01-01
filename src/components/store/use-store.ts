"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { categoryLabelFromKey } from "@/lib/hermes-skill-facets";
import { useTr } from "@/lib/i18n-floor";
import { isClawboxListing, mergeStoreCategories } from "@/lib/store-categories";
import { AGENT_ROLES_PAGE, MY_SKILLS_PAGE, STORE_API, STORE_PAGE_LIMIT, apiToStoreApp, ofKind, sortApps, type ApiApp, type ApiCategory, type ApiResponse, type KindFilter, type SortBy, type StoreApp } from "./model";

/** The catalogue: what is asked of the Store for the chosen page, its next pages, and the installed apps' own rows. */
export function useStore(installedAppIds: string[], /** The grid is off the screen while one app is open: its sentinel comes back with it. */ away: boolean, /** Just under the grid: seen, it asks for the next page. */ sentinelRef: RefObject<HTMLDivElement | null>) {
  const tr = useTr();
  const [search, setSearch] = useState("");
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
  const loadMoreControllerRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (category === "Installed" || category === AGENT_ROLES_PAGE || category === MY_SKILLS_PAGE) return;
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
    if (!sentinel) return;
    // The page is what scrolls (the kit's frame), not this list.
    const root = sentinel.closest(".k-main");
    if (pendingCategories.length === 0 && !nextCursor) return;
    const obs = new IntersectionObserver((entries) => {
      if (entries.some(e => e.isIntersecting)) {
        loadMoreRef.current();
      }
    }, { root, rootMargin: "400px" });
    obs.observe(sentinel);
    return () => obs.disconnect();
    // away/category: the grid (and its sentinel) remounts after a
    // detail view or the Installed tab, with the same cursor.
  }, [pendingCategories.length, nextCursor, away, category, sentinelRef]);

  // Cancel any in-flight load-more when the category/search filter changes
  // — those filters reset `pendingCategories` upstream, and a stale
  // response slipping into `setApps` would mix the old filter's apps in.
  useEffect(() => {
    return () => {
      loadMoreControllerRef.current?.abort();
      loadMoreControllerRef.current = null;
    };
  }, [category, search, kind, showAll]);

  // ClawHub stamps category ids on apps that its own categories list omits
  // ("ai" on thousands of them), so an unlisted id gets a readable label
  // instead of the raw slug. Used by the cards and the detail view alike.
  // The Store names its kinds in English; the ones known here are said in the owner's language.
  const named = (id: string, name: string) => tr(`st.of.${id.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())}`, name);
  const categoryLabel = (id: string) => named(id, categories.find(c => c.id === id)?.name || categoryLabelFromKey(id));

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

  return {
    search, setSearch, category, setCategory, categories: categories.map((c) => ({ ...c, name: named(c.id, c.name) })), categoryLabel, kind, setKind, sortBy, setSortBy: handleSortChange, showAll, setShowAll,
    apps, shown: displayApps, loading, loadingMore, loadError, retry: () => setAttempt((a) => a + 1), totalApps, answeredKind, loadMore,
    more: category !== "Installed" && !!(nextCursor || (category === "All" && !search && pendingCategories.length > 0)),
  };
}
export type Store = ReturnType<typeof useStore>;
