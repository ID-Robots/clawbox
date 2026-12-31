"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ClawdleCanvasView from "@/components/clawdle/ClawdleCanvasView";
import ClawdleEditor from "@/components/clawdle/ClawdleEditor";
import { ToolButton } from "@/components/clawdle/toolbar";
import { Select } from "@/components/kit";
import { onPopoutPress } from "@/components/PopoutWindow";
import { isMonitorSessionWindow } from "@/lib/desktop-screens";
import { useT } from "@/lib/i18n";
import { CLAWDLE_APP_ID, safeCanvasId, type PointWay } from "@/lib/clawdle/model";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import { stageCanvasForChat } from "@/lib/clawdle/use-clawdle-chat-cards";
import "@/components/clawdle/clawdle.css";
import { STANDALONE_CANVAS_PARAM, dispatchChatAttachment, dispatchOpenApp, onStandaloneAppPage, openNewAppCard } from "@/lib/ui-events";

/**
 * Clawdle (TASK-2881): the shared scratchpad canvas the owner and the agent
 * draw on together — the image-editing half of what used to be the Screenshot
 * editor, on a canvas that lives on the server (src/lib/clawdle/).
 *
 * The window's `meta` says what to show: `canvasId` (Screenshot's Edit, the
 * Files app's Annotate, the agent's open through the owner-notice ring) or,
 * with none, the server's current canvas — a blank white page on first use.
 * On the standalone page (`/app/clawdle`, no desktop and so no `meta`) the
 * address's `?canvas=` names it instead: where a chat card's Open goes there.
 * `mode: "mini"` draws the same canvas small and live, with a button that
 * opens it in a full window. `present` is present mode (the assistant's; the
 * owner's is the Present button), `point` what it points at there.
 */

export { ClawdleCanvasView };

interface CanvasSummary {
  id: string;
  title: string;
  createdAt?: number;
  updatedAt: number;
}

interface CanvasList {
  current: string;
  canvases: CanvasSummary[];
}

async function readCanvasList(): Promise<CanvasList | null> {
  try {
    const res = await fetch(CLAWDLE_API, { cache: "no-store" });
    const body = (await res.json().catch(() => null)) as CanvasList | null;
    return res.ok && body && Array.isArray(body.canvases) ? body : null;
  } catch {
    /* the list is a convenience: the canvas itself still draws */
    return null;
  }
}

/** The canvas switcher and the New canvas button, at the toolbar's far end. */
function CanvasSwitcher({ canvasId, onPick }: { canvasId: string; onPick: (id: string) => void }) {
  const { t, locale } = useT();
  const [list, setList] = useState<CanvasList | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    const body = await readCanvasList();
    if (body) setList(body);
  }, []);

  // Read when the window opens and whenever it moves to another canvas.
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load, canvasId]);

  const create = async () => {
    if (creating) return;
    setCreating(true);
    setFailed(false);
    try {
      const res = await fetch(CLAWDLE_API, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = (await res.json().catch(() => null)) as { doc?: { id?: unknown } } | null;
      const id = res.ok && typeof body?.doc?.id === "string" ? body.doc.id : null;
      if (!id) throw new Error(`HTTP ${res.status}`);
      onPick(id);
    } catch {
      setFailed(true);
    } finally {
      setCreating(false);
    }
  };

  const selected = canvasId === "current" ? (list?.current ?? "") : canvasId;
  const canvases = list?.canvases ?? [];
  const titles = new Map<string, number>();
  for (const c of canvases) titles.set(c.title, (titles.get(c.title) ?? 0) + 1);
  const name = (c: CanvasSummary) => {
    if ((titles.get(c.title) ?? 0) < 2) return c.title;
    try {
      return `${c.title} · ${new Date(c.updatedAt).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" })}`;
    } catch {
      return c.title;
    }
  };

  return (
    <>
      <div className="cd-which">
        <Select value={selected} onChange={(e) => onPick(e.target.value)} onFocus={() => void load()} aria-label={t("clawdle.switcher")} title={t("clawdle.switcher")} testId="clawdle-switcher">
          {selected && !canvases.some((c) => c.id === selected) && <option value={selected}>{t("clawdle.thisCanvas")}</option>}
          {canvases.map((c) => <option key={c.id} value={c.id}>{name(c)}</option>)}
        </Select>
      </div>
      <ToolButton icon="add" label={t("clawdle.newCanvas")} disabled={creating} onClick={() => void create()} testId="clawdle-new" />
      {failed && <p className="cd-refused" role="alert">{t("clawdle.createFailed")}</p>}
    </>
  );
}

