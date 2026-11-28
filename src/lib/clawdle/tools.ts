// Clawdle's toolbar manifest (TASK-2881): which tools the window offers, in
// which order, and what each one DOES in the server's vocabulary (model.ts).
//
// Plain data with no runtime import: the window (src/components) draws its
// toolbar from it and the agent-parity test (mcp/) holds every entry to an
// agent tool, so it is imported from both sides of the repo — no `@/`, no
// React, nothing but a type-only import that compiles away.
//
// Three groups:
//   essential  one row, always shown, in this order
//   picture    shown only while the canvas holds an image object
//              (`toolsShown(hasImage)`) — the screenshot tools
//   more       behind an overflow button
//
// `does` is the contract the agent's equivalent must meet: an op of
// model.ts (`add` of an object type, `update` of a field, `remove`, `crop`,
// `undo`, `redo`) or a read (`snapshot` — the PNG export).

import type { ClawdleObjectType, ClawdleOpName } from "./model";

export type ClawdleToolGroup = "essential" | "picture" | "more";

/** What pressing the tool comes down to, as the server sees it. */
export type ClawdleToolAction =
  | { op: "add"; type: ClawdleObjectType }
  | { op: "update"; field: "geometry" | "color" | "strokeWidth" }
  | { op: Exclude<ClawdleOpName, "add" | "update"> }
  | { read: "snapshot" };

export interface ClawdleTool {
  /** Stable id: the window's tool state, the agent-parity test and translations key on it. */
  id: string;
  group: ClawdleToolGroup;
  /** English label; the window looks up `clawdle.tool.<id>` first. */
  label: string;
  does: ClawdleToolAction;
}

export const CLAWDLE_TOOLS: readonly ClawdleTool[] = [
  // ── essentials, one row, in this order ──
  { id: "select", group: "essential", label: "Select", does: { op: "update", field: "geometry" } },
  { id: "pen", group: "essential", label: "Pen", does: { op: "add", type: "pen" } },
  { id: "line", group: "essential", label: "Line", does: { op: "add", type: "line" } },
  { id: "arrow", group: "essential", label: "Arrow", does: { op: "add", type: "arrow" } },
  { id: "rect", group: "essential", label: "Rectangle", does: { op: "add", type: "rect" } },
  { id: "ellipse", group: "essential", label: "Ellipse", does: { op: "add", type: "ellipse" } },
  { id: "text", group: "essential", label: "Text", does: { op: "add", type: "text" } },
  { id: "eraser", group: "essential", label: "Eraser", does: { op: "remove" } },
  { id: "image", group: "essential", label: "Image", does: { op: "add", type: "image" } },
  { id: "color", group: "essential", label: "Colour", does: { op: "update", field: "color" } },
  { id: "width", group: "essential", label: "Width", does: { op: "update", field: "strokeWidth" } },
  { id: "undo", group: "essential", label: "Undo", does: { op: "undo" } },
  { id: "redo", group: "essential", label: "Redo", does: { op: "redo" } },
  { id: "export", group: "essential", label: "Export", does: { read: "snapshot" } },
  // ── only while a picture is on the canvas ──
  { id: "blur", group: "picture", label: "Blur", does: { op: "add", type: "blur" } },
  { id: "pixelate", group: "picture", label: "Pixelate", does: { op: "add", type: "pixelate" } },
  { id: "crop", group: "picture", label: "Crop", does: { op: "crop" } },
  // ── overflow ──
  { id: "highlighter", group: "more", label: "Highlighter", does: { op: "add", type: "highlighter" } },
  { id: "callout", group: "more", label: "Callout", does: { op: "add", type: "callout" } },
  { id: "step", group: "more", label: "Step", does: { op: "add", type: "step" } },
  { id: "emoji", group: "more", label: "Emoji", does: { op: "add", type: "emoji" } },
];

export const CLAWDLE_TOOL_IDS: readonly string[] = CLAWDLE_TOOLS.map((t) => t.id);

/** The tools to draw right now: the picture group only while the canvas holds an image. */
export function toolsShown(hasImage: boolean): { essential: ClawdleTool[]; picture: ClawdleTool[]; more: ClawdleTool[] } {
  return {
    essential: CLAWDLE_TOOLS.filter((t) => t.group === "essential"),
    picture: hasImage ? CLAWDLE_TOOLS.filter((t) => t.group === "picture") : [],
    more: CLAWDLE_TOOLS.filter((t) => t.group === "more"),
  };
}
