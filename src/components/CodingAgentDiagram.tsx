"use client";

/**
 * The agents at work, as a chart — the FIRST thing the Coding Agent app shows
 * (the owner's brief, 2026-10-12: "when you open it we first must see the
 * agents, like a chart; more visual, less text; when we click a reviewer,
 * worker or any agent we see what it is doing at this moment").
 *
 * One node per real agent (src/lib/coding-agent-graph.ts): a team's planner
 * and the lead's turns on the root row, a lane per task with its workers (an
 * attempt is a new worker) and reviewers left to right, dependents hanging
 * under the task they wait for; or one run and the helpers it sent out. A
 * node is a role glyph, a short label, and its state twice — the colour of
 * its ring and the icon on its badge — so the chart reads without colour too.
 * The ones at work pulse (`ct-art-live`) and the edge into them flows
 * (`ct-art-flow`, stepped by `useSteppedFlow` in src/lib/coding-agent-flow.ts); both rules
 * live under `prefers-reduced-motion: no-preference`, so with motion off the
 * chart is the same chart, still.
 *
 * Every node is a BUTTON with the agent's full name and state. One of them is
 * in the tab order at a time (a roving tab stop); the arrow keys move between
 * them as they are drawn, Home and End to the first and the last. Click,
 * Enter or Space opens what that agent is doing NOW beside the chart — or
 * under it, as a sheet, in a narrow window — and the panel follows the
 * arrows while it is open. Escape closes it and gives focus back to the node.
 *
 * Nothing here polls. The chart is drawn from what its host already reads on
 * its own beat (the app's live poll, which the Team page draws from) and redraws with it, so
 * the open panel is as fresh as the page.
 */

import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { useT } from "@/lib/i18n";
import { holdsResumableSession, isHeld, isLive } from "@/lib/coding-agent-status";
import {
  AGENT_STATES,
  FINAL_LANE,
  GEOMETRY,
  GEOMETRY_COMPACT,
  GEOMETRY_COMPACT_MACHINE,
  GEOMETRY_MACHINE,
  HELPERS_PER_ROW,
  HELPERS_PER_ROW_COMPACT,
  directionOfKey,
  isActiveState,
  layoutGraph,
  neighbourOf,
  runGraph,
  taskProgress,
  teamGraph,
  teamHasMachines,
  tokensByRole,
  type AgentNode,
  type AgentState,
  type GraphRun,
} from "@/lib/coding-agent-graph";
import type { RunMessage } from "@/lib/coding-run-messages";
import { CODING_PROVIDERS, CODING_PROVIDER_NAME_KEY, isCodingProvider, type CodingProvider } from "@/lib/coding-provider";
import { codingModelName, memberModelFields, runModelId } from "@/lib/coding-model-names";
import type { TeamTaskView, TeamView } from "./CodingTeamPage";
import { useSteppedFlow } from "@/lib/coding-agent-flow";
import CodingRunTimeline, { describeStep } from "./CodingRunTimeline";
import { Button, Fold, Icon, Note } from "./kit";
import "./coding/coding.css";
import { dispatchOpenChat } from "@/lib/ui-events";
import { boxNowMs } from "@/lib/box-clock";
import { saidBy } from "@/lib/failure-words";

/** What the chart and its panel read of a run — the app's own `Run` has all of it. */
export interface DiagramRun extends GraphRun {
  task: string;
  source?: "agent" | "owner";
  startedAt: number;
  completedAt: number | null;
  numTurns?: number;
  filesTouched?: string[];
  progress?: string[];
  progressAt?: number[];
  summary?: string | null;
  error?: string | null;
  messages?: RunMessage[];
  /** What answered, every model billed, and what it was started with — the node's model chip (`nodeModelId`). */
  model?: string | null;
  modelsUsed?: string[];
  requestedModel?: string | null;
}

export type DiagramSource =
  | { kind: "team"; team: TeamView }
  | { kind: "run"; run: DiagramRun };

/**
 * Below this width (px) the panel opens under the chart, as a sheet, instead of
 * beside it — and above it too whenever the chart would not fit beside the
 * panel, so the panel never covers or squeezes the chart it describes.
 */
export const SHEET_BELOW = 640;
/** The panel's width beside the chart (21rem), and the gap between them. */
const PANEL_WIDTH = 336;
const PANEL_GAP = 16;
/** Below this width the chart is drawn closer together. */
export const COMPACT_BELOW = 520;
/** How many of an agent's newest steps the panel lists. */
export const PANEL_STEPS = 10;
/** How many changed files the panel names before it counts the rest. */
const PANEL_FILES = 6;

/** Each state's colour, in the theme's own values: the theme's own light for
 *  work, its good / warn / bad for how it came out. A finished agent nobody
 *  judged is blue: done, not yet accepted. */
export const STATE_COLOR: Record<AgentState, string> = {
  queued: "var(--k-ink-3)",
  working: "var(--k-ring)",
  reviewing: "var(--k-ring)",
  accepted: "var(--k-good)",
  rejected: "var(--k-warn)",
  failed: "var(--k-bad)",
  done: "var(--k-blue)",
};
/** The arrow from a task to the one that waits for it. */
const WAITS = "var(--k-ink-2)";

/** …and its icon, so a state never rests on colour alone. */
export const STATE_ICON: Record<AgentState, string> = {
  queued: "schedule",
  working: "progress_activity",
  reviewing: "visibility",
  accepted: "verified",
  rejected: "thumb_down",
  failed: "error",
  done: "check",
};