/**
 * The canvas handed on: **Ask in chat** stages its PNG (the server's
 * snapshot, the picture the agent sees) and hands it to the chat attached and
 * unsent (CHAT_ATTACH_EVENT), so the owner types the question; **Use as app
 * idea** opens the Create planner with the canvas as its next picture
 * (NEW_APP_EVENT's `canvasId`; the planner uploads it like any picture).
 */
function CanvasHandoffs({ canvasId }: { canvasId: string }) {
  const { t } = useT();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const ask = async () => {
    if (busy) return;
    setBusy(true);
    setFailed(false);
    try {
      const staged = await stageCanvasForChat(canvasId);
      dispatchChatAttachment({ name: staged.name, path: staged.path, type: "image/png", preview: staged.file });
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <ToolButton icon="add_comment" label={t("clawdle.askInChat")} disabled={busy} onClick={() => void ask()} testId="clawdle-ask-chat" />
      <ToolButton icon="lightbulb" label={t("clawdle.useAsIdea")} onClick={() => openNewAppCard({ canvasId })} testId="clawdle-app-idea" />
      {failed && <p className="cd-refused" role="alert">{t("clawdle.askFailed")}</p>}
    </>
  );
}

/** The mini mode: the canvas small and live, and the way to the full window. */
function ClawdleMini({ canvasId, onClose }: { canvasId: string; onClose?: () => void }) {
  const { t } = useT();
  const expand = () => {
    dispatchOpenApp(CLAWDLE_APP_ID, canvasId === "current" ? {} : { meta: { canvasId } });
    onClose?.();
  };
  return (
    <div className="k-app"><div className="k cd" data-testid="clawdle-mini">
      <div className="cd-top"><div className="cd-bar"><div className="cd-end"><ToolButton icon="open_in_full" label={t("clawdle.expand")} onClick={expand} testId="clawdle-expand" /></div></div></div>
      <ClawdleCanvasView canvasId={canvasId} className="cd-view" />
    </div></div>
  );
}

/** What present mode points at: object ids and areas (`pointedPart` in model.ts), or nothing. */
interface Shown {
  point: string | null;
  way: PointWay;
}

const NOTHING_POINTED: Shown = { point: null, way: "dim" };

/**
 * The window records whose present mode was carried out: it is asked for once.
 * A window put away and brought back keeps its record, and must not come back
 * over the whole desktop with it.
 */
const carriedOut = new WeakSet<Record<string, string>>();

function presentAsked(meta: Record<string, string> | undefined): Shown | null {
  if (!meta?.present || carriedOut.has(meta)) return null;
  return { point: meta.point ?? null, way: meta.present === "frame" ? "frame" : "dim" };
}

/** The window that asked for the document's one full screen last: only its own late answer may end it. */
let fullScreenAskedBy: object | null = null;

/** Present mode: whether it is on and what it points at, and the browser's full screen where the owner's click may ask for it. */
function usePresent(meta: Record<string, string> | undefined) {
  const [shown, setShown] = useState(() => presentAsked(meta));
  const on = shown !== null;
  /** The full screen is this window's to give back. */
  const fullScreen = useRef(false);
  const leave = useCallback(() => setShown(null), []);

  useEffect(() => {
    if (meta) carriedOut.add(meta);
  }, [meta]);

  useEffect(() => {
    if (!on) return;
    // Escape in full screen goes to the browser, which only says that it ended.
    const onChange = () => {
      if (document.fullscreenElement || !fullScreen.current) return;
      fullScreen.current = false;
      leave();
    };
    document.addEventListener("fullscreenchange", onChange);
    return () => {
      document.removeEventListener("fullscreenchange", onChange);
      if (fullScreen.current && document.fullscreenElement) void document.exitFullscreen().catch(() => {});
      fullScreen.current = false;
    };
  }, [on, leave]);

  // A pop-out (the Create planner) opens in front of the windows, and present mode would hide it.
  useEffect(() => (on ? onPopoutPress(leave) : undefined), [on, leave]);

  const byHand = () => {
    setShown(NOTHING_POINTED);
    // A window laid over a row of monitors fills them already; full screen would fold it onto one.
    if (document.fullscreenElement || isMonitorSessionWindow()) return;
    fullScreen.current = true;
    fullScreenAskedBy = fullScreen;
    document.documentElement.requestFullscreen?.().then(
      // Left before the browser got there.
      () => { if (!fullScreen.current && fullScreenAskedBy === fullScreen) void document.exitFullscreen().catch(() => {}); },
      // Refused: the desktop is filled all the same. The flag stays: a later click may have asked again.
      () => {},
    );
  };

  return { shown, setShown, leave, byHand };
}

/** The canvases in the order they were made, for present mode's next and back: drawing on one does not move it. */
function useCanvasOrder(on: boolean, canvasId: string): string[] {
  const [order, setOrder] = useState<string[]>([]);
  useEffect(() => {
    if (!on) return;
    let gone = false;
    void readCanvasList().then((list) => {
      if (list && !gone) setOrder([...list.canvases].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)).map((c) => c.id));
    });
    return () => { gone = true; };
  }, [on, canvasId]);
  return order;
}

