"use client";

import { useEffect, useId, useRef, type KeyboardEvent, type RefObject } from "react";
import { useT } from "@/lib/i18n";
import { Button, Icon, Loading, SearchBox, Segments, Slider, State } from "./kit";
import { CHIPS, GREY, LIST_LIMIT, css, rgb, summaries, summaryKey } from "./prime-radiant-map/model";
import { useMap, type MapHands } from "./prime-radiant-map/use-map";

export { toModel } from "./prime-radiant-map/model";

/**
 * Map: the vault as a 3D knowledge graph.
 *
 * Every page is a node (sized by how connected it is, coloured by domain or
 * by Louvain community) and every link or shared source an edge. The layout
 * runs in a Web Worker, the picture in WebGL2 (prime-radiant-map/); without
 * WebGL2, or for an owner who asked for less motion, it is a still 2D
 * canvas, and a screen reader gets the pages as a list.
 *
 * Hover names a page, a click picks it out with its neighbours and says what
 * it is about (its summary, asked for only then), a double click (or Enter)
 * opens it. One row above the map: the search box (it lights up matching
 * pages and flies there), the colouring and the fit button. On the map
 * itself, folded away until asked for: the domain legend (a click hides or
 * shows a domain) and what is worth a look — orphans, hubs and bridges.
 *
 * The sky stays dark in both themes: the pages are lights on it.
 *
 * Loaded lazily by PrimeRadiantApp, so none of this weighs on the other pages.
 */
interface Props {
  revision: number;
  onOpenPage: (path: string) => void;
  onIngest: () => void;
  /** Focus mode: the app hides its own list, the Map its row and chips. */
  focusMode?: boolean;
  onFocusModeChange?: (on: boolean) => void;
  /** Everything the Map knows and does, for the assistant (radiant-window.ts). */
  handsRef?: RefObject<MapHands | null>;
}

