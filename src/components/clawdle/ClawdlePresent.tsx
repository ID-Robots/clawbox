"use client";

import { useEffect, useMemo, useRef, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { renderPage, sharedMeasurer } from "@/components/screenshot/render";
import type { useCanvasImages } from "@/components/clawdle/assets";
import type { useDrawIn } from "@/components/clawdle/draw-in";
import { ToolButton } from "@/components/clawdle/toolbar";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useT } from "@/lib/i18n";
import { useMobileBack } from "@/lib/mobile-back";
import { pointedPart, type PointWay } from "@/lib/clawdle/model";
import type { ClawdleCanvasState } from "@/lib/clawdle/use-clawdle-canvas";

/**
 * Present mode (TASK-4063): the drawing alone, as large as it fits, over the
 * whole desktop. It paints the editor's own live copy, so what is drawn
 * meanwhile appears here too, and it sends nothing: what it points at is a box
 * laid over the canvas, never an object, an op or an undo step.
 */

export interface ClawdlePresenting {
  /** What it points at (`pointedPart`), and whether the rest dims or a frame goes round it. */
  point: string | null;
  way: PointWay;
  /** Every canvas, for next and back. */
  order: readonly string[];
  onPick: (canvasId: string) => void;
  onLeave: () => void;
}

/** How far a finger has to go sideways to mean the next canvas. */
const SWIPE_PX = 60;

export default function ClawdlePresent({ point, way, order, onPick, onLeave, canvasId, canvas, drawIn, imageFor }: ClawdlePresenting & {
  canvasId: string;
  canvas: ClawdleCanvasState;
  drawIn: ReturnType<typeof useDrawIn>;
  imageFor: ReturnType<typeof useCanvasImages>["imageFor"];
}) {
  const { t } = useT();
  const measure = useMemo(() => sharedMeasurer(), []);
  const { doc, status } = canvas;
  const { frame, tick } = drawIn;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const press = useRef<{ x: number; y: number } | null>(null);
  const panel = useModalDialog<HTMLDivElement>({ onClose: onLeave });
  useMobileBack(true, onLeave);

  // On the page itself, not on its first button: no ring and no name over the drawing.
  useEffect(() => { panel.current?.focus({ preventScroll: true }); }, [panel]);

  // A dialog that opens meanwhile makes this one inert, and stands on the page this one made inert: it goes, so that dialog can be answered.
  useEffect(() => {
    const el = panel.current;
    if (!el) return;
    const covered = new MutationObserver(() => { if (el.hasAttribute("inert")) onLeave(); });
    covered.observe(el, { attributes: true, attributeFilter: ["inert"] });
    return () => covered.disconnect();
  }, [panel, onLeave]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !doc) return;
    const shown = frame(doc.objects, performance.now());
    renderPage(el, { width: doc.width, height: doc.height, objects: shown.objects }, imageFor, shown.alphaOf);
  }, [doc, frame, tick, imageFor]);

  const at = order.indexOf(doc?.id ?? canvasId);
  const next = at < 0 ? undefined : order[at + 1];
  const back = order[at - 1];
  const go = (id: string | undefined) => { if (id) onPick(id); };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The editor under it listens too: its undo and delete are not for here.
    e.stopPropagation();
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    const to = e.key === "ArrowRight" || e.key === "PageDown" ? next : e.key === "ArrowLeft" || e.key === "PageUp" ? back : undefined;
    if (to) {
      e.preventDefault();
      go(to);
    }
  };

  const part = doc && point ? pointedPart(doc, point, measure) : null;
  const percent = (value: number, of: number) => `${(value / of) * 100}%`;
  const box = doc && (part ?? { x: 0, y: 0, width: doc.width, height: doc.height });

  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-modal="true"
      aria-label={t("clawdle.liveView", { title: doc?.title ?? "" })}
      tabIndex={-1}
      className="k main-screen-scrim cd-show"
      data-testid="clawdle-presenting"
      onKeyDown={onKeyDown}
      onPointerDown={(e) => { press.current = e.pointerType === "touch" && e.isPrimary ? { x: e.clientX, y: e.clientY } : null; }}
      onPointerUp={(e) => {
        const from = press.current;
        press.current = null;
        if (!from) return;
        const dx = e.clientX - from.x;
        if (Math.abs(dx) >= SWIPE_PX && Math.abs(dx) > 1.5 * Math.abs(e.clientY - from.y)) go(dx < 0 ? next : back);
      }}
      onPointerCancel={() => { press.current = null; }}
    >
      <div className="cd-stage">
        {doc && box && status !== "missing" ? (
          <div className="cd-paper cd-shown" style={{ "--cd-ratio": doc.width / doc.height } as CSSProperties}>
            <canvas ref={canvasRef} role="img" aria-label={t("clawdle.liveView", { title: doc.title })} data-testid="clawdle-present-canvas" data-objects={doc.objects.length} />
            <div
              className="cd-point"
              data-testid="clawdle-point"
              data-way={part ? way : undefined}
              style={{ left: percent(box.x, doc.width), top: percent(box.y, doc.height), width: percent(box.width, doc.width), height: percent(box.height, doc.height) }}
            />
          </div>
        ) : (
          <p className="cd-wait" role="status">{t(status === "missing" ? "clawdle.missing" : status === "reconnecting" ? "clawdle.silent" : "clawdle.loading")}</p>
        )}
      </div>
      {order.length > 1 && (
        <>
          <div className="cd-side"><ToolButton icon="chevron_left" label={t("clawdle.previousCanvas")} disabled={!back} onClick={() => go(back)} testId="clawdle-present-back" /></div>
          <div className="cd-side" data-end=""><ToolButton icon="chevron_right" label={t("clawdle.nextCanvas")} disabled={!next} onClick={() => go(next)} testId="clawdle-present-next" /></div>
        </>
      )}
      <div className="cd-leave"><ToolButton icon="close" label={t("clawdle.leavePresent")} onClick={onLeave} testId="clawdle-present-leave" /></div>
    </div>,
    document.body,
  );
}
