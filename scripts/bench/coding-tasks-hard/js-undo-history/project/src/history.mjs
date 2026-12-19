// Undo/redo over the document.
import { apply } from "./doc.mjs";

export function createHistory(doc) {
  return { past: [], present: doc, future: [] };
}

export const canUndo = (h) => h.past.length > 0;
export const canRedo = (h) => h.future.length > 0;

export function reduce(h, action) {
  if (action.type === "undo") {
    if (!canUndo(h)) return h;
    return { past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future] };
  }
  if (action.type === "redo") {
    if (!canRedo(h)) return h;
    return { past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1) };
  }
  const doc = apply(h.present, action);
  return { past: [...h.past, h.present], present: doc, future: h.future };
}