export interface ClawdleAppProps {
  /** The window's record: `canvasId`, `mode: "mini"` for the small live view, `present` and `point` for present mode. */
  meta?: Record<string, string>;
  /** On a desktop: whether this is the window in front. */
  front?: boolean;
  /** Closes the window (the mini's expand replaces it with a full one). */
  onClose?: () => void;
}

/** On `/app/clawdle` (no desktop, so no window `meta`): the canvas the address names. */
function standaloneCanvas(): string | null {
  if (!onStandaloneAppPage()) return null;
  return safeCanvasId(new URLSearchParams(window.location.search).get(STANDALONE_CANVAS_PARAM));
}

export default function ClawdleApp({ meta, front, onClose }: ClawdleAppProps) {
  const { t } = useT();
  const asked = safeCanvasId(meta?.canvasId) ?? "current";
  const [canvasId, setCanvasId] = useState(() => (meta ? asked : (standaloneCanvas() ?? asked)));
  // A window asked for a canvas (Screenshot's Edit, a chat card, the agent)
  // moves to it — also to the one it was last asked for, after the owner
  // picked another: the desktop makes a new `meta` for every request and
  // keeps it while the window is only raised.
  const [seen, setSeen] = useState(meta);
  const { shown, setShown, leave, byHand } = usePresent(meta);
  if (seen !== meta) {
    setSeen(meta);
    setCanvasId(asked);
    setShown(presentAsked(meta));
  }
  // Another window was brought in front: present mode would hide it.
  const [wasFront, setWasFront] = useState(front);
  if (wasFront !== front) {
    setWasFront(front);
    if (front === false) leave();
  }
  const order = useCanvasOrder(shown !== null, canvasId);

  if (meta?.mode === "mini") return <ClawdleMini canvasId={canvasId} onClose={onClose} />;
  return (
    <ClawdleEditor
      key={canvasId}
      canvasId={canvasId}
      trailing={(shownId) => (
        <div className="cd-end">
          {/* The canvas on screen, not `current`: that may name another one by now. */}
          <CanvasSwitcher canvasId={shownId ?? canvasId} onPick={setCanvasId} />
          <ToolButton icon="slideshow" label={t("clawdle.present")} onClick={byHand} testId="clawdle-present" />
          <CanvasHandoffs canvasId={shownId ?? canvasId} />
        </div>
      )}
      onMissing={() => setCanvasId("current")}
      presenting={shown && { ...shown, order, onPick: (id) => { setShown(NOTHING_POINTED); setCanvasId(id); }, onLeave: leave }}
    />
  );
}
