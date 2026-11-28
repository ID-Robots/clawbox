"use client";

import { useEffect, useRef } from "react";
import { renderPage } from "@/components/screenshot/render";
import { useCanvasImages } from "@/components/clawdle/assets";
import { useDrawIn } from "@/components/clawdle/draw-in";
import { useT } from "@/lib/i18n";
import { useClawdleCanvas } from "@/lib/clawdle/use-clawdle-canvas";

/**
 * One Clawdle canvas, live and read-only (TASK-2881): what the mini window
 * and the chat's canvas card draw. It follows the canvas's stream through
 * useClawdleCanvas, so a change by the owner or the agent appears here as it
 * lands, the agent's drawing growing in (draw-in.ts). The page keeps its
 * proportions inside whatever box `className` gives it.
 */
export default function ClawdleCanvasView({ canvasId, className = "" }: { canvasId: string; className?: string }) {
  const { t } = useT();
  const drawIn = useDrawIn();
  const { doc, status } = useClawdleCanvas(canvasId, { onOp: drawIn.onOp });
  const { imageFor } = useCanvasImages(doc?.id ?? null, doc?.objects);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const { frame, tick } = drawIn;

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !doc) return;
    const shown = frame(doc.objects, performance.now());
    renderPage(canvas, { width: doc.width, height: doc.height, objects: shown.objects }, imageFor, shown.alphaOf);
  }, [doc, frame, tick, imageFor]);

  const title = doc?.title ?? "";
  return (
    <div
      className={`flex min-h-0 items-center justify-center overflow-hidden ${className}`}
      data-testid="clawdle-view"
      data-status={status}
    >
      {doc ? (
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={t("clawdle.liveView", { title })}
          className="block max-h-full w-full bg-white object-contain"
          style={{ aspectRatio: `${doc.width} / ${doc.height}` }}
          data-testid="clawdle-view-canvas"
        />
      ) : (
        <span className="text-xs text-[var(--text-muted)]">
          {status === "missing" ? t("clawdle.missing") : t("clawdle.loading")}
        </span>
      )}
    </div>
  );
}
