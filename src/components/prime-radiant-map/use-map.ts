"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react";
import type { VaultGraph } from "@/lib/prime-radiant/graph";
import { isRelatedWeight, LINK_WEIGHT } from "@/lib/prime-radiant/graph-weights";
import { API, errorText, pageUrl, prJson, useStableT } from "../prime-radiant-ui";
import {
  DENSITY_FEWEST, DENSITY_KEY, GREY, LIST_LIMIT, MATCH_LABELS, SPIN_KEY,
  keepMap, keepSummary, keepVerified, keptMap, keptVerified, remember, remembered, rgb, summaries, summaryKey, toModel, warmStart,
  type Analysis, type Mode, type Model,
} from "./model";
import { STATE_DIM, STATE_HIDDEN, STATE_MATCH, STATE_SELECTED } from "./renderer-gl";
import { MapView } from "./view";

function prefersFlat(): boolean {
  return typeof window !== "undefined" && !!window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
}

/** What the Map draws into, held by the component that draws it. */
export interface MapParts {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  tipRef: RefObject<HTMLDivElement | null>;
  labelEls: RefObject<Map<number, HTMLSpanElement>>;
}

/** Everything the Map knows and does: the graph, the view that draws it, what is picked out, searched and hidden. */
export function useMap({ revision, onOpenPage, canvasRef, tipRef, labelEls }: { revision: number; onOpenPage: (path: string) => void } & MapParts) {
  const stableT = useStableT();
  const [data, setData] = useState<{ model: Model; analysis: Analysis | null } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [mode, setMode] = useState<Mode>(() => (prefersFlat() ? "2d" : "webgl"));
  const [colourMode, setColourMode] = useState<"domain" | "community">("domain");
  /** Hidden domains by name: a new revision may order the legend differently. */
  const [hiddenNames, setHiddenNames] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState("");
  const [resultsOpen, setResultsOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(() => keptMap()?.selectedId ?? null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [settled, setSettled] = useState(false);
  const [legendOpen, setLegendOpen] = useState(false);
  const [insightsOpen, setInsightsOpen] = useState(false);
  /** 0 keeps the most connected pages only, 100 every page; the middle is where a first visit starts. */
  const [density, setDensity] = useState(() => {
    const v = Number(remembered(DENSITY_KEY) ?? NaN);
    return Number.isInteger(v) && v >= 0 && v <= 100 ? v : 50;
  });
  /** The slow turn as it is now; a new view starts as the button last left it (stopped for an owner who prefers less motion). */
  const [spin, setSpin] = useState(() => {
    const v = remembered(SPIN_KEY);
    return v === null ? !prefersFlat() : v === "1";
  });
  /** Verified pages by path (the graph does not carry them): the slider never hides one. */
  const [verifiedFor, setVerifiedFor] = useState(() => keptVerified());
  /** Bumped when a summary arrives (they are kept outside React, in `summaries`). */
  const [, setSummaryArrived] = useState(0);
  /** The summary that could not be read, so the card stops saying it is reading. */
  const [summaryFailed, setSummaryFailed] = useState<string | null>(null);
  const viewRef = useRef<MapView | null>(null);
  /** Labels in the order they claim space: the selected page, then hubs by degree. */
  const labelOrder = useRef<number[]>([]);
  const labelWidths = useRef(new Map<number, number>());
  const analysisRef = useRef<Analysis | null>(null);
  const selectedRef = useRef<string | null>(null);
  const matchCursor = useRef(-1);
  /** The latest opener, so a new callback from the app never rebuilds the view. */
  const openRef = useRef(onOpenPage);
  useEffect(() => {
    openRef.current = onOpenPage;
  }, [onOpenPage]);

  const model = data?.model ?? null;
  const analysis = data?.analysis ?? null;
  const selected = model && selectedId !== null ? (model.index.get(selectedId) ?? null) : null;
  /** The hidden domains as indexes into this model's legend. */
  const hidden = useMemo(() => {
    const out = new Set<number>();
    model?.domains.forEach((d, k) => {
      if (hiddenNames.has(d)) out.add(k);
    });
    return out;
  }, [model, hiddenNames]);

  useEffect(() => {
    analysisRef.current = analysis;
    selectedRef.current = selectedId;
  }, [analysis, selectedId]);

  // The graph: fetched again when the vault changed; the same revision keeps what is on screen.
  useEffect(() => {
    const ctl = new AbortController();
    prJson<VaultGraph>(`${API}/graph`, { signal: ctl.signal })
      .then((g) => {
        if (ctl.signal.aborted) return;
        setError(null);
        setData((old) => {
          if (old && old.model.revision !== null && old.model.revision === g.revision) return old;
          return { model: toModel(g), analysis: keptMap()?.revision === g.revision ? keptMap()!.analysis : null };
        });
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError" || ctl.signal.aborted) return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [revision, reload, stableT]);

  // The verified pages, from the page list (500 a request) once the graph is in; unread, the slider ranks by connections alone.
  useEffect(() => {
    if (!model || verifiedFor?.revision === model.revision) return;
    const ctl = new AbortController();
    (async () => {
      const ids = new Set<string>();
      for (let offset = 0, total = 1; offset < total; ) {
        const got = await prJson<{ total: number; pages: Array<{ path: string }> }>(`${API}/pages?verified=true&limit=500&offset=${offset}`, { signal: ctl.signal });
        if (!Array.isArray(got?.pages) || got.pages.length === 0) break;
        for (const p of got.pages) ids.add(p.path);
        offset += got.pages.length;
        total = got.total;
      }
      if (ctl.signal.aborted) return;
      setVerifiedFor(keepVerified({ revision: model.revision, ids }));
    })().catch(() => {});
    return () => ctl.abort();
  }, [model, verifiedFor]);

  // The picked page's summary: asked for once it is picked, never with the graph (thousands of pages).
  useEffect(() => {
    if (!model || selectedId === null || !model.index.has(selectedId)) return;
    const key = summaryKey(model.revision, selectedId);
    if (summaries.has(key)) return;
    const ctl = new AbortController();
    prJson<{ summary?: unknown }>(`${pageUrl(`${API}/pages`, selectedId)}?view=summary`, { signal: ctl.signal })
      .then((answer) => {
        const text = typeof answer?.summary === "string" && answer.summary.trim() !== "" ? answer.summary.trim() : null;
        keepSummary(key, text);
        if (!ctl.signal.aborted) setSummaryArrived((k) => k + 1);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError" || ctl.signal.aborted) return;
        setSummaryFailed(key);
      });
    return () => ctl.abort();
  }, [model, selectedId]);

  // The view: one per graph and mode.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !model || model.n === 0 || mode === "none") return;
    const view = MapView.create(canvas, mode, {
      onHover(i, x, y) {
        setHovered(i);
        const tip = tipRef.current;
        if (tip) tip.style.transform = `translate(${Math.round(x + 14)}px, ${Math.round(y + 14)}px)`;
      },
      onSelect(i) {
        setSelectedId(i === null ? null : model.ids[i]);
      },
      onOpen(i) {
        openRef.current(model.ids[i]);
      },
      onFrame() {
        // A label shows only where it does not cover one placed before it.
        const out = [0, 0];
        const placed: number[] = [];
        for (const i of labelOrder.current) {
          const el = labelEls.current.get(i);
          if (!el) continue;
          const w = view?.project(i, out) ?? -1;
          let show = !(w < 0 || out[0] < 0 || out[1] < 0 || out[0] > canvas.clientWidth || out[1] > canvas.clientHeight);
          // Clear of its own dot, however near the camera flew.
          const lift = show && view ? Math.min(60, view.radius(i, w)) + 3 : 8;
          if (show) {
            let width = labelWidths.current.get(i);
            if (width === undefined) labelWidths.current.set(i, (width = el.offsetWidth));
            const x0 = out[0] - width / 2 - 2, x1 = out[0] + width / 2 + 2, y1 = out[1] - lift + 2, y0 = y1 - 16;
            for (let k = 0; k < placed.length && show; k += 4) {
              show = x1 < placed[k] || x0 > placed[k + 2] || y1 < placed[k + 1] || y0 > placed[k + 3];
            }
            if (show) placed.push(x0, y0, x1, y1);
          }
          el.style.opacity = show ? "1" : "0";
          if (show) el.style.transform = `translate(${Math.round(out[0])}px, ${Math.round(out[1] - lift)}px) translate(-50%, -100%)`;
        }
      },
      onCommunities(communities, insights) {
        setData((d) => (d && d.model === model && communities.length === model.n ? { ...d, analysis: { communities, insights } } : d));
      },
      onSettled: setSettled,
      // A drag, zoom, pan or flight stopped the turn: the button says so; the remembered choice stays the button's.
      onSpinStopped() {
        setSpin(false);
      },
      onContextLost() {
        setMode("2d");
      },
      onLayoutFailed() {
        // Nothing can place the pages: the page list stands in, as when no canvas draws.
        setMode("none");
      },
    });
    if (!view) {
      // This canvas cannot draw in this mode (known only once it is asked):
      // a fresh canvas draws flat, or the page list stands in.
      setMode(mode === "webgl" ? "2d" : "none");
      return;
    }
    viewRef.current = view;
    const warm = warmStart(model, mode);
    view.load({ n: model.n, ends: model.ends, weights: model.weights, groups: model.domainOf, degree: model.degree, sizes: model.sizes }, warm);
    const kept = keptMap();
    if (kept && kept.revision === model.revision && kept.kind === mode) view.restoreCamera(kept.camera);
    return () => {
      // Left before the layout said anything: every page is still at the origin, and pages with no
      // edge between them, started there together, could never part. Keep the last good picture.
      if (view.hasPositions) {
        keepMap({
          revision: model.revision,
          kind: mode,
          ids: model.ids,
          positions: view.positions().slice(),
          settled: view.settled,
          camera: view.camera(),
          analysis: analysisRef.current,
          selectedId: selectedRef.current,
        });
      }
      view.dispose();
      viewRef.current = null;
    };
  }, [mode, model, canvasRef, tipRef, labelEls]);

  const colours = useMemo(() => {
    if (!model) return null;
    const out = new Uint8Array(model.n * 4);
    const comm = colourMode === "community" ? analysis?.communities : null;
    const size = new Int32Array(model.n);
    if (comm) for (let i = 0; i < model.n; i++) size[comm[i]]++;
    const domainRgb = model.domains.map((d, k) => (d === "" ? GREY : rgb(k)));
    for (let i = 0; i < model.n; i++) {
      const c = comm ? (size[comm[i]] > 1 ? rgb(comm[i]) : GREY) : domainRgb[model.domainOf[i]];
      out.set([c[0], c[1], c[2], 255], i * 4);
    }
    return out;
  }, [model, colourMode, analysis]);

  const needle = useDeferredValue(query.trim().toLowerCase());
  const matches = useMemo(() => {
    if (!model || needle === "") return null;
    const out: number[] = [];
    for (let i = 0; i < model.n; i++) {
      if (!hidden.has(model.domainOf[i]) && model.haystack[i].includes(needle)) out.push(i);
    }
    return out.sort((a, b) => model.degree[b] - model.degree[a] || a - b);
  }, [model, needle, hidden]);

  /** This revision's verified pages, else the last set known (a newer revision, a list that could not be read). */
  const verified = useMemo(() => {
    const out: number[] = [];
    if (!model || !verifiedFor) return out;
    for (const id of verifiedFor.ids) {
      const i = model.index.get(id);
      if (i !== undefined) out.push(i);
    }
    return out;
  }, [model, verifiedFor]);

  // Only shows and hides pages: the layout (every page) and the camera stay as they are on every step.
  const densityNow = useDeferredValue(density);
  /**
   * The pages the slider keeps: the most connected, every verified page, and the picked page with its
   * neighbours. Until some verified list is known (still reading, or it could not be read) every page shows.
   */
  const shown = useMemo(() => {
    if (!model) return null;
    const keep = model.n > DENSITY_FEWEST && verifiedFor ? Math.round(DENSITY_FEWEST * Math.pow(model.n / DENSITY_FEWEST, densityNow / 100)) : model.n;
    const out = new Uint8Array(model.n);
    for (let i = 0; i < model.n; i++) out[i] = model.rank[i] < keep ? 1 : 0;
    for (const i of verified) out[i] = 1;
    if (selected !== null) {
      out[selected] = 1;
      for (let k = model.offsets[selected]; k < model.offsets[selected + 1]; k++) out[model.adj[k]] = 1;
    }
    return out;
  }, [model, densityNow, verified, verifiedFor, selected]);

  const states = useMemo(() => {
    if (!model || !shown) return null;
    const s = new Uint8Array(model.n);
    const focus = selected !== null || matches !== null;
    for (let i = 0; i < model.n; i++) s[i] = hidden.has(model.domainOf[i]) || !shown[i] ? STATE_HIDDEN : focus ? STATE_DIM : 0;
    const light = (i: number, flag: number) => {
      if (!(s[i] & STATE_HIDDEN)) s[i] = flag;
    };
    if (selected !== null) {
      for (let k = model.offsets[selected]; k < model.offsets[selected + 1]; k++) light(model.adj[k], STATE_MATCH);
      light(selected, STATE_SELECTED);
    } else if (matches) {
      for (const i of matches) light(i, STATE_MATCH);
    }
    return s;
  }, [model, selected, matches, hidden, shown]);

  /** The edges between shown pages, and how many pages, links and related hints are on screen. */
  const edges = useMemo(() => {
    if (!model || !shown) return null;
    const on = (i: number) => shown[i] === 1 && !hidden.has(model.domainOf[i]);
    let pages = 0, links = 0, related = 0;
    for (let i = 0; i < model.n; i++) if (on(i)) pages++;
    const visible: number[] = [];
    const weak: number[] = [];
    const lit: number[] = [];
    for (let e = 0; e < model.ends.length / 2; e++) {
      const a = model.ends[e * 2], b = model.ends[e * 2 + 1];
      if (!on(a) || !on(b)) continue;
      const w = model.weights[e];
      if (w >= LINK_WEIGHT) links++;
      else if (isRelatedWeight(w)) related++;
      // A related hint (a shared topic or domain, not a link) is drawn fainter.
      (isRelatedWeight(w) ? weak : visible).push(a, b);
      if (selected !== null && (a === selected || b === selected)) lit.push(a, b);
    }
    return { visible: Uint32Array.from(visible), lit: Uint32Array.from(lit), weak: Uint32Array.from(weak), pages, links, related };
  }, [model, hidden, selected, shown]);

  // Hand the view what React decided. Declared after the view's own effect, so a new view gets all three.
  useEffect(() => {
    if (colours) viewRef.current?.setColors(colours);
  }, [colours, mode, model]);
  useEffect(() => {
    if (states) viewRef.current?.setStates(states);
  }, [states, mode, model]);
  useEffect(() => {
    if (edges) viewRef.current?.setEdges(edges.visible, edges.lit, edges.weak);
  }, [edges, mode, model]);
  useEffect(() => {
    viewRef.current?.setSpin(spin);
  }, [spin, mode, model]);
  useEffect(() => {
    matchCursor.current = -1;
    // Typing only looks: the turn stops when a result is picked.
    if (matches && matches.length > 0) viewRef.current?.flyTo(matches.slice(0, 500), false);
  }, [matches]);

  const labels = useMemo(() => {
    if (!model || !shown) return [];
    const first = [...(selected !== null ? [selected] : []), ...(matches ?? []).filter((i) => shown[i]).slice(0, MATCH_LABELS).filter((i) => i !== selected)];
    return [...first, ...model.hubs.filter((i) => shown[i] && !hidden.has(model.domainOf[i]) && !first.includes(i))];
  }, [model, hidden, selected, matches, shown]);
  useEffect(() => {
    labelOrder.current = labels;
    labelWidths.current.clear();
    viewRef.current?.invalidate();
  }, [labels]);

  const listed = useMemo(() => {
    if (!model) return [];
    return Array.from({ length: model.n }, (_, i) => i)
      .sort((a, b) => model.degree[b] - model.degree[a] || model.titles[a].localeCompare(model.titles[b]))
      .slice(0, LIST_LIMIT);
  }, [model]);

  /** Pick a page out and bring it into view. */
  const focusNode = (i: number) => {
    if (!model) return;
    setResultsOpen(false);
    setSelectedId(model.ids[i]);
    viewRef.current?.flyTo([i]);
  };

  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      setQuery("");
      setResultsOpen(false);
      return;
    }
    if (e.key !== "Enter" || !matches || matches.length === 0) return;
    e.preventDefault();
    matchCursor.current = (matchCursor.current + 1) % matches.length;
    focusNode(matches[matchCursor.current]);
  };

  const onCanvasKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    const view = viewRef.current;
    if (!view || !model) return;
    const step: Record<string, [number, number]> = { ArrowLeft: [-24, 0], ArrowRight: [24, 0], ArrowUp: [0, -24], ArrowDown: [0, 24] };
    if (e.key === "Enter" && selected !== null) onOpenPage(model.ids[selected]);
    // With nothing picked out, Escape is focus mode's (the Map's own key handler below).
    else if (e.key === "Escape" && selected !== null) setSelectedId(null);
    else if (step[e.key]) view.orbit(...step[e.key]);
    else if (e.key === "+" || e.key === "=") view.zoomBy(0.85);
    else if (e.key === "-" || e.key === "_") view.zoomBy(1 / 0.85);
    else if (e.key === "0") view.resetView();
    else return;
    e.preventDefault();
  };

  // Remembered from the change itself, never from inside a state updater.
  const changeDensity = (v: number) => {
    setDensity(v);
    remember(DENSITY_KEY, String(v));
  };
  const toggleSpin = () => {
    setSpin(!spin);
    remember(SPIN_KEY, spin ? "0" : "1");
  };
  const showDomain = (name: string, on: boolean) => setHiddenNames((h) => {
    const next = new Set(h);
    if (on) next.delete(name);
    else next.add(name);
    return next;
  });

  return {
    model, analysis, error, reload: () => { setError(null); setReload((r) => r + 1); }, mode, settled,
    colourMode, setColourMode, hidden, showDomain,
    needle, query, setQuery, resultsOpen, setResultsOpen, matches, focusNode, onSearchKey,
    selected, clear: () => setSelectedId(null), hovered, summaryFailed,
    legendOpen, setLegendOpen, insightsOpen, setInsightsOpen,
    density, changeDensity, spin, toggleSpin, edges, labels, listed,
    onCanvasKey, fit: () => viewRef.current?.resetView(),
    // The drags and the wheel, for the assistant: a share of the picture each way, and how near it is by now.
    zoomBy: (factor: number) => viewRef.current?.zoomBy(factor),
    turn: (dx: number, dy: number) => viewRef.current?.orbit(dx, dy),
    move: (dx: number, dy: number) => viewRef.current?.pan(dx * (canvasRef.current?.clientWidth ?? 0), dy * (canvasRef.current?.clientHeight ?? 0)),
    nearness: () => viewRef.current?.nearness ?? null,
    placed: () => viewRef.current?.hasPositions ?? false,
    flying: () => viewRef.current?.flying ?? false,
    /** The titles drawn beside their pages now: a name another one covers, or off the picture, is not. */
    named: () => labels.filter((i) => Number(labelEls.current.get(i)?.style.opacity || 0) > 0),
  };
}
export type MapHands = ReturnType<typeof useMap>;
