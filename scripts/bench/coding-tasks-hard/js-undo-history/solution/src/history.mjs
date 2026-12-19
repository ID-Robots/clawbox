// Undo/redo over the document. A history is never modified: every change
// is a new one, and an action that changes nothing returns the same one.
import { apply } from "./doc.mjs";

const MERGE_MS = 1000;
const NOT_IN_BATCH = new Set(["undo", "redo", "batch"]);

/**
 * `typing`: the rename run the last step is, `{ id, time }`, or null when
 * the last step cannot take a merge.
 */
export function createHistory(doc, { limit = 100 } = {}) {
  return { past: [], present: doc, future: [], limit, typing: null };
}

export const canUndo = (h) => h.past.length > 0;
export const canRedo = (h) => h.future.length > 0;

/** A new step to `doc`: the present goes on the past (at most `limit` kept), the redo steps go. */
function step(h, doc, typing) {
  const past = [...h.past, h.present];
  return { ...h, past: past.slice(Math.max(0, past.length - h.limit)), present: doc, future: [], typing };
}

export function reduce(h, action) {
  switch (action?.type) {
    case "undo":
      if (!canUndo(h)) return h;
      return { ...h, past: h.past.slice(0, -1), present: h.past[h.past.length - 1], future: [h.present, ...h.future], typing: null };
    case "redo":
      if (!canRedo(h)) return h;
      return { ...h, past: [...h.past, h.present], present: h.future[0], future: h.future.slice(1), typing: null };
    case "batch": {
      let doc = h.present;
      for (const a of action.actions ?? []) {
        if (NOT_IN_BATCH.has(a?.type)) throw new TypeError(`${a.type} cannot be part of a batch`);
        doc = apply(doc, a);
      }
      return doc === h.present ? h : step(h, doc, null);
    }
    default: {
      const doc = apply(h.present, action);
      if (doc === h.present) return h;
      const timed = action.type === "rename" && typeof action.time === "number";
      const typing = timed ? { id: action.id, time: action.time } : null;
      const t = h.typing;
      if (timed && t && t.id === action.id && action.time >= t.time && action.time - t.time <= MERGE_MS) {
        return { ...h, present: doc, future: [], typing };
      }
      return step(h, doc, typing);
    }
  }
}