const ROLE_ICON: Record<AgentNode["role"], string> = {
  planner: "checklist",
  lead: "flag",
  worker: "code",
  reviewer: "rate_review",
  run: "smart_toy",
  helper: "support_agent",
};

/** The width an element is drawn at, followed as the window is resized; 0 until measured. */
function useMeasuredWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(el.getBoundingClientRect().width);
    read();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

/** "12s" / "3m 4s" / "2h 5m" — the run page's own way of saying how long. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total}s`;
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m ${total % 60}s`;
}

/** 1.3M, 48k, 950 — the runs list's way of writing tokens. */
export function compactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.max(0, Math.round(n)));
}

/**
 * A team's tokens by the account that paid for them, largest first — the
 * split beside the split by role, since a team's roles may run on different
 * accounts.
 *
 * Summed from the cast list the way the role split is (a settled run's own
 * count, else the live figure the host has), so the two splits add up to the
 * same total; the server's own tally where no run on the list says which
 * account it was on. Empty where nothing says — a board from before the field.
 */
export function tokensByProvider(team: Pick<TeamView, "runs" | "metrics">, runOf: (id: string) => { tokensUsed?: number } | undefined = () => undefined): [CodingProvider, number][] {
  const out = new Map<CodingProvider, number>();
  const known = (team.runs ?? []).filter((r) => r.provider && isCodingProvider(r.provider));
  if (known.length > 0) {
    for (const r of known) {
      const n = Math.max(0, r.tokens ?? runOf(r.id)?.tokensUsed ?? 0);
      if (n > 0) out.set(r.provider!, (out.get(r.provider!) ?? 0) + n);
    }
  } else {
    const tally = team.metrics?.tokensByProvider ?? {};
    for (const p of CODING_PROVIDERS) {
      const n = tally[p];
      if (typeof n === "number" && n > 0) out.set(p, n);
    }
  }
  return [...out.entries()].sort((a, b) => b[1] - a[1]);
}

/** A task id short enough for its chip; the whole id is in the chip's title. */
function chipText(id: string): string {
  return id.length > 6 ? `${id.slice(0, 5)}…` : id;
}

type Translate = (key: string, params?: Record<string, string | number>) => string;

/** A node's short label — under its circle. */
function shortLabel(t: Translate, n: AgentNode): string {
  switch (n.role) {
    case "planner": return t("codingAgent.diagram.short.planner");
    case "lead": return t("codingAgent.diagram.short.lead");
    case "reviewer": return n.taskId === null && n.lane >= 0 ? t("codingAgent.diagram.short.final") : t("codingAgent.diagram.short.reviewer");
    case "run": return t("codingAgent.diagram.short.run");
    case "helper": return n.helper?.type ?? t("codingAgent.diagram.short.helper");
    default:
      if (n.placeholder) return t("codingAgent.diagram.short.next");
      return n.attempt > 1 ? t("codingAgent.diagram.short.workerAttempt", { n: n.attempt }) : t("codingAgent.diagram.short.worker");
  }
}

/** A node's full name — its button's name and its panel's title. */
export function fullName(t: Translate, n: AgentNode, run?: Pick<DiagramRun, "task"> | null): string {
  const task = n.taskId ?? "";
  switch (n.role) {
    case "planner": return t("codingAgent.team.rolePlanner");
    case "lead": return t("codingAgent.team.roleLead", { task });
    case "reviewer":
      if (n.taskId === null) return n.lane >= 0 ? t("codingAgent.team.finalReview") : t("codingAgent.diagram.name.review", { task: run?.task ? firstLine(run.task) : "" });
      return n.attempt > 1
        ? t("codingAgent.diagram.name.attempt", { name: t("codingAgent.team.roleReviewer", { task }), n: n.attempt })
        : t("codingAgent.team.roleReviewer", { task });
    case "run": return t("codingAgent.diagram.name.run", { task: run?.task ? firstLine(run.task) : "" });
    case "helper": return t("codingAgent.diagram.name.helper", { type: n.helper?.type ?? "" });
    default:
      if (n.placeholder) return t("codingAgent.diagram.name.next", { task });
      return n.attempt > 1
        ? t("codingAgent.diagram.name.attempt", { name: t("codingAgent.team.roleWorker", { task }), n: n.attempt })
        : t("codingAgent.team.roleWorker", { task });
  }
}

/**
 * The model a node runs on, for the chip under its label: what its run
 * answered on, else the team's cast list's model (what it started with,
 * brought up to what answered once it settled), else what the run was started
 * with. Null for a placeholder, a helper (which lives inside its run and may
 * run on another model) and anything nothing names.
 */
export function nodeModelId(n: AgentNode, run: Pick<DiagramRun, "model" | "modelsUsed" | "requestedModel"> | undefined, cast: { model?: string | null } | undefined): string | null {
  if (n.placeholder || n.role === "helper") return null;
  return runModelId(memberModelFields(cast, run));
}

/** The coding machine a node's run was placed on (TASK-3655), from the cast list; null on this box. */
export function nodeMachine(n: AgentNode, cast: { machine?: string | null } | undefined): string | null {
  if (n.placeholder || n.role === "helper") return null;
  return typeof cast?.machine === "string" && cast.machine ? cast.machine : null;
}

function firstLine(text: string, max = 80): string {
  const line = text.split("\n").find((l) => l.trim()) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line.trim();
}


