"use client";

// The agent's drawing appears the way a hand would draw it (TASK-2881): an
// object the AGENT added arrives on the stream at once, and the window lets
// it grow in over DRAW_IN_MS — a stroke follows its points, a line runs out
// to its end, a box is dragged out from its corner, a text is typed, the rest
// fades in. A call that added ten shapes is drawn one after another, each
// STAGGER_MS behind the last, but never starting more than MAX_LAG_MS after
// it arrived. Nothing here changes the document: it is only
// how the copy the hook holds is painted for a moment.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ClawdleObject } from "@/lib/clawdle/model";
import type { ClawdleOpEvent } from "@/lib/clawdle/use-clawdle-canvas";

export const DRAW_IN_MS = 700;
export const STAGGER_MS = 160;
/** How far ahead a start may be queued: a fast agent's newest shapes are never hidden for long. */
export const MAX_LAG_MS = 1_200;

/** The part of `o` drawn after `p` (0..1) of its draw-in; null when none of it is yet. */
export function drawnSoFar(o: ClawdleObject, p: number): ClawdleObject | null {
  if (p >= 1) return o;
  if (p <= 0) return null;
  switch (o.type) {
    case "pen":
    case "highlighter":
      return { ...o, points: o.points.slice(0, Math.max(1, Math.ceil(o.points.length * p))) };
    case "line":
    case "arrow":
      return { ...o, to: { x: o.from.x + (o.to.x - o.from.x) * p, y: o.from.y + (o.to.y - o.from.y) * p } };
    case "rect":
    case "ellipse":
      return { ...o, rect: { ...o.rect, width: o.rect.width * p, height: o.rect.height * p } };
    case "text":
    case "callout": {
      const chars = Array.from(o.text);
      return { ...o, text: chars.slice(0, Math.max(1, Math.ceil(chars.length * p))).join("") };
    }
    default:
      return o;
  }
}

/** Whether an object is faded in rather than drawn in. */
function fades(o: ClawdleObject): boolean {
  return !["pen", "highlighter", "line", "arrow", "rect", "ellipse", "text", "callout"].includes(o.type);
}

export interface DrawInFrame {
  objects: ClawdleObject[];
  alphaOf: (id: string) => number;
}

export function useDrawIn() {
  const starts = useRef(new Map<string, number>());
  const queueEnd = useRef(0);
  const raf = useRef<number | null>(null);
  const [tick, setTick] = useState(0);

  /** One repaint a frame while anything is still drawing in. */
  const kick = useCallback(() => {
    if (raf.current !== null) return;
    const loop = () => {
      raf.current = null;
      const now = performance.now();
      for (const [id, start] of Array.from(starts.current)) {
        if (now - start >= DRAW_IN_MS) starts.current.delete(id);
      }
      setTick((t) => t + 1);
      if (starts.current.size > 0) raf.current = requestAnimationFrame(loop);
    };
    raf.current = requestAnimationFrame(loop);
  }, []);

  useEffect(
    () => () => {
      if (raf.current !== null) cancelAnimationFrame(raf.current);
      raf.current = null;
    },
    [],
  );

  const onOp = useCallback(
    (e: ClawdleOpEvent) => {
      if (e.own || e.actor !== "agent" || e.op.op !== "add") return;
      const now = performance.now();
      // Never further behind than MAX_LAG_MS: past it, what arrives draws in together.
      const start = Math.min(Math.max(now, queueEnd.current), now + MAX_LAG_MS);
      queueEnd.current = start + STAGGER_MS;
      starts.current.set(e.op.object.id, start);
      kick();
    },
    [kick],
  );

  /** What to paint at `now`: objects still to come left out, those under way part-drawn. */
  const frame = useCallback((objects: readonly ClawdleObject[], now: number): DrawInFrame => {
    if (starts.current.size === 0) return { objects: objects.slice(), alphaOf: () => 1 };
    const alpha = new Map<string, number>();
    const shown: ClawdleObject[] = [];
    for (const o of objects) {
      const start = starts.current.get(o.id);
      const p = start === undefined ? 1 : Math.min(1, Math.max(0, (now - start) / DRAW_IN_MS));
      if (fades(o)) {
        if (p <= 0) continue;
        alpha.set(o.id, p);
        shown.push(o);
        continue;
      }
      const part = drawnSoFar(o, p);
      if (part) shown.push(part);
    }
    return { objects: shown, alphaOf: (id) => alpha.get(id) ?? 1 };
  }, []);

  return { onOp, frame, tick };
}