export default function PrimeRadiantMap({ revision, onOpenPage, onIngest, focusMode = false, onFocusModeChange, handsRef }: Props) {
  const { t } = useT();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const labelEls = useRef(new Map<number, HTMLSpanElement>());
  const legendToggle = useRef<HTMLButtonElement>(null);
  const insightsToggle = useRef<HTMLButtonElement>(null);
  const map = useMap({ revision, onOpenPage, canvasRef, tipRef, labelEls });
  // As last drawn: handed out again after every drawing, once `useMap` has told the view of it.
  useEffect(() => {
    if (!handsRef) return;
    handsRef.current = map;
    return () => { handsRef.current = null; };
  });
  const { model, mode, edges, matches, selected: card, hovered, hidden, colourMode, analysis } = map;
  const legendId = useId();
  const insightsId = useId();
  const title = <h2 className="k-sr">{t("primeRadiant.tab.map")}</h2>;

  if (map.error && !model) {
    return <State icon="cloud_off" alert title={t("primeRadiant.map.unread")} testId="prime-radiant-map-error" action={<Button kind="main" icon="refresh" onClick={map.reload}>{t("primeRadiant.retry")}</Button>}>{map.error}</State>;
  }
  if (!model) return <div data-testid="prime-radiant-map-loading"><Loading label={t("primeRadiant.map.loading")} rows={4} /></div>;
  if (model.n === 0) {
    return <State icon="hub" title={t("primeRadiant.map.emptyTitle")} testId="prime-radiant-map-empty" action={<Button kind="main" icon="note_add" onClick={onIngest}>{t("primeRadiant.browse.addDocuments")}</Button>}>{t("primeRadiant.map.emptyBody")}</State>;
  }

  const domainLabel = (d: string) => (d === "" ? t("primeRadiant.map.noDomain") : d);
  const insights = analysis?.insights ?? null;
  const groups: Array<{ key: string; label: string; hint: string; nodes: number[] }> = insights
    ? [
        { key: "orphans", label: t("primeRadiant.map.orphans"), hint: t("primeRadiant.map.orphansHint"), nodes: insights.orphans },
        { key: "hubs", label: t("primeRadiant.map.hubs"), hint: t("primeRadiant.map.hubsHint"), nodes: insights.hubs },
        { key: "bridges", label: t("primeRadiant.map.bridges"), hint: t("primeRadiant.map.bridgesHint"), nodes: insights.bridges },
      ]
    : [];
  const cardKey = card !== null ? summaryKey(model.revision, model.ids[card]) : null;
  /** Undefined while it is being read; null when the page has none (or it could not be read). */
  const cardSummary = cardKey === null ? null : summaries.has(cardKey) ? summaries.get(cardKey)! : map.summaryFailed === cardKey ? null : undefined;
  const dot = (k: number) => <span className="pr-dot" style={{ background: css(model.domains[k] === "" ? GREY : rgb(k)) }} aria-hidden="true" />;
  /** Some pages are off the canvas (the slider or a hidden domain): the chip says how many of all are shown. */
  const partial = mode !== "none" && edges !== null && edges.pages < model.n;
  const densityText = t("primeRadiant.map.densityValue", { shown: edges?.pages ?? model.n, total: model.n });
  // Escape folds an overlay away and hands the focus back to the button that opened it.
  const onLegendKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    map.setLegendOpen(false);
    legendToggle.current?.focus();
  };
  const onInsightsKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape") return;
    e.stopPropagation();
    map.setInsightsOpen(false);
    insightsToggle.current?.focus();
  };

  return (
    <div
      className="pr-map"
      data-testid="prime-radiant-map"
      data-mode={mode}
      data-focus={focusMode || undefined}
      // Escape that nothing inside took (a picked page, an open legend) leaves focus mode.
      onKeyDown={(e) => {
        if (focusMode && e.key === "Escape" && !e.defaultPrevented) onFocusModeChange?.(false);
      }}
    >
      {title}
      <div className="k-tools pr-map-tools" hidden={focusMode} data-testid="prime-radiant-map-toolbar">
        <div className="pr-map-find" onFocus={() => map.setResultsOpen(true)} onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) map.setResultsOpen(false); }}>
          <SearchBox value={map.query} label={t("primeRadiant.map.search")} clear={t("primeRadiant.home.clear")} onChange={(next) => { map.setQuery(next); map.setResultsOpen(true); }} onKeyDown={map.onSearchKey} testId="prime-radiant-map-search" />
          {matches && map.resultsOpen && (
            <div
              className="pr-found"
              // A press here keeps the field focused, so its blur does not close the list under the click.
              onMouseDown={(e) => e.preventDefault()}
              data-testid="prime-radiant-map-results"
            >
              <p className="k-small" role="status" aria-live="polite" data-testid="prime-radiant-map-match-count">
                {matches.length > 0 ? t("primeRadiant.map.matches", { n: matches.length }) : t("primeRadiant.map.noMatches")}
              </p>
              <ul>
                {matches.slice(0, 8).map((i) => (
                  <li key={i}>
                    <button
                      type="button"
                      // The list closes with this button in it: the keyboard goes back to the field first.
                      onClick={(e) => { e.currentTarget.closest(".pr-map-find")?.querySelector("input")?.focus(); map.focusNode(i); }}
                      data-testid="prime-radiant-map-result"
                    >
                      {dot(model.domainOf[i])}<span>{model.titles[i]}</span><span className="k-small">{domainLabel(model.domains[model.domainOf[i]])}</span>
                    </button>
                  </li>
                ))}
              </ul>
              {matches.length > 8 && <p className="k-small" data-testid="prime-radiant-map-results-more">{t("primeRadiant.map.more", { n: matches.length - 8 })}</p>}
            </div>
          )}
        </div>
        <Segments label={t("primeRadiant.map.colourBy")} value={colourMode} onPick={map.setColourMode}
          options={[
            { id: "domain", label: t("primeRadiant.map.byDomain"), testId: "prime-radiant-map-colour-domain" },
            { id: "community", label: t("primeRadiant.map.byCommunity"), disabled: !analysis, testId: "prime-radiant-map-colour-community" },
          ]} />
        <Button only icon="fit_screen" onClick={map.fit} title={t("primeRadiant.map.resetView")} aria-label={t("primeRadiant.map.resetView")} testId="prime-radiant-map-fit" />
      </div>

      <div className="pr-sky">
        {mode !== "none" && (
          <canvas
            key={mode}
            ref={canvasRef}
            // The view sets the pointer itself (a hand over a page, a move cross while dragging):
            // never the grab hand, which cursor themes such as DMZ-White do not draw at all.
            tabIndex={0}
            role="application"
            aria-label={t("primeRadiant.map.canvas", { n: model.n })}
            onKeyDown={map.onCanvasKey}
            data-testid="prime-radiant-map-canvas"
          />
        )}
        <div className="pr-names" aria-hidden="true">
          {map.labels.map((i) => (
            <span
              key={i}
              ref={(el) => {
                if (el) labelEls.current.set(i, el);
                else labelEls.current.delete(i);
              }}
              data-picked={i === card ? "" : undefined}
            >
              {model.titles[i]}
            </span>
          ))}
          <div ref={tipRef} className="pr-tip" hidden={hovered === null} data-testid="prime-radiant-map-tooltip">
            {hovered !== null && hovered < model.n && <><p>{model.titles[hovered]}</p><p className="k-small">{domainLabel(model.domains[model.domainOf[hovered]])}</p></>}
          </div>
        </div>

        <div className="pr-map-says" hidden={focusMode} data-testid="prime-radiant-map-status">
          <span>
            {partial
              ? t("primeRadiant.map.summaryShown", { pages: edges.pages, totalPages: model.n, links: edges.links, totalLinks: model.links })
              : t("primeRadiant.map.summary", { pages: model.n, links: model.links })}
            {model.related > 0 && (
              <span title={t("primeRadiant.map.relatedHint")} data-testid="prime-radiant-map-related">
                {" · "}
                {partial ? t("primeRadiant.map.relatedShown", { n: edges.related, total: model.related }) : t("primeRadiant.map.related", { n: model.related })}
              </span>
            )}
          </span>
          {!map.settled && mode !== "none" && <span role="status"><Icon name="progress_activity" spin />{t("primeRadiant.map.arranging")}</span>}
          {mode === "2d" && <span>{t("primeRadiant.map.flat")}</span>}
          {model.truncated && <span>{t("primeRadiant.map.truncated", { n: model.n })}</span>}
        </div>
        {mode === "none" && <p className="pr-map-none">{t("primeRadiant.map.noCanvas")}</p>}

        {/* The slider, the turn and focus mode: on the map in focus mode too; a picked page's card sits under them. */}
        <div className="pr-map-controls" data-testid="prime-radiant-map-controls">
          {mode !== "none" && (
            <label className="pr-float" title={densityText}>
              <Icon name="filter_list" />
              <span className="k-sr">{t("primeRadiant.map.density")}</span>
              <Slider min={0} max={100} step={1} value={map.density} onChange={(e) => map.changeDensity(Number(e.target.value))} aria-valuetext={densityText} testId="prime-radiant-map-density" />
            </label>
          )}
          {mode === "webgl" && (
            <Button only small icon={map.spin ? "sync" : "sync_disabled"} onClick={map.toggleSpin} aria-label={t(map.spin ? "primeRadiant.map.spinOn" : "primeRadiant.map.spinOff")} title={t(map.spin ? "primeRadiant.map.spinOn" : "primeRadiant.map.spinOff")} testId="prime-radiant-map-spin" />
          )}
          {onFocusModeChange && (
            <Button only small icon={focusMode ? "close_fullscreen" : "open_in_full"} onClick={() => onFocusModeChange(!focusMode)} aria-label={t(focusMode ? "primeRadiant.map.focusOff" : "primeRadiant.map.focusOn")} title={t(focusMode ? "primeRadiant.map.focusOff" : "primeRadiant.map.focusOn")} testId="prime-radiant-map-focus" />
          )}
        </div>
        {card !== null && (
          <div className="pr-card" data-testid="prime-radiant-map-selected">
            <div className="pr-card-top">
              {dot(model.domainOf[card])}
              <p className="k-sec-title">{model.titles[card]}</p>
              <Button kind="quiet" small only icon="close" onClick={map.clear} aria-label={t("primeRadiant.map.close")} title={t("primeRadiant.map.close")} />
            </div>
            <p className="k-small">{domainLabel(model.domains[model.domainOf[card]])} · {t("primeRadiant.map.connections", { n: model.degree[card] })} · {t("primeRadiant.map.sources", { n: model.sources[card] })}</p>
            {cardSummary === undefined && <p className="k-small" role="status" data-testid="prime-radiant-map-summary-loading"><Icon name="progress_activity" spin /> {t("primeRadiant.map.summaryLoading")}</p>}
            {typeof cardSummary === "string" && <p className="pr-card-about" data-testid="prime-radiant-map-summary">{cardSummary}</p>}
            <Button kind="main" title={model.ids[card]} onClick={() => onOpenPage(model.ids[card])} testId="prime-radiant-map-open">{t("primeRadiant.map.open")}</Button>
          </div>
        )}

        <div className="pr-map-corner" data-at="start" hidden={focusMode}>
          {map.legendOpen && (
            <div id={legendId} className="pr-over" role="group" aria-label={t("primeRadiant.map.domains")} onKeyDown={onLegendKey} data-testid="prime-radiant-map-legend">
              <p className="k-small">{t("primeRadiant.map.legendHelp")}</p>
              <div className="pr-links">
                {model.domains.map((d, k) => {
                  const off = hidden.has(k);
                  return (
                    <button
                      key={d || "-"} type="button" className="pr-chip" aria-pressed={!off} data-faint={colourMode !== "domain" ? "" : undefined}
                      title={t("primeRadiant.map.toggleDomain", { domain: domainLabel(d) })}
                      onClick={() => map.showDomain(d, off)}
                      data-testid="prime-radiant-map-domain"
                    >
                      {dot(k)}{domainLabel(d)} <span className="k-small">{model.domainSize[k]}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <button ref={legendToggle} type="button" className="pr-float" aria-expanded={map.legendOpen} aria-controls={map.legendOpen ? legendId : undefined} onClick={() => map.setLegendOpen((o) => !o)} data-testid="prime-radiant-map-legend-toggle">
            <Icon name="palette" />{t("primeRadiant.map.domains")} {model.domains.length}
            {hidden.size > 0 && <span> · {t("primeRadiant.map.hiddenDomains", { n: hidden.size })}</span>}
          </button>
        </div>

        <p className="pr-map-hint" hidden={focusMode}>{t(mode === "webgl" ? "primeRadiant.map.hint" : "primeRadiant.map.hintFlat")}</p>

        <div className="pr-map-corner" data-at="end" hidden={focusMode}>
          {map.insightsOpen && insights && (
            <section id={insightsId} className="pr-over" aria-label={t("primeRadiant.map.insights")} onKeyDown={onInsightsKey} data-testid="prime-radiant-map-insights">
              {groups.map((g) => (
                <div key={g.key} data-testid={`prime-radiant-map-insight-${g.key}`}>
                  <h3 className="k-sec-title">{g.label} <span className="k-small">{g.nodes.length}</span></h3>
                  <p className="k-small">{g.hint}</p>
                  <div className="pr-links">
                    {g.nodes.length === 0 && <span className="k-small">{t("primeRadiant.map.none")}</span>}
                    {g.nodes.slice(0, CHIPS).map((i) => <button key={i} type="button" className="pr-chip" onClick={() => map.focusNode(i)} title={model.titles[i]}>{model.titles[i]}</button>)}
                    {g.nodes.length > CHIPS && <span className="k-small">{t("primeRadiant.map.more", { n: g.nodes.length - CHIPS })}</span>}
                  </div>
                </div>
              ))}
            </section>
          )}
          <button ref={insightsToggle} type="button" className="pr-float" aria-expanded={map.insightsOpen && !!insights} aria-controls={map.insightsOpen && insights ? insightsId : undefined} disabled={!insights} title={insights ? t("primeRadiant.map.insightsHint") : t("primeRadiant.map.arranging")} onClick={() => map.setInsightsOpen((o) => !o)} data-testid="prime-radiant-map-insights-toggle">
            <Icon name="lightbulb" />{t("primeRadiant.map.insights")}
          </button>
        </div>
      </div>

      <div className={mode === "none" ? "pr-map-list" : "k-sr"} data-testid="prime-radiant-map-list">
        <h3 className="k-small">{t("primeRadiant.map.list")}</h3>
        <ul>
          {map.listed.map((i) => (
            <li key={i}>
              <button type="button" className="pr-link" onClick={() => onOpenPage(model.ids[i])}>
                {model.titles[i]} — {domainLabel(model.domains[model.domainOf[i]])}, {t("primeRadiant.map.connections", { n: model.degree[i] })}
              </button>
            </li>
          ))}
        </ul>
        {model.n > LIST_LIMIT && <p className="k-small">{t("primeRadiant.map.listMore", { n: model.n - LIST_LIMIT })}</p>}
      </div>
    </div>
  );
}