/**
 * The run behind a node: the host's copy when it has one, else asked of the
 * box once — and again whenever the host's data moves on (`refreshKey`), never
 * on a clock of its own.
 */
function useRunRecord(runId: string | null, supplied: DiagramRun | undefined, refreshKey: unknown): { run: DiagramRun | null; loading: boolean } {
  const [fetched, setFetched] = useState<{ id: string; run: DiagramRun | null; gone?: boolean } | null>(null);
  // Nothing more to learn: the run has settled, or the box said it has no
  // such run (404) — asking again on every read of the host would only
  // repeat the answer. A failed read is asked again.
  const settledId = fetched && (fetched.gone || (fetched.run && !isHeld(fetched.run.status))) ? fetched.id : null;
  useEffect(() => {
    if (!runId || supplied || settledId === runId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/setup-api/coding-agent/runs?id=${encodeURIComponent(runId)}`, { cache: "no-store" });
        const data = await res.json().catch(() => null) as { run?: DiagramRun } | null;
        if (!cancelled) setFetched({ id: runId, run: res.ok && data?.run ? data.run : null, gone: res.status === 404 });
      } catch {
        if (!cancelled) setFetched({ id: runId, run: null });
      }
    })();
    return () => { cancelled = true; };
  }, [runId, supplied, refreshKey, settledId]);
  if (!runId) return { run: null, loading: false };
  if (supplied) return { run: supplied, loading: false };
  if (fetched?.id === runId) return { run: fetched.run, loading: false };
  return { run: null, loading: true };
}

/** A clock that moves once a second while `on`, for the panel's elapsed time:
 *  the box's (src/lib/box-clock.ts), as the run's start is stamped on it. */
function useSecondTicker(on: boolean): number {
  const [now, setNow] = useState(() => boxNowMs());
  useEffect(() => {
    if (!on) return;
    const id = setInterval(() => setNow(boxNowMs()), 1000);
    return () => clearInterval(id);
  }, [on]);
  return now;
}

interface Props {
  source: DiagramSource;
  /** The app's copy of a run, by id — what a node's state and its panel read first. */
  runOf?: (id: string) => DiagramRun | undefined;
  onOpenRun: (id: string) => void;
  /** A message was sent or a stop asked for: the host reads again. */
  onChanged?: () => void;
  /** The run whose page this is: marked, and opened first. */
  current?: string | null;
  /** The node whose panel is open from the start. */
  initialSelected?: string | null;
  /** Changes whenever the host's data does — a panel that had to ask the box for its run asks again. */
  refreshKey?: unknown;
  /** A heading row of the host's, drawn above the chips. */
  header?: ReactNode;
  /**
   * The figure chips over the chart. Off for the solo run on its own page,
   * whose figure tiles already hold the same numbers; a team chart keeps its
   * task and role bars either way.
   */
  figures?: boolean;
  /**
   * The counted legend over the chart (what the colours mean). Off on the run
   * page's helpers block (2026-10-30), where three nodes with their icons do
   * not need a key and the legend was the widest line on a phone.
   */
  legend?: boolean;
  /**
   * The compact geometry whatever the width — home's Now cards (2026-10-30),
   * where a team's chart is a glance at who is at work, sized to its content,
   * and the full geometry would be a second rendering of the Team page's.
   * The panel's beside/sheet choice still follows the measured width.
   */
  compact?: boolean;
  testId?: string;
  className?: string;
}

export default function CodingAgentDiagram({ source, runOf, onOpenRun, onChanged, current = null, initialSelected = null, refreshKey, header, figures = true, legend = true, compact: forceCompact = false, testId = "coding-agent-diagram", className = "" }: Props) {
  const { t } = useT();
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const wrap = useRef<HTMLDivElement>(null);
  const svg = useRef<SVGSVGElement>(null);
  useSteppedFlow(svg);
  const width = useMeasuredWidth(wrap);
  const compact = forceCompact || (width > 0 && width < COMPACT_BELOW);

  const lookup = useCallback(
    (id: string): DiagramRun | undefined => (source.kind === "run" && source.run.id === id ? source.run : runOf?.(id)),
    [source, runOf],
  );
  const graph = useMemo(
    () => (source.kind === "team" ? teamGraph(source.team, lookup) : runGraph(source.run, { perRow: compact ? HELPERS_PER_ROW_COMPACT : HELPERS_PER_ROW })),
    [source, lookup, compact],
  );
  // A team with a run placed on a coding machine keeps a line for the
  // machine's name under each model (TASK-3655); any other chart is as before.
  const machines = source.kind === "team" && teamHasMachines(source.team);
  const layout = useMemo(
    () => layoutGraph(graph, compact ? (machines ? GEOMETRY_COMPACT_MACHINE : GEOMETRY_COMPACT) : (machines ? GEOMETRY_MACHINE : GEOMETRY)),
    [graph, compact, machines],
  );
  const room = width - PANEL_WIDTH - PANEL_GAP;
  const sheet = width > 0 && (width < SHEET_BELOW || room < layout.width);
  const has = useCallback((key: string | null): key is string => key !== null && graph.nodes.some((n) => n.key === key), [graph]);

  const [selected, setSelected] = useState<string | null>(initialSelected);
  const [focusKey, setFocusKey] = useState<string | null>(null);
  // A node that left the chart (a cleared run) closes its panel.
  const open = has(selected) ? selected : null;
  const tabStop = has(focusKey) ? focusKey : open ?? (has(current) ? current : graph.nodes[0]?.key ?? null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  const panelId = `coding-agent-node-panel-${uid}`;
  const hintId = `coding-agent-diagram-hint-${uid}`;
  const arrowId = `coding-agent-diagram-arrow-${uid}`;

  const focusNode = (key: string) => {
    setFocusKey(key);
    buttons.current.get(key)?.focus();
  };
  const close = () => {
    const was = open;
    setSelected(null);
    if (was) focusNode(was);
  };
  const onNodeKey = (e: KeyboardEvent<HTMLButtonElement>, key: string) => {
    if (e.key === "Escape" && open) {
      e.preventDefault();
      setSelected(null);
      return;
    }
    const dir = directionOfKey(e.key);
    if (!dir) return;
    e.preventDefault();
    const next = neighbourOf(layout, key, dir);
    if (!next) return;
    focusNode(next);
    // With a panel open it follows the arrows: the owner is reading agents one after another.
    if (open) setSelected(next);
  };

  const g = layout.geometry;
  const R = g.radius;
  const node = open ? graph.nodes.find((n) => n.key === open) ?? null : null;
  const team = source.kind === "team" ? source.team : null;
  const counts = AGENT_STATES.map((s) => ({ s, n: graph.nodes.filter((x) => x.state === s).length })).filter((x) => x.n > 0);
  const name = team ? firstLine(team.goal, 60) : source.kind === "run" ? firstLine(source.run.task, 60) : "";

  return (
    <div ref={wrap} className={`co-diagram ${className}`} data-testid={testId} data-shape={graph.shape} data-layout={sheet ? "sheet" : "beside"} data-compact={compact || undefined}>
      {header}
      {figures && <DiagramFigures source={source} lookup={lookup} />}
      {/* What the colours mean, counted: the chart's own summary, and the words
          a state is never left without. */}
      {legend && (
        <ul className="co-legend" aria-label={t("codingAgent.diagram.legend")} data-testid={`${testId}-legend`}>
          {counts.map(({ s, n }) => (
            <li key={s} data-state={s} style={{ "--co-state": STATE_COLOR[s] } as CSSProperties}>
              <Icon name={STATE_ICON[s]} />
              <span>{t(`codingAgent.diagram.state.${s}`)}</span>
              <b>{n}</b>
            </li>
          ))}
        </ul>
      )}
      <div className="co-diagram-body">
        <div className="co-diagram-room">
          <div
            role="group"
            aria-label={t("codingAgent.diagram.label", { name })}
            aria-describedby={hintId}
            className="co-graph"
            style={{ width: layout.width, height: layout.height }}
            data-testid={`${testId}-graph`}
          >
            <svg ref={svg} width={layout.width} height={layout.height} aria-hidden="true" focusable="false">
              <defs>
                <marker id={arrowId} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                  <path d="M0 0 L8 4 L0 8 z" fill={WAITS} />
                </marker>
              </defs>
              {layout.trunks.map((d, i) => (
                <path key={`trunk${i}`} d={d} fill="none" stroke="var(--k-ink-3)" strokeOpacity="0.45" strokeWidth="1.4" strokeLinecap="round" />
              ))}
              {layout.edges.map((e, i) => {
                const depends = e.kind === "depends";
                const muted = e.kind === "lead" || e.kind === "retry";
                return (
                  <path
                    key={`${e.from}>${e.to}`}
                    d={e.d}
                    fill="none"
                    stroke={e.active ? STATE_COLOR.working : depends ? WAITS : e.kind === "retry" ? STATE_COLOR.rejected : "var(--k-ink-3)"}
                    strokeOpacity={e.active ? 0.9 : depends ? 0.8 : muted ? 0.7 : 0.6}
                    strokeWidth={e.active ? 1.6 : 1.4}
                    strokeDasharray={e.active ? "5 6" : depends && e.extra ? "4 4" : muted ? "3 5" : undefined}
                    strokeLinecap="round"
                    markerEnd={depends ? `url(#${arrowId})` : undefined}
                    className={e.active ? "ct-art-flow" : undefined}
                    style={e.active ? { animationDelay: `${(i % 5) * 0.3}s` } : undefined}
                    data-kind={e.kind}
                    data-active={e.active || undefined}
                  />
                );
              })}
              {/* A task's chip: where its lane starts, its id on it. */}
              {graph.lanes.filter((l) => l.kind !== "helpers").map((l) => {
                const p = layout.lanes[l.key];
                const final = l.key === FINAL_LANE;
                return (
                  <g key={l.key}>
                    <title>{final ? t("codingAgent.team.finalReview") : t("codingAgent.diagram.lane", { task: l.taskId ?? "" })}</title>
                    <rect x={p.x} y={p.y - g.chipHeight / 2} width={g.chipWidth} height={g.chipHeight} rx="7" fill="var(--k-solid)" stroke="var(--k-edge)" strokeWidth="1.2" />
                    <text x={p.x + g.chipWidth / 2} y={p.y + 4} textAnchor="middle" data-final={final || undefined}>
                      {final ? "∑" : chipText(l.taskId ?? "")}
                    </text>
                  </g>
                );
              })}
            </svg>
            {graph.nodes.map((n) => {
              const p = layout.nodes[n.key];
              const live = isActiveState(n.state);
              const isOpen = n.key === open;
              const isCurrent = n.key === current;
              const run = n.runId ? lookup(n.runId) : n.role === "run" && source.kind === "run" ? source.run : undefined;
              const label = shortLabel(t, n);
              const cast = n.runId ? team?.runs?.find((r) => r.id === n.runId) : undefined;
              const modelId = nodeModelId(n, run, cast);
              const modelName = modelId ? codingModelName(modelId) : null;
              // The machine it was placed on (TASK-3655), on its own line under the model's: the geometry keeps it (GEOMETRY_MACHINE).
              const machine = nodeMachine(n, cast);
              const named = [label, fullName(t, n, run), t(`codingAgent.diagram.state.${n.state}`), modelName, machine ? t("codingAgent.diagram.onMachine", { machine }) : null, isCurrent ? t("codingAgent.diagram.name.thisRun") : null].filter(Boolean).join(" — ");
              return (
                <button
                  key={n.key}
                  ref={(el) => { if (el) buttons.current.set(n.key, el); else buttons.current.delete(n.key); }}
                  type="button"
                  tabIndex={n.key === tabStop ? 0 : -1}
                  aria-label={named}
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? panelId : undefined}
                  title={named}
                  onClick={() => { setFocusKey(n.key); setSelected((s) => (s === n.key ? null : n.key)); }}
                  onKeyDown={(e) => onNodeKey(e, n.key)}
                  onFocus={() => setFocusKey(n.key)}
                  className="co-node"
                  style={{ left: p.x - g.labelWidth / 2, top: p.y - R, width: g.labelWidth, "--co-state": STATE_COLOR[n.state] } as CSSProperties}
                  data-testid="coding-agent-node"
                  data-key={n.key}
                  data-role={n.role}
                  data-state={n.state}
                  data-task={n.taskId ?? undefined}
                  data-attempt={n.attempt || undefined}
                  data-active={live || undefined}
                  data-selected={isOpen || undefined}
                  data-current={isCurrent || undefined}
                  data-placeholder={n.placeholder || undefined}
                >
                  <span className="co-node-face" style={{ width: R * 2, height: R * 2 }}>
                    {/* The pulse: a ring that breathes while the agent works. */}
                    {live && <span className="ct-art-live co-node-pulse" aria-hidden="true" />}
                    <span className="material-symbols-rounded" style={{ fontSize: R }} aria-hidden="true">{ROLE_ICON[n.role]}</span>
                    <span className="co-node-state" aria-hidden="true" data-testid="coding-agent-node-state">
                      <span className="material-symbols-rounded">{STATE_ICON[n.state]}</span>
                    </span>
                  </span>
                  <span className="co-node-name" aria-hidden="true">{label}</span>
                  {/* The model it runs on ("Opus 5.5"), in the line the
                      geometry keeps for it (`modelLine`), so a model that
                      becomes known mid-run moves nothing. Named in the
                      button's label already, so hidden from assistive tech. */}
                  {modelName && <span className="co-node-model" aria-hidden="true" title={modelId ?? undefined} data-testid="coding-agent-node-model">{modelName}</span>}
                  {machine && <span className="co-node-model co-node-machine" aria-hidden="true" title={machine} data-testid="coding-agent-node-machine"><Icon name="dns" />{machine}</span>}
                </button>
              );
            })}
          </div>
          <p id={hintId} className="k-sr">{t("codingAgent.diagram.hint")}</p>
        </div>
        {node && (
          <AgentPanel
            key={node.key}
            id={panelId}
            node={node}
            team={team}
            supplied={node.runId ? lookup(node.runId) : undefined}
            parentRun={node.parentRunId ? lookup(node.parentRunId) : undefined}
            // What moves when the data does — never the source object itself,
            // which a host builds afresh on every render.
            refreshKey={refreshKey ?? (source.kind === "team" ? source.team.updatedAt : `${source.run.status}:${source.run.progress?.length ?? 0}`)}
            isCurrent={node.key === current}
            current={current}
            sheet={sheet}
            onClose={close}
            onOpenRun={onOpenRun}
            onChanged={onChanged}
          />
        )}
      </div>
    </div>
  );
}

