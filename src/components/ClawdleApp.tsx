"use client";

import { useCallback, useEffect, useState } from "react";
import ClawdleCanvasView from "@/components/clawdle/ClawdleCanvasView";
import ClawdleEditor from "@/components/clawdle/ClawdleEditor";
import { ToolButton } from "@/components/clawdle/toolbar";
import { useT } from "@/lib/i18n";
import { CLAWDLE_APP_ID, safeCanvasId } from "@/lib/clawdle/model";
import { CLAWDLE_API } from "@/lib/clawdle/use-clawdle-canvas";
import { dispatchOpenApp } from "@/lib/ui-events";

/**
 * Clawdle (TASK-2881): the shared scratchpad canvas the owner and the agent
 * draw on together — the image-editing half of what used to be the Screenshot
 * editor, on a canvas that lives on the server (src/lib/clawdle/).
 *
 * The window's `meta` says what to show: `canvasId` (Screenshot's Edit, the
 * Files app's Annotate, the agent's open through the owner-notice ring) or,
 * with none, the server's current canvas — a blank white page on first use.
 * `mode: "mini"` draws the same canvas small and live, with a button that
 * opens it in a full window.
 */

export { ClawdleCanvasView };

interface CanvasSummary {
  id: string;
  title: string;
  updatedAt: number;
}

interface CanvasList {
  current: string;
  canvases: CanvasSummary[];
}

/** The canvas switcher and the New canvas button, at the toolbar's far end. */
function CanvasSwitcher({ canvasId, onPick }: { canvasId: string; onPick: (id: string) => void }) {
  const { t } = useT();
  const [list, setList] = useState<CanvasList | null>(null);
  const [failed, setFailed] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      const res = await fetch(CLAWDLE_API, { cache: "no-store" });
      const body = (await res.json().catch(() => null)) as CanvasList | null;
      if (res.ok && body && Array.isArray(body.canvases)) setList(body);
    } catch {
      /* the list is a convenience: the canvas itself still draws */
    }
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
      return `${c.title} · ${new Date(c.updatedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}`;
    } catch {
      return c.title;
    }
  };

  return (
    <div className="flex shrink-0 items-center gap-1">
      {failed && (
        <span className="max-w-48 truncate text-xs text-red-300" role="alert" title={t("clawdle.createFailed")}>
          {t("clawdle.createFailed")}
        </span>
      )}
      <select
        value={selected}
        onChange={(e) => onPick(e.target.value)}
        onFocus={() => void load()}
        aria-label={t("clawdle.switcher")}
        title={t("clawdle.switcher")}
        className="h-9 max-w-52 cursor-pointer rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-deep)] px-2 text-sm text-[var(--text-primary)] outline-none focus:border-[var(--coral-bright)]"
        data-testid="clawdle-switcher"
      >
        {selected && !canvases.some((c) => c.id === selected) && <option value={selected}>{t("clawdle.thisCanvas")}</option>}
        {canvases.map((c) => (
          <option key={c.id} value={c.id}>
            {name(c)}
          </option>
        ))}
      </select>
      <ToolButton icon="add" label={t("clawdle.newCanvas")} disabled={creating} onClick={() => void create()} testId="clawdle-new" />
    </div>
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
    <div className="flex h-full min-h-0 flex-col bg-[var(--bg-deep)] text-[var(--text-primary)]" data-testid="clawdle-mini">
      <div className="flex shrink-0 items-center justify-end border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-1.5 py-1">
        <ToolButton icon="open_in_full" label={t("clawdle.expand")} onClick={expand} testId="clawdle-expand" />
      </div>
      <ClawdleCanvasView canvasId={canvasId} className="flex-1 p-2" />
    </div>
  );
}

export interface ClawdleAppProps {
  /** The window's record: `canvasId`, and `mode: "mini"` for the small live view. */
  meta?: Record<string, string>;
  /** Closes the window (the mini's expand replaces it with a full one). */
  onClose?: () => void;
}

export default function ClawdleApp({ meta, onClose }: ClawdleAppProps) {
  const asked = safeCanvasId(meta?.canvasId) ?? "current";
  const [canvasId, setCanvasId] = useState(asked);
  // A window asked for another canvas (Screenshot's Edit, the agent) moves to it.
  const [seen, setSeen] = useState(asked);
  if (seen !== asked) {
    setSeen(asked);
    setCanvasId(asked);
  }

  if (meta?.mode === "mini") return <ClawdleMini canvasId={canvasId} onClose={onClose} />;
  return (
    <ClawdleEditor
      key={canvasId}
      canvasId={canvasId}
      trailing={<CanvasSwitcher canvasId={canvasId} onPick={setCanvasId} />}
      onMissing={() => setCanvasId("current")}
    />
  );
}