/**
 * Is there a turn count to show for this run yet?
 *
 * The count is the CLI's own and arrives with its final result event (see the
 * note at `numTurns` in coding-agent.ts: a live per-event count was tried and
 * does not reproduce it). So a run that is still working carries 0, and the
 * chip said "0 turns" beside "5 files changed · 109k tokens" for the whole
 * length of the run. No number is the true answer until there is one; a run
 * that was resumed keeps the turns of the segments it has already finished.
 * The run page's Steps tile asks the same question.
 */
export function turnsKnown(run: Pick<DiagramRun, "numTurns" | "status">): boolean {
  return (run.numTurns ?? 0) > 0 || !isLive(run.status);
}

/**
 * "Opus 5.5 on Anthropic" — what a teammate runs on, from the board's cast
 * list, on its panel. Its role is already the panel's title. Nothing on a
 * board from before the fields were kept, or where the provider is not one
 * the box knows.
 */
export function memberModelLine(t: Translate, m: { provider?: string | null; model?: string | null }): string | undefined {
  if (!m.provider || !isCodingProvider(m.provider)) return undefined;
  return t("codingAgent.memberModel", {
    model: m.model ? codingModelName(m.model) : t("codingAgent.roleModelPlanDecides"),
    provider: t(CODING_PROVIDER_NAME_KEY[m.provider]),
  });
}

/** The chart's figures as chips and bars: how far the tasks are, what each role spent, how long it has been. Exported for the home's plain row of a lone run. */
export function DiagramFigures({ source, lookup }: { source: DiagramSource; lookup: (id: string) => DiagramRun | undefined }) {
  const { t } = useT();
  // A live run's clock moves between the host's reads.
  const now = useSecondTicker(source.kind === "run" && isLive(source.run.status));
  const figure = (icon: string, text: ReactNode, id?: string) => <span data-testid={id}><Icon name={icon} />{text}</span>;
  if (source.kind === "run") {
    const run = source.run;
    const helpers = (run.subagents?.length ?? 0) + (run.activeSubagents?.length ?? 0);
    const end = run.completedAt ?? (isLive(run.status) ? now : null);
    return (
      <div className="co-figures" data-testid="coding-agent-diagram-figures">
        {turnsKnown(run) && figure("swap_vert", t("codingAgent.diagram.turns", { n: run.numTurns ?? 0 }), "coding-agent-diagram-turns")}
        {figure("description", t("codingAgent.diagram.files", { n: run.filesTouched?.length ?? 0 }))}
        {(run.tokensUsed ?? 0) > 0 && figure("data_usage", t("codingAgent.team.metricTokens", { n: compactCount(run.tokensUsed ?? 0) }))}
        {end !== null && figure("timer", clock(end - run.startedAt))}
        {helpers > 0 && figure("support_agent", t("codingAgent.diagram.helpers", { n: helpers }))}
      </div>
    );
  }
  const team = source.team;
  const p = taskProgress(team);
  const inProgress = team.tasks.filter((x) => x.status === "in_progress").length;
  const total = Math.max(1, p.total);
  const tokens = tokensByRole(team, lookup);
  const tokenSum = tokens.planner + tokens.workers + tokens.reviewers;
  const wall = team.metrics?.wallMs ?? Math.max(0, team.updatedAt - team.createdAt);
  const split = t("codingAgent.diagram.tokensSplit", { planner: compactCount(tokens.planner), workers: compactCount(tokens.workers), reviewers: compactCount(tokens.reviewers) });
  const byProvider = tokensByProvider(team, lookup);
  const providerSplit = byProvider.map(([p, n]) => `${t(CODING_PROVIDER_NAME_KEY[p])} ${compactCount(n)}`).join(" · ");
  return (
    <div className="co-figures" data-testid="coding-agent-diagram-figures">
      {p.total > 0 && (
        <span data-testid="coding-agent-diagram-tasks">
          <Icon name="task_alt" />
          <span>{t("codingAgent.diagram.tasks", { done: p.done, total: p.total })}</span>
          <span
            className="co-parts"
            role="meter"
            aria-label={t("codingAgent.diagram.tasks", { done: p.done, total: p.total })}
            aria-valuemin={0}
            aria-valuemax={p.total}
            aria-valuenow={p.done}
          >
            <span style={{ width: `${(p.accepted / total) * 100}%`, background: STATE_COLOR.accepted }} />
            <span style={{ width: `${((p.done - p.accepted) / total) * 100}%`, background: STATE_COLOR.done }} />
            <span style={{ width: `${(inProgress / total) * 100}%`, background: STATE_COLOR.working }} />
          </span>
        </span>
      )}
      {wall > 0 && figure("timer", t("codingAgent.team.metricTime", { time: clock(wall) }), "coding-agent-diagram-wall")}
      {tokenSum > 0 && (
        <span title={split} data-testid="coding-agent-diagram-tokens">
          <Icon name="data_usage" />
          <span>{t("codingAgent.team.metricTokens", { n: compactCount(tokenSum) })}</span>
          <span className="co-parts" role="img" aria-label={split}>
            <span style={{ width: `${(tokens.planner / tokenSum) * 100}%`, background: "var(--k-ring)" }} />
            <span style={{ width: `${(tokens.workers / tokenSum) * 100}%`, background: "var(--k-blue)" }} />
            <span style={{ width: `${(tokens.reviewers / tokenSum) * 100}%`, background: "var(--k-ink-3)" }} />
          </span>
        </span>
      )}
      {byProvider.length > 0 && figure("account_balance_wallet", t("codingAgent.team.tokensByProvider", { split: providerSplit }), "coding-agent-diagram-provider-tokens")}
    </div>
  );
}

/** What one agent is doing NOW: its step, its last steps, its figures, its task and what came of it, and what you can do. */
function AgentPanel({ id, node, team, supplied, parentRun, refreshKey, isCurrent, current, sheet, onClose, onOpenRun, onChanged }: {
  id: string;
  node: AgentNode;
  team: TeamView | null;
  supplied: DiagramRun | undefined;
  parentRun: DiagramRun | undefined;
  refreshKey: unknown;
  isCurrent: boolean;
  current: string | null;
  sheet: boolean;
  onClose: () => void;
  onOpenRun: (id: string) => void;
  onChanged?: () => void;
}) {
  const { t } = useT();
  const panel = useRef<HTMLElement>(null);
  // Under the chart, the sheet may open below the fold: bring it up.
  useEffect(() => {
    if (sheet) panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [sheet]);
  const { run, loading } = useRunRecord(node.runId, supplied, refreshKey);
  const [stopping, setStopping] = useState(false);
  const [stopError, setStopError] = useState<string | null>(null);
  // A refused Stop says so where the owner is looking: above the buttons, and
  // brought on screen — under them, in a sheet, it sat below the fold and the
  // press looked like nothing happened.
  const stopErrorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (stopError) stopErrorRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [stopError]);
  const live = run ? isLive(run.status) : false;
  const stoppable = run !== null && isHeld(run.status) && run.status !== "draft";
  const now = useSecondTicker(live || (node.role === "helper" && node.state === "working"));
  const task: TeamTaskView | null = node.taskId && team ? team.tasks.find((x) => x.task_id === node.taskId) ?? null : null;
  const helper = node.helper;

  const started = helper?.startedAt ?? run?.startedAt ?? null;
  const ended = helper ? helper.endedAt ?? (node.state === "working" ? now : null) : run ? run.completedAt ?? (live ? now : null) : null;
  const lines = run?.progress ?? [];
  const times = run?.progressAt ?? [];
  const recent = lines.slice(-PANEL_STEPS);
  const recentTimes = times.length === lines.length ? times.slice(-PANEL_STEPS) : [];
  const step = lines.length > 0 ? describeStep(t, lines[lines.length - 1]) : null;
  const files = run?.filesTouched ?? [];
  const openTarget = node.runId ?? node.parentRunId ?? null;
  // What this member runs on, from the cast list — the one list of agents.
  const cast = node.runId && team ? team.runs?.find((r) => r.id === node.runId) : undefined;
  const modelLine = node.runId && team ? memberModelLine(t, cast ?? {}) : undefined;
  // And where it runs, when that is a coding machine (TASK-3655).
  const machine = nodeMachine(node, cast);

  const stop = async () => {
    if (!run) return;
    setStopping(true);
    setStopError(null);
    try {
      const res = await fetch("/setup-api/coding-agent/stop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ runId: run.id }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null) as { error?: string } | null;
        throw new Error(data?.error || t("codingAgent.diagram.stopFailed"));
      }
      onChanged?.();
    } catch (err) {
      setStopError(saidBy(err, t("codingAgent.diagram.stopFailed")));
    } finally {
      setStopping(false);
    }
  };

  // What it is doing now, in a line: its newest step, or what the board says.
  const nowLine = step
    ? <><Icon name={step.icon} /><span>{step.label}{step.detail ? <span className="k-help"> · {step.detail}</span> : null}</span></>
    : helper
      ? helper.description || t("codingAgent.diagram.nothingYet")
      : node.placeholder
        ? t("codingAgent.diagram.notStarted")
        : node.role === "planner" && team?.status === "planning"
          ? t("codingAgent.team.planning")
          : loading ? t("codingAgent.diagram.loading") : node.runId && !run ? t("codingAgent.diagram.noRecord") : t("codingAgent.diagram.nothingYet");
  const waiting = task && task.status === "pending"
    ? task.depends_on.filter((d) => {
      const dep = team?.tasks.find((x) => x.task_id === d);
      return !dep || (dep.status !== "retired" && !(dep.status === "complete" && dep.review?.verdict === "accepted"));
    })
    : [];
  const verdict = node.role === "reviewer"
    ? (node.taskId === null ? team?.finalReview ?? null : task && task.reviewRunId === node.runId ? task.review : null)
    : null;

  const says = (name: ReactNode, text: ReactNode, id?: string) => <div data-testid={id}><dt>{name}</dt><dd>{text}</dd></div>;
  const elapsed = started !== null && ended !== null ? t("codingAgent.diagram.elapsed", { time: clock(ended - started) }) : null;

  return (
    <section
      id={id}
      role="region"
      aria-label={fullName(t, node, run ?? parentRun)}
      onKeyDown={(e) => { if (e.key === "Escape") { e.preventDefault(); onClose(); } }}
      ref={panel}
      className="co-agent"
      style={{ "--co-state": STATE_COLOR[node.state] } as CSSProperties}
      data-testid="coding-agent-node-panel"
      data-key={node.key}
      data-role={node.role}
      data-state={node.state}
      data-sheet={sheet || undefined}
    >
      <div className="co-agent-head">
        <span className="co-node-face" aria-hidden="true"><Icon name={ROLE_ICON[node.role]} /></span>
        <div>
          <h3 data-testid="coding-agent-node-panel-title">{fullName(t, node, run ?? parentRun)}</h3>
          <p>
            <span className="co-agent-state" data-testid="coding-agent-node-panel-state"><Icon name={STATE_ICON[node.state]} />{t(`codingAgent.diagram.state.${node.state}`)}</span>
            {elapsed && <span data-testid="coding-agent-node-panel-elapsed">{elapsed}</span>}
            {isCurrent && <span>{t("codingAgent.diagram.name.thisRun")}</span>}
          </p>
        </div>
        <Button kind="quiet" icon="close" small only onClick={onClose} aria-label={t("codingAgent.diagram.close")} data-testid="coding-agent-node-panel-close" />
      </div>

      <dl>
        {/* NOW — the one line the owner opened this for. Now, while it works; once
            it has stopped, the last thing it did — by its run when the panel has
            it, else by the node's own state, so a finished agent whose record is
            still loading is not "now". */}
        <div>
          <dt data-testid="coding-agent-node-panel-now-label">{t((run ? !isHeld(run.status) : node.state !== "queued" && !isActiveState(node.state)) ? "codingAgent.diagram.lastStep" : "codingAgent.diagram.now")}</dt>
          <dd className="co-agent-now" aria-live="polite" data-testid="coding-agent-node-panel-now">{nowLine}</dd>
        </div>
        {/* Its task, and what came of it. */}
        {node.role === "planner" && team && says(t("codingAgent.diagram.goal"), <><span className="co-clamp">{team.goal}</span>{team.tasks.length > 0 && <small>{t("codingAgent.diagram.planned", { n: team.tasks.length })}</small>}</>)}
        {node.role === "run" && run && says(t("codingAgent.diagram.task"), <span className="co-clamp">{run.task}</span>)}
        {task && says(<>{t("codingAgent.diagram.task")} <span className="k-mono">{task.task_id}</span></>, (
          <>
            <span className="co-clamp">{task.task_description}</span>
            {waiting.length > 0 && <small className="co-warn">{t("codingAgent.team.waitingFor", { ids: waiting.join(", ") })}</small>}
            {task.hold?.reason && <small className="co-warn">{t("codingAgent.team.held", { task: task.hold.dependency })} — {task.hold.reason}</small>}
          </>
        ), "coding-agent-node-panel-task")}
        {node.role === "worker" && !node.placeholder && task?.result && task.assigned_to === node.runId && says(t("codingAgent.diagram.result"), <span className="co-agent-long">{task.result}</span>, "coding-agent-node-panel-result")}
        {verdict && (
          <div data-testid="coding-agent-node-panel-verdict" data-verdict={verdict.verdict}>
            <dt>{t("codingAgent.diagram.verdict")}</dt>
            <dd><strong className={verdict.verdict === "accepted" ? "co-good" : "co-bad"}>{t(`codingAgent.team.review.${verdict.verdict}`)}</strong>{verdict.notes && <> — {verdict.notes}</>}</dd>
          </div>
        )}
        {node.role === "run" && run && (run.error || run.summary) && says(t("codingAgent.diagram.result"), <span className={`co-agent-long${run.error ? " co-bad" : ""}`}>{run.error || run.summary}</span>)}
        {files.length > 0 && says(t("codingAgent.diagram.files", { n: files.length }), (
          <ul data-testid="coding-agent-node-panel-files">
            {files.slice(0, PANEL_FILES).map((f) => <li key={f} className="k-mono co-cut" title={f}>{f}</li>)}
            {files.length > PANEL_FILES && <li>{t("codingAgent.diagram.moreFiles", { n: files.length - PANEL_FILES })}</li>}
          </ul>
        ))}
      </dl>

      {(run || modelLine || machine || (helper && parentRun)) && (
        <p className="co-agent-figures" data-testid="coding-agent-node-panel-figures">
          {run && turnsKnown(run) && <span data-testid="coding-agent-node-panel-turns">{t("codingAgent.diagram.turns", { n: run.numTurns ?? 0 })}</span>}
          {run && (run.tokensUsed ?? 0) > 0 && <span>{t("codingAgent.team.metricTokens", { n: compactCount(run.tokensUsed ?? 0) })}</span>}
          {run && files.length === 0 && <span>{t("codingAgent.diagram.files", { n: 0 })}</span>}
          {modelLine && <span data-testid="coding-agent-node-panel-model">{modelLine}</span>}
          {machine && <span data-testid="coding-agent-node-panel-machine">{t("codingAgent.diagram.onMachine", { machine })}</span>}
          {helper && parentRun && <span>{t("codingAgent.diagram.sentBy", { run: parentRun.id })}</span>}
        </p>
      )}

      {recent.length > 0 && <CodingRunTimeline lines={recent} times={recentTimes} startedAt={run?.startedAt} live={live} embedded folded testId="coding-agent-node-panel-steps" />}

      {stopError && <div ref={stopErrorRef}><Note tone="bad" live testId="coding-agent-node-panel-error">{stopError}</Note></div>}
      {/* What you can do from here. */}
      <div className="co-agent-do" data-testid="coding-agent-node-panel-actions">
        {openTarget && openTarget !== current && (
          <Button kind="key" small icon="arrow_forward" onClick={() => onOpenRun(openTarget)} testId="coding-agent-node-panel-open">{t("codingAgent.diagram.openRun")}</Button>
        )}
        {/* Steering goes through the chat (2026-10-30): the composer opens
            with "Tell coding run <id>: " and the assistant delivers it with
            coding_run_message — the text box this panel used to unfold is
            gone, as is every other input in the app. Only for a session that
            can still take a message, and never for the page's own run, whose
            controls have the same button. */}
        {run && !isCurrent && holdsResumableSession(run.status) && (
          <Button small icon="chat" onClick={() => dispatchOpenChat({ draft: t("codingAgent.messageDraft", { id: run.id }) })} testId="coding-agent-node-panel-message">{t("codingAgent.messageInChat")}</Button>
        )}
        {stoppable && (
          <Button kind="danger" small icon="stop_circle" busy={stopping} onClick={() => void stop()} testId="coding-agent-node-panel-stop">{t("codingAgent.stop")}</Button>
        )}
      </div>
    </section>
  );
}

/**
 * The words that used to stand in front of the chart, folded under it: nothing
 * is lost, it is one click away. Kept in the page while it is shut, so
 * find-in-page and the live region inside still work.
 */
export function DiagramDetails({ children, testId = "coding-agent-diagram-details", defaultOpen = false }: { children: ReactNode; testId?: string; defaultOpen?: boolean }) {
  const { t } = useT();
  return <Fold title={t("codingAgent.diagram.details")} open={defaultOpen} keep testId={testId} buttonTestId={`${testId}-toggle`}>{children}</Fold>;
}
