"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Icon, Note, State } from "@/components/kit";
import { TEXT_FONT_FAMILY, bitmapToBlob, createBitmap, renderPage, sharedMeasurer } from "@/components/screenshot/render";
import { loadCanvasImages, useCanvasImages } from "@/components/clawdle/assets";
import { useDrawIn } from "@/components/clawdle/draw-in";
import ClawdlePresent, { type ClawdlePresenting } from "@/components/clawdle/ClawdlePresent";
import { imageOp, prepareBlob, uploadAsset } from "@/components/clawdle/open-image";
import ClawdleToolbar, { type DrawTool, type ExportKind } from "@/components/clawdle/toolbar";
import { useT } from "@/lib/i18n";
import {
  type Annotation,
  type AnnotationStyle,
  type TextMeasurer,
  CALLOUT_PADDING,
  EMOJI_STAMPS,
  TEXT_LINE_HEIGHT,
  annotationBounds,
  clampText,
  contrastColor,
  emojiSizeFor,
  fontSizeFor,
  hitTest,
  isMeaningful,
  moveAnnotation,
  nextStepNumber,
  simplifyStroke,
  stepRadiusFor,
  textBlockSize,
} from "@/lib/screenshot/annotations";
import { canCopyImages, copyPngToClipboard } from "@/lib/screenshot/clipboard";
import {
  type Point,
  type Rect,
  type Size,
  clampPoint,
  clampRect,
  distance,
  expandRect,
  formatSize,
  isUsableRegion,
  normalizeRect,
  rectContains,
  rectFromPoints,
} from "@/lib/screenshot/geometry";
import {
  DEFAULT_COLOR,
  DEFAULT_STROKE_WIDTH,
  hasImage,
  newObjectId,
  type ClawdleDoc,
  type ClawdleObject,
  type ClawdleOp,
  type ObjectPatch,
} from "@/lib/clawdle/model";
import { useClawdleCanvas } from "@/lib/clawdle/use-clawdle-canvas";
import { MAX_ZOOM, MIN_ZOOM, clampView, fitView, keepView, moveView, onPixels, pageCorner, readView, stepZoom, wheelZoom, type Seen, type View } from "@/lib/clawdle/view";

/**
 * Clawdle's editor (TASK-2881): the image-editing half of the old Screenshot
 * editor, drawn on a shared canvas instead of a private document.
 *
 * There is NO document of its own here. What is painted is the hook's `doc`
 * (useClawdleCanvas: the server's confirmed copy with this window's unsent
 * ops over it) plus whatever gesture is in flight, and every change — a
 * stroke, a move, a colour, an erase, a crop, undo — is an op handed to the
 * hook's `apply`. So whatever the agent or another desktop does to the canvas
 * appears here as it lands, and undo walks the one timeline everyone shares.
 *
 * The `<canvas>` is as large as the visible area and no larger, whatever the
 * zoom: the page is painted into it moved and scaled (src/lib/clawdle/view.ts).
 * Zoom and position are this window's alone and never an op.
 */

interface TextEdit {
  /** Set when an existing text is being re-edited. */
  id: string | null;
  type: "text" | "callout";
  at: Point;
  tip: Point | null;
  value: string;
  /** The words the box opened with: left as they were, nothing is written back. */
  initial: string;
  color: string;
  strokeWidth: number;
  fontSize: number;
}

type Gesture =
  | { kind: "draw" }
  | { kind: "box"; start: Point }
  | { kind: "move"; id: string; start: Point }
  | { kind: "callout"; tip: Point }
  | { kind: "crop"; start: Point }
  | { kind: "erase" }
  /** A finger's press on a tool that acts at once: done as it lifts, for a second finger may still make it a pinch. */
  | { kind: "press"; act: () => void };

interface Status {
  kind: "ok" | "error";
  text: string;
}

/** How long the view rests before it is written down. */
const KEEP_VIEW_MS = 300;

const PLACEABLE = "image/png,image/jpeg,image/webp,image/gif,image/bmp,image/avif";

function hitObject(o: ClawdleObject, p: Point, tolerance: number, measure: TextMeasurer): boolean {
  return o.type === "image" ? rectContains(normalizeRect(o.rect), p, tolerance) : hitTest(o, p, tolerance, measure);
}

/** The topmost object under `p`: the last drawn wins, as it does on screen. */
function findObjectAt(objects: readonly ClawdleObject[], p: Point, tolerance: number, measure: TextMeasurer): ClawdleObject | null {
  for (let i = objects.length - 1; i >= 0; i--) if (hitObject(objects[i], p, tolerance, measure)) return objects[i];
  return null;
}

function moveObject(o: ClawdleObject, dx: number, dy: number): ClawdleObject {
  return o.type === "image" ? { ...o, rect: { ...o.rect, x: o.rect.x + dx, y: o.rect.y + dy } } : moveAnnotation(o, dx, dy);
}

/**
 * The fields a move changed and no others (moveObject makes new geometry and
 * keeps every other field as it was), so a move does not write back a
 * colour or a text someone else changed meanwhile.
 */
function movePatch(before: ClawdleObject, after: ClawdleObject): ObjectPatch {
  const was = before as unknown as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(after)) {
    if (key !== "id" && key !== "type" && value !== was[key]) patch[key] = value;
  }
  return patch as ObjectPatch;
}

/** The dashed frame around the selected object; `zoom` keeps it one screen pixel wide. */
function drawFrame(ctx: CanvasRenderingContext2D, box: Rect, zoom: number) {
  const pad = 4 / zoom;
  const r = expandRect(box, pad);
  ctx.save();
  ctx.lineWidth = 1.5 / zoom;
  ctx.setLineDash([]);
  ctx.strokeStyle = "rgba(255,255,255,0.95)";
  ctx.strokeRect(r.x, r.y, r.width, r.height);
  ctx.setLineDash([6 / zoom, 4 / zoom]);
  ctx.strokeStyle = "#2563eb";
  ctx.strokeRect(r.x, r.y, r.width, r.height);
  ctx.restore();
}

function fileName(title: string, ext: string): string {
  const stem = title.replace(/[^\p{L}\p{N} _-]+/gu, "").trim().slice(0, 80) || "Clawdle";
  return `${stem}.${ext}`;
}

export interface ClawdleEditorProps {
  canvasId: string;
  /** Drawn at the toolbar's far end: the canvas switcher; as a function, told the id of the canvas on screen (null before it loads). */
  trailing?: ReactNode | ((shownId: string | null) => ReactNode);
  /** The canvas is gone: show the current one instead. */
  onMissing?: () => void;
  /** Present mode: the drawing alone over the whole desktop, on this editor's own live copy. */
  presenting?: ClawdlePresenting | null;
}

export default function ClawdleEditor({ canvasId, trailing, onMissing, presenting }: ClawdleEditorProps) {
  const { t, locale } = useT();
  const measure = useMemo(() => sharedMeasurer(), []);
  const drawIn = useDrawIn();
  /** The doc as it is now, for work that resumes after an await. */
  const docRef = useRef<ClawdleDoc | null>(null);

  /** The view as it is now, null while the page is fitted: several events can come before the next render. */
  const viewRef = useRef<View | null>(null);
  const [view, setViewState] = useState<View | null>(null);
  const unkept = useRef<{ id: string; timer: number } | null>(null);
  const keepNow = useCallback(() => {
    if (!unkept.current) return;
    clearTimeout(unkept.current.timer);
    keepView(unkept.current.id, viewRef.current);
    unkept.current = null;
  }, []);
  const setView = useCallback((next: View | null) => {
    viewRef.current = next;
    setViewState(next);
    if (!docRef.current) return;
    if (unkept.current) clearTimeout(unkept.current.timer);
    unkept.current = { id: docRef.current.id, timer: window.setTimeout(keepNow, KEEP_VIEW_MS) };
  }, [keepNow]);
  useEffect(() => {
    window.addEventListener("pagehide", keepNow);
    return () => {
      window.removeEventListener("pagehide", keepNow);
      keepNow();
    };
  }, [keepNow]);
  /** The page became `rect` of itself: what is left stays where it was on screen. */
  const cutView = useCallback((rect: Rect) => {
    const now = viewRef.current;
    if (now) setView({ ...now, x: now.x - rect.x, y: now.y - rect.y });
  }, [setView]);

  const canvas = useClawdleCanvas(canvasId, {
    onOp: (e) => {
      drawIn.onOp(e);
      if (e.op.op === "crop" && !e.own) cutView(e.op.rect);
    },
  });
  const { doc, apply, undo, redo } = canvas;
  const { imageFor } = useCanvasImages(doc?.id ?? null, doc?.objects);
  useLayoutEffect(() => {
    const was = docRef.current;
    if (doc && was?.id !== doc.id) {
      // The view this canvas was left at. `current` can also move on to another canvas under us.
      keepNow();
      viewRef.current = readView(doc.id);
      setViewState(viewRef.current);
    } else if (doc && was && viewRef.current && (was.width !== doc.width || was.height !== doc.height)) {
      // Cropped, resized or undone, by anyone: the middle of the view stays on what is left of the page.
      setView({ ...viewRef.current, ...clampPoint(viewRef.current, doc) });
    }
    docRef.current = doc;
  }, [doc, keepNow, setView]);

  const [tool, setTool] = useState<DrawTool>("pen");
  const [style, setStyle] = useState<AnnotationStyle>({ color: DEFAULT_COLOR, strokeWidth: DEFAULT_STROKE_WIDTH });
  const [emoji, setEmoji] = useState<string>(EMOJI_STAMPS[0]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [draft, setDraftState] = useState<Annotation | null>(null);
  const draftRef = useRef<Annotation | null>(null);
  const setDraft = useCallback((next: Annotation | null) => {
    draftRef.current = next;
    setDraftState(next);
  }, []);

  const [moving, setMovingState] = useState<{ id: string; dx: number; dy: number } | null>(null);
  const movingRef = useRef<{ id: string; dx: number; dy: number } | null>(null);
  const setMoving = useCallback((next: { id: string; dx: number; dy: number } | null) => {
    movingRef.current = next;
    setMovingState(next);
  }, []);

  const [erasing, setErasingState] = useState<ReadonlySet<string>>(() => new Set());
  const erasingRef = useRef<ReadonlySet<string>>(erasing);
  const setErasing = useCallback((next: ReadonlySet<string>) => {
    erasingRef.current = next;
    setErasingState(next);
  }, []);

  const [cropRect, setCropState] = useState<Rect | null>(null);
  const cropRef = useRef<Rect | null>(null);
  const setCropRect = useCallback((next: Rect | null) => {
    cropRef.current = next;
    setCropState(next);
  }, []);

  const [textEdit, setTextState] = useState<TextEdit | null>(null);
  const textRef = useRef<TextEdit | null>(null);
  const setTextEdit = useCallback((next: TextEdit | null) => {
    textRef.current = next;
    setTextState(next);
  }, []);
  const textInput = useRef<HTMLTextAreaElement>(null);

  const [box, setBox] = useState<Seen>({ width: 0, height: 0, dpr: 1 });
  /** Space is held down: the next press moves the page. */
  const [space, setSpace] = useState(false);
  const [panning, setPanning] = useState(false);
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [dismissedError, setDismissedError] = useState<object | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const gesture = useRef<Gesture | null>(null);
  /** The pointer the gesture in flight belongs to; another one's events are not part of it. */
  const gesturePointer = useRef<number | null>(null);
  /** What the press under way may have changed here, put back when it turns out to be half a pinch. */
  const beforePress = useRef<{ selectedId: string | null; cropRect: Rect | null } | null>(null);
  /** The fingers on the canvas area, and the pointer that pans it: where each is, in the visible area. */
  const held = useRef(new Map<number, Point>());
  /** A pan or a pinch: the view it began from, its pointers, their middle then and how far apart they were. */
  const grip = useRef<{ view: View; pointers: number[]; middle: Point; span: number } | null>(null);
  /** The pointer is over the canvas area: Space is for the page then, not for the button pressed last. */
  const over = useRef(false);

  const page: Size = doc ?? { width: 1, height: 1 };
  const inView = (v: View | null): View => (v ? clampView(v, page, box) : fitView(page, box));
  const shownView = inView(view);
  const { zoom } = shownView;
  /** Where the page's corner is in the visible area. */
  const corner = pageCorner(shownView, box);
  const objects = useMemo(() => doc?.objects ?? [], [doc]);
  const annotations = useMemo(() => objects.filter((o): o is Annotation => o.type !== "image"), [objects]);
  const selected = objects.find((o) => o.id === selectedId) ?? null;
  const withImage = hasImage(doc);
  const hasDoc = doc !== null && canvas.status !== "missing";

  useEffect(() => {
    rootRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const update = () => {
      // Whole device pixels, so that the canvas is never stretched into its box.
      const dpr = window.devicePixelRatio || 1;
      setBox({ width: Math.round(el.clientWidth * dpr) / dpr, height: Math.round(el.clientHeight * dpr) / dpr, dpr });
    };
    update();
    // Moved to a screen of another density: the same size, other pixels.
    const density = window.matchMedia?.(`(resolution: ${box.dpr}dppx)`);
    density?.addEventListener?.("change", update);
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(el);
    return () => {
      density?.removeEventListener?.("change", update);
      observer?.disconnect();
    };
  }, [hasDoc, box.dpr]);

  // What is painted: the canvas as the hook holds it (the agent's newest
  // objects drawing in), with the gesture in flight laid over it.
  const { frame, tick } = drawIn;
  // Under present mode, which paints the same page itself.
  const covered = !!presenting;
  // In step with the boxes over the canvas: the paint is the frame this render is shown in.
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el || !doc || covered || box.width === 0 || box.height === 0) return;
    const handle = requestAnimationFrame(() => {
      const shown = frame(doc.objects, performance.now());
      let list = shown.objects;
      if (moving) list = list.map((o) => (o.id === moving.id ? moveObject(o, moving.dx, moving.dy) : o));
      if (textEdit?.id) list = list.filter((o) => o.id !== textEdit.id);
      if (erasing.size > 0) list = list.filter((o) => !erasing.has(o.id));
      if (draft) list = [...list, draft];
      renderPage(el, { width: doc.width, height: doc.height, objects: list }, imageFor, shown.alphaOf, {
        scale: zoom * box.dpr,
        x: corner.x * box.dpr,
        y: corner.y * box.dpr,
        width: Math.round(box.width * box.dpr),
        height: Math.round(box.height * box.dpr),
      });
      const target = selectedId ? list.find((o) => o.id === selectedId) : null;
      const ctx = target ? el.getContext("2d") : null;
      if (target && ctx) drawFrame(ctx, target.type === "image" ? normalizeRect(target.rect) : annotationBounds(target, measure), zoom);
    });
    return () => cancelAnimationFrame(handle);
  }, [doc, frame, tick, imageFor, moving, textEdit, erasing, draft, selectedId, zoom, corner.x, corner.y, box, measure, covered]);

  const editing = textEdit !== null;
  useEffect(() => {
    if (!editing) return;
    // On the next frame: the press that opened the box is still being handled
    // and would take the focus straight back off it (ScreenshotEditor's rule).
    const handle = requestAnimationFrame(() => textInput.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(handle);
  }, [editing, textEdit?.at.x, textEdit?.at.y, textEdit?.id]);

  const refocus = useCallback(() => {
    requestAnimationFrame(() => {
      if (document.activeElement === document.body) rootRef.current?.focus({ preventScroll: true });
    });
  }, []);

  const send = useCallback((ops: ClawdleOp[]) => {
    if (ops.length > 0) void apply(ops);
  }, [apply]);

  const add = useCallback((object: ClawdleObject) => send([{ op: "add", object }]), [send]);

  const commitText = useCallback(() => {
    const edit = textRef.current;
    if (!edit) return;
    setTextEdit(null);
    refocus();
    const text = clampText(edit.value).replace(/\s+$/, "");
    if (edit.id) {
      const existing = objects.find((o) => o.id === edit.id);
      if (!existing || (existing.type !== "text" && existing.type !== "callout")) return;
      if (!text.trim()) send([{ op: "remove", id: edit.id }]);
      // Untouched words are not an edit: they would undo what the agent wrote meanwhile.
      else if (edit.value !== edit.initial && existing.text !== text) send([{ op: "update", id: edit.id, patch: { text } }]);
      return;
    }
    if (!text.trim()) return;
    const base = { id: newObjectId(), color: edit.color, strokeWidth: edit.strokeWidth, at: edit.at, text, fontSize: edit.fontSize };
    add(edit.type === "callout" ? { ...base, type: "callout", tip: edit.tip ?? edit.at } : { ...base, type: "text" });
  }, [add, objects, refocus, send, setTextEdit]);

  const openText = useCallback(
    (type: "text" | "callout", at: Point, tip: Point | null) => {
      setSelectedId(null);
      setTextEdit({ id: null, type, at, tip, value: "", initial: "", color: style.color, strokeWidth: style.strokeWidth, fontSize: fontSizeFor(style.strokeWidth) });
    },
    [setTextEdit, style],
  );

  /** A pointer's place in the visible area. */
  const toBox = (e: { clientX: number; clientY: number }): Point => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return { x: ((e.clientX - rect.left) / rect.width) * box.width, y: ((e.clientY - rect.top) / rect.height) * box.height };
  };

  const toPage = (e: { clientX: number; clientY: number }): Point => {
    const p = toBox(e);
    return { x: (p.x - corner.x) / zoom, y: (p.y - corner.y) / zoom };
  };

  const tolerance = (e: { pointerType?: string }) => (e.pointerType === "touch" ? 16 : 6) / zoom;

  /** What is on screen now: an object still waiting to draw in can be neither picked nor rubbed out. */
  const painted = (): readonly ClawdleObject[] => {
    const shown = frame(objects, performance.now()).objects;
    if (shown.length === objects.length) return objects;
    const ids = new Set(shown.map((o) => o.id));
    return objects.filter((o) => ids.has(o.id));
  };

  const eraseAt = (p: Point, slack: number) => {
    const hit = findObjectAt(painted().filter((o) => !erasingRef.current.has(o.id)), p, slack, measure);
    if (hit) setErasing(new Set([...erasingRef.current, hit.id]));
  };

  const moveTo = (next: View) => {
    const now = inView(viewRef.current);
    // Nothing moved (a click of the wheel, the end of the zoom): a fitted page goes on following the window.
    if (next.zoom !== now.zoom || distance(next, now) * now.zoom > 0.01) setView(next);
  };

  const zoomTo = (nextZoom: number) => {
    const middle = { x: box.width / 2, y: box.height / 2 };
    moveTo(onPixels(moveView(inView(viewRef.current), page, box, middle, middle, nextZoom), box));
  };

  // By hand, not as `onWheel`: React's own listener is passive, and the browser would zoom or scroll as well.
  const onWheel = useRef<(e: WheelEvent) => void>(() => {});
  useLayoutEffect(() => {
    onWheel.current = (e) => {
      e.preventDefault();
      if (!doc || grip.current) return;
      const now = inView(viewRef.current);
      const at = toBox(e);
      moveTo(moveView(now, page, box, at, at, wheelZoom(now.zoom, e)));
    };
  });
  useEffect(() => {
    const el = viewportRef.current;
    const turn = (e: WheelEvent) => onWheel.current(e);
    el?.addEventListener("wheel", turn, { passive: false });
    return () => el?.removeEventListener("wheel", turn);
  }, []);

  const measureGrip = (pointers: number[]) => {
    const [a, b = a] = pointers.map((id) => held.current.get(id) ?? { x: 0, y: 0 });
    return { middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: distance(a, b) };
  };

  const takeHold = (pointers: number[]) => {
    grip.current = { view: inView(viewRef.current), pointers, ...measureGrip(pointers) };
    setPanning(true);
  };

  const letGo = useCallback(() => {
    grip.current = null;
    setPanning(false);
  }, []);

  /** The stroke, move or press under way was the first finger of a pinch: as if it had never begun. */
  const dropGesture = () => {
    gesture.current = null;
    gesturePointer.current = null;
    setDraft(null);
    setMoving(null);
    setErasing(new Set());
    if (!beforePress.current) return;
    setSelectedId(beforePress.current.selectedId);
    setCropRect(beforePress.current.cropRect);
  };

  /** Ahead of the canvas and of what floats over it: whether this press moves the page instead. */
  const onHold = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!doc) return;
    const finger = e.pointerType === "touch";
    if (finger) {
      // The first finger down: whatever is still listed was lifted where nobody told us.
      if (e.isPrimary) held.current.clear();
      held.current.set(e.pointerId, toBox(e));
    }
    const fingers = Array.from(held.current.keys());
    // A pen or the mouse that is drawing is left alone by a hand on the glass.
    const pinch = finger && fingers.length >= 2 && (gesturePointer.current === null || held.current.has(gesturePointer.current));
    if (grip.current) {
      e.stopPropagation();
    } else if (pinch) {
      e.stopPropagation();
      dropGesture();
      takeHold(fingers.slice(0, 2));
    } else if (!gesture.current && (space || (e.pointerType === "mouse" && e.button === 1))) {
      e.stopPropagation();
      e.currentTarget.setPointerCapture?.(e.pointerId);
      held.current.set(e.pointerId, toBox(e));
      takeHold([e.pointerId]);
    }
    beforePress.current = null;
  };

  const onHoldMove = (e: React.PointerEvent<HTMLDivElement>) => {
    over.current = true;
    if (!held.current.has(e.pointerId)) return;
    held.current.set(e.pointerId, toBox(e));
    const g = grip.current;
    if (!g?.pointers.includes(e.pointerId)) return;
    const { middle, span } = measureGrip(g.pointers);
    moveTo(moveView(g.view, page, box, g.middle, middle, g.span > 0 ? g.view.zoom * (span / g.span) : g.view.zoom));
  };

  const onHoldEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!held.current.delete(e.pointerId) || !grip.current?.pointers.includes(e.pointerId)) return;
    const left = Array.from(held.current.keys());
    // A third finger takes the place of the one that lifted.
    if (left.length >= 2) takeHold(left.slice(0, 2));
    else letGo();
  };

  useEffect(() => {
    // The button or the finger may come up over another window, and nobody tells us.
    const onBlur = () => {
      held.current.clear();
      letGo();
      setSpace(false);
    };
    window.addEventListener("blur", onBlur);
    return () => window.removeEventListener("blur", onBlur);
  }, [letGo]);

  useEffect(() => {
    if (!space) return;
    const onUp = (e: KeyboardEvent) => {
      if (e.key !== " ") return;
      e.preventDefault();
      setSpace(false);
    };
    window.addEventListener("keyup", onUp, true);
    return () => window.removeEventListener("keyup", onUp, true);
  }, [space]);

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!doc || (e.pointerType === "mouse" && e.button !== 0)) return;
    // A second finger while one is drawing neither starts nor joins anything.
    if (gesture.current && e.pointerId !== gesturePointer.current) return;
    /** At once, or for a finger as it lifts: until then a second one may make it a pinch. */
    const press = (act: () => void) => {
      if (e.pointerType !== "touch") return act();
      gesture.current = { kind: "press", act };
      gesturePointer.current = e.pointerId;
    };
    if (textRef.current) {
      // A press outside the text box finishes the typing; it does not also start something new.
      press(commitText);
      return;
    }
    beforePress.current = { selectedId, cropRect: cropRef.current };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    const p = toPage(e);
    const id = newObjectId();
    switch (tool) {
      case "select": {
        const hit = findObjectAt(painted(), p, tolerance(e), measure);
        setSelectedId(hit?.id ?? null);
        if (hit) gesture.current = { kind: "move", id: hit.id, start: p };
        break;
      }
      case "arrow":
      case "line":
        setSelectedId(null);
        setDraft({ id, type: tool, ...style, from: p, to: p });
        gesture.current = { kind: "draw" };
        break;
      case "rect":
      case "ellipse":
      case "blur":
      case "pixelate":
        setSelectedId(null);
        setDraft({ id, type: tool, ...style, rect: { x: p.x, y: p.y, width: 0, height: 0 } });
        gesture.current = { kind: "box", start: p };
        break;
      case "pen":
      case "highlighter":
        setSelectedId(null);
        setDraft({ id, type: tool, ...style, points: [p] });
        gesture.current = { kind: "draw" };
        break;
      case "text":
        press(() => openText("text", p, null));
        break;
      case "callout":
        setSelectedId(null);
        setDraft({ id, type: "line", ...style, from: p, to: p });
        gesture.current = { kind: "callout", tip: p };
        break;
      case "step":
        press(() => add({ id, type: "step", ...style, at: p, number: nextStepNumber(annotations), radius: stepRadiusFor(style.strokeWidth) }));
        break;
      case "emoji":
        press(() => add({ id, type: "emoji", ...style, at: p, emoji, size: emojiSizeFor(style.strokeWidth) }));
        break;
      case "eraser":
        setSelectedId(null);
        gesture.current = { kind: "erase" };
        eraseAt(p, tolerance(e));
        break;
      case "crop":
        setSelectedId(null);
        setCropRect({ x: p.x, y: p.y, width: 0, height: 0 });
        gesture.current = { kind: "crop", start: p };
        break;
    }
    gesturePointer.current = gesture.current ? e.pointerId : null;
  };

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const g = gesture.current;
    if (!g || !doc || e.pointerId !== gesturePointer.current) return;
    const p = toPage(e);
    const current = draftRef.current;
    switch (g.kind) {
      case "draw":
        if (!current) break;
        if (current.type === "arrow" || current.type === "line") setDraft({ ...current, to: p });
        else if (current.type === "pen" || current.type === "highlighter") setDraft({ ...current, points: [...current.points, p] });
        break;
      case "box":
        if (current && "rect" in current) setDraft({ ...current, rect: rectFromPoints(g.start, p) });
        break;
      case "callout":
        if (current && current.type === "line") setDraft({ ...current, to: p });
        break;
      case "move":
        setMoving({ id: g.id, dx: p.x - g.start.x, dy: p.y - g.start.y });
        break;
      case "erase":
        eraseAt(p, tolerance(e));
        break;
      case "crop":
        setCropRect(clampRect(rectFromPoints(g.start, p), doc));
        break;
    }
  };

  const endGesture = (e: React.PointerEvent<HTMLCanvasElement>, cancelled: boolean) => {
    if (gesture.current && e.pointerId !== gesturePointer.current) return;
    const g = gesture.current;
    gesture.current = null;
    gesturePointer.current = null;
    if (!g || !doc) return;
    const p = toPage(e);
    const current = draftRef.current;
    switch (g.kind) {
      case "draw":
      case "box": {
        setDraft(null);
        if (cancelled || !current) break;
        let final: Annotation = current;
        // Measured on screen once zoomed in: a fine stroke keeps its points, a small box is no stray press.
        const closer = Math.max(1, zoom);
        if (final.type === "pen" || final.type === "highlighter") final = { ...final, points: simplifyStroke(final.points, 1.5 / closer) };
        else if ("rect" in final) final = { ...final, rect: normalizeRect(final.rect) };
        if (isMeaningful(final, 4 / closer)) add(final);
        break;
      }
      case "callout": {
        setDraft(null);
        if (cancelled) break;
        // Dragged: the bubble goes where the drag ended. Just pressed: beside the point, and on screen when zoomed in.
        const beside = { x: Math.min(g.tip.x + 36, (box.width - corner.x) / zoom - 40), y: Math.max(g.tip.y - 72, -corner.y / zoom) };
        const at = distance(g.tip, p) * Math.max(1, zoom) >= 12 ? p : beside;
        openText("callout", clampPoint(at, { width: doc.width - 40, height: doc.height - 20 }), g.tip);
        break;
      }
      case "move": {
        const moved = movingRef.current;
        setMoving(null);
        if (cancelled || !moved || (moved.dx === 0 && moved.dy === 0)) break;
        const target = objects.find((o) => o.id === moved.id);
        if (target) send([{ op: "update", id: target.id, patch: movePatch(target, moveObject(target, moved.dx, moved.dy)) }]);
        break;
      }
      case "erase": {
        const ids = Array.from(erasingRef.current);
        setErasing(new Set());
        // One call, so one undo brings back everything the one drag rubbed out.
        if (!cancelled) send(ids.filter((id) => objects.some((o) => o.id === id)).map((id) => ({ op: "remove", id })));
        break;
      }
      case "crop":
        if (cancelled || !cropRef.current || !isUsableRegion(cropRef.current, 4)) setCropRect(null);
        break;
      case "press":
        if (!cancelled) g.act();
        break;
    }
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (tool !== "select") return;
    const hit = findObjectAt(painted(), toPage(e), 6 / zoom, measure);
    if (!hit || (hit.type !== "text" && hit.type !== "callout")) return;
    setTextEdit({
      id: hit.id,
      type: hit.type,
      at: hit.at,
      tip: hit.type === "callout" ? hit.tip : null,
      value: hit.text,
      initial: hit.text,
      color: hit.color,
      strokeWidth: hit.strokeWidth,
      fontSize: hit.fontSize,
    });
  };

  const deleteSelected = () => {
    if (!selected) return;
    send([{ op: "remove", id: selected.id }]);
    setSelectedId(null);
  };

  const applyStyle = (patch: Partial<AnnotationStyle>) => {
    setStyle((prev) => ({ ...prev, ...patch }));
    if (selected && selected.type !== "image") send([{ op: "update", id: selected.id, patch }]);
    const edit = textRef.current;
    if (edit) {
      const strokeWidth = patch.strokeWidth ?? edit.strokeWidth;
      setTextEdit({ ...edit, color: patch.color ?? edit.color, strokeWidth, fontSize: fontSizeFor(strokeWidth) });
    }
  };

  const chooseTool = (next: DrawTool) => {
    if (textRef.current) commitText();
    if (next !== "crop") setCropRect(null);
    if (next !== "select") setSelectedId(null);
    setTool(next);
  };

  const applyCrop = () => {
    const rect = cropRef.current;
    if (!doc || !rect) return;
    const area = clampRect(
      { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      doc,
    );
    if (!isUsableRegion(area, 2)) return;
    cutView(area);
    void apply([{ op: "crop", rect: area }]).then((answer) => {
      // Refused: the page is whole again round what is on screen. ("closed" is this window going away, not an answer.)
      if (!answer.ok && answer.code !== "closed" && docRef.current?.id === doc.id) cutView({ ...area, x: -area.x, y: -area.y });
    });
    setCropRect(null);
    setSelectedId(null);
    setTool("select");
  };

  const placeImage = async (file: File) => {
    if (!doc || busy) return;
    setBusy(true);
    setStatus(null);
    try {
      const image = await prepareBlob(file);
      const asset = await uploadAsset(doc.id, image);
      // Fitted into most of the page and centred; never stretched past its own size. The
      // page as it is NOW: it may have been resized or cropped while the picture uploaded.
      const latest = docRef.current;
      const pageNow = latest && latest.id === doc.id ? latest : doc;
      const scale = Math.min(1, (pageNow.width * 0.8) / image.width, (pageNow.height * 0.8) / image.height);
      const width = Math.max(1, Math.round(image.width * scale));
      const height = Math.max(1, Math.round(image.height * scale));
      const answer = await apply([imageOp(asset, { x: Math.round((pageNow.width - width) / 2), y: Math.round((pageNow.height - height) / 2), width, height })]);
      if (!answer.ok) setStatus({ kind: "error", text: t("clawdle.imageFailed") });
      else setTool("select");
    } catch {
      setStatus({ kind: "error", text: t("clawdle.imageFailed") });
    } finally {
      setBusy(false);
    }
  };

  const exportBlob = async (format: "png" | "jpg"): Promise<Blob> => {
    if (!doc) throw new Error("no canvas");
    const pictures = await loadCanvasImages(doc.id, doc.objects);
    const out = createBitmap(doc.width, doc.height);
    renderPage(out, doc, pictures);
    return bitmapToBlob(out, format);
  };

  const onExport = async (kind: ExportKind) => {
    if (!doc || busy) return;
    if (kind === "copy" && !canCopyImages()) {
      // Plain http is not a secure context: the browser hides the picture clipboard entirely.
      setStatus({ kind: "error", text: t("clawdle.copyUnavailable") });
      return;
    }
    setBusy(true);
    setStatus(null);
    try {
      if (kind === "copy") {
        // Started inside the click's gesture, with the PNG still being encoded.
        await copyPngToClipboard(exportBlob("png"));
        setStatus({ kind: "ok", text: t("clawdle.copied") });
      } else {
        const blob = await exportBlob(kind);
        const url = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = url;
        link.download = fileName(doc.title, kind);
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30_000);
      }
    } catch {
      setStatus({ kind: "error", text: kind === "copy" ? t("clawdle.copyFailed") : t("clawdle.exportFailed") });
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const target = e.target as HTMLElement;
    if (target.tagName === "TEXTAREA" || target.tagName === "INPUT" || target.tagName === "SELECT") return;
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    // Going over the buttons from the keyboard: Space presses them, wherever the pointer was left.
    if (e.key === "Tab") over.current = false;
    if (e.key === " " && !mod && !e.altKey) {
      // So do the ones that float over the canvas: no press leaves the focus on them, they go with it.
      const button = target.closest("button");
      if (button && (!over.current || viewportRef.current?.contains(button))) return;
      e.preventDefault();
      setSpace(true);
    } else if (mod && key === "z" && !e.shiftKey) {
      e.preventDefault();
      void undo();
    } else if (mod && (key === "y" || (key === "z" && e.shiftKey))) {
      e.preventDefault();
      void redo();
    } else if ((e.key === "Delete" || e.key === "Backspace") && selected) {
      e.preventDefault();
      deleteSelected();
    } else if (e.key === "Escape") {
      if (cropRef.current) {
        e.stopPropagation();
        setCropRect(null);
      } else if (selected) {
        e.stopPropagation();
        setSelectedId(null);
      }
    }
  };

  const activeStyle: AnnotationStyle = selected && selected.type !== "image" ? { color: selected.color, strokeWidth: selected.strokeWidth } : style;
  const hand = panning ? "grabbing" : space ? "grab" : undefined;
  const cursor = hand ?? (tool === "select" ? (moving ? "grabbing" : "default") : tool === "text" ? "text" : "crosshair");
  const percent = (value: number) => new Intl.NumberFormat(locale, { style: "percent", useGrouping: false, maximumFractionDigits: value < MIN_ZOOM ? 1 : 0 }).format(value);
  const hookError = canvas.error && canvas.error !== dismissedError ? canvas.error : null;
  const shownStatus: Status | null = status ?? (hookError ? { kind: "error", text: t("clawdle.refused") } : null);

  // The text box while typing: sized to what has been typed, in screen pixels.
  let textBox: { left: number; top: number; width: number; height: number; padding: number } | null = null;
  if (textEdit) {
    const block = textBlockSize(textEdit.value || t("clawdle.textPlaceholder"), textEdit.fontSize, measure);
    const padding = textEdit.type === "callout" ? CALLOUT_PADDING : 2;
    textBox = {
      left: textEdit.at.x * zoom,
      top: textEdit.at.y * zoom,
      width: (block.width + padding * 2 + textEdit.fontSize) * zoom + 2,
      height: (block.height + padding * 2) * zoom + 2,
      padding: padding * zoom,
    };
  }

  return (
    <div className="k-app">
    <div ref={rootRef} tabIndex={-1} onKeyDown={onKeyDown} className="k cd" data-testid="clawdle-editor">
      <ClawdleToolbar
        tool={tool}
        onTool={chooseTool}
        style={activeStyle}
        onStyle={applyStyle}
        emoji={emoji}
        onEmoji={setEmoji}
        hasImage={withImage}
        canUndo={canvas.canUndo}
        canRedo={canvas.canRedo}
        onUndo={() => void undo()}
        onRedo={() => void redo()}
        onImage={() => fileInput.current?.click()}
        onExport={(kind) => void onExport(kind)}
        busy={busy || !doc}
        trailing={typeof trailing === "function" ? trailing(doc?.id ?? null) : trailing}
      />
      <input
        ref={fileInput}
        type="file"
        accept={PLACEABLE}
        hidden
        data-testid="clawdle-image-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void placeImage(file);
        }}
      />

      <div
        ref={viewportRef}
        className="cd-ground"
        style={{ cursor: hand }}
        data-testid="clawdle-viewport"
        onPointerDownCapture={onHold}
        onPointerMove={onHoldMove}
        onPointerUp={onHoldEnd}
        onPointerCancel={onHoldEnd}
        onLostPointerCapture={onHoldEnd}
        onPointerLeave={() => { over.current = false; }}
        // The browser's own middle-button scrolling, and the focus leaving a text being typed.
        onMouseDown={(e) => { if (e.button === 1 || space) e.preventDefault(); }}
      >
        {!doc || !hasDoc ? (
          // One live region for all of it: that the connection is lost is said as the word before it was.
          <div className="cd-wait" role="status" data-testid="clawdle-placeholder">
            {canvas.status === "missing"
              ? <State icon="delete" title={t("clawdle.missing")} action={onMissing && <Button kind="main" onClick={onMissing}>{t("clawdle.openCurrent")}</Button>} />
              : canvas.status === "reconnecting"
                ? <State icon="cloud_off" title={t("clawdle.silent")}>{t("clawdle.silentHelp")}</State>
                : <p><Icon name="" spin /> {t("clawdle.loading")}</p>}
          </div>
        ) : (
          // The page's outline and what is laid over it. The canvas in it stays on the visible area, cut to the page so that beside it there is nothing to press.
          <div
            className="cd-paper"
            style={{ left: corner.x, top: corner.y, width: doc.width * zoom, height: doc.height * zoom }}
          >
            <canvas
              ref={canvasRef}
              aria-label={t("clawdle.canvasLabel")}
              data-testid="clawdle-canvas"
              data-objects={doc.objects.length}
              style={{
                left: -corner.x,
                top: -corner.y,
                width: box.width,
                height: box.height,
                clipPath: `inset(${[corner.y, box.width - corner.x - doc.width * zoom, box.height - corner.y - doc.height * zoom, corner.x].map((side) => `${Math.max(0, side)}px`).join(" ")})`,
                cursor,
              }}
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={(e) => endGesture(e, false)}
              onPointerCancel={(e) => endGesture(e, true)}
              // Capture lost without an up (fires after a normal up too, by when nothing is left to end).
              onLostPointerCapture={(e) => endGesture(e, true)}
              onDoubleClick={onDoubleClick}
              onContextMenu={(e) => e.preventDefault()}
            />
            {cropRect && tool === "crop" && (
              <div
                className="cd-crop"
                style={{
                  left: cropRect.x * zoom,
                  top: cropRect.y * zoom,
                  width: cropRect.width * zoom,
                  height: cropRect.height * zoom,
                }}
              />
            )}
            {textEdit && textBox && (
              <textarea
                ref={textInput}
                value={textEdit.value}
                placeholder={t("clawdle.textPlaceholder")}
                spellCheck={false}
                onChange={(e) => setTextEdit({ ...textEdit, value: clampText(e.target.value) })}
                onBlur={commitText}
                onPointerDown={(e) => e.stopPropagation()}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === "Escape") {
                    e.preventDefault();
                    setTextEdit(null);
                    refocus();
                  } else if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    commitText();
                  }
                }}
                data-testid="clawdle-text-input"
                className="cd-typing"
                style={{
                  left: textBox.left,
                  top: textBox.top,
                  width: Math.max(textBox.width, 48),
                  height: Math.max(textBox.height, 20),
                  padding: textBox.padding,
                  fontFamily: TEXT_FONT_FAMILY,
                  fontWeight: 600,
                  fontSize: textEdit.fontSize * zoom,
                  lineHeight: TEXT_LINE_HEIGHT,
                  color: textEdit.type === "callout" ? contrastColor(textEdit.color) : textEdit.color,
                  background: textEdit.type === "callout" ? textEdit.color : "rgba(255, 255, 255, 0.6)",
                }}
              />
            )}
          </div>
        )}

        {tool === "crop" && doc && (
          // Over the canvas rather than in a bar of its own, so the page does not shift under the pointer.
          <div className="cd-float cd-cut" data-testid="clawdle-crop-panel">
            <span>{cropRect && isUsableRegion(cropRect, 4) ? formatSize(cropRect) : t("clawdle.cropHint")}</span>
            <Button kind="main" small onClick={applyCrop} disabled={!cropRect || !isUsableRegion(cropRect, 4)} testId="clawdle-crop-apply">{t("clawdle.cropApply")}</Button>
            <Button small onClick={() => chooseTool("select")}>{t("clawdle.cancel")}</Button>
          </div>
        )}

        {canvas.status === "reconnecting" && hasDoc && (
          <div className="cd-float cd-again" role="status" data-testid="clawdle-reconnecting"><Icon name="sync" spin />{t("clawdle.reconnecting")}</div>
        )}
      </div>

      {hasDoc && (
        // `aria-disabled` at the limits, not `disabled`: see ToolButton.
        <div className="cd-zoom" role="toolbar" aria-label={t("clawdle.zoom")} data-testid="clawdle-zoom">
          <Button kind="quiet" small only icon="remove" aria-label={t("screenshot.zoomOut")} title={t("screenshot.zoomOut")} aria-disabled={zoom <= MIN_ZOOM || undefined} onClick={() => zoomTo(stepZoom(zoom, -1))} testId="clawdle-zoom-out" />
          <output data-testid="clawdle-zoom-level">{percent(zoom)}</output>
          <Button kind="quiet" small only icon="add" aria-label={t("screenshot.zoomIn")} title={t("screenshot.zoomIn")} aria-disabled={zoom >= MAX_ZOOM || undefined} onClick={() => zoomTo(stepZoom(zoom, 1))} testId="clawdle-zoom-in" />
          <Button kind="quiet" small icon="fit_screen" aria-label={t("clawdle.zoomFit")} title={t("clawdle.zoomFit")} onClick={() => setView(null)} testId="clawdle-zoom-fit"><span className="cd-wide">{t("clawdle.zoomFit")}</span></Button>
          <Button kind="quiet" small aria-label={t("clawdle.zoomReset")} title={t("clawdle.zoomReset")} onClick={() => zoomTo(1)} testId="clawdle-zoom-reset"><span className="cd-wide">{t("clawdle.zoomReset")}</span><span className="cd-slim">{percent(1)}</span></Button>
        </div>
      )}

      {shownStatus && (
        <div className="cd-said">
          <Note
            tone={shownStatus.kind === "error" ? "bad" : "good"} testId="clawdle-status"
            action={<Button small onClick={() => { setStatus(null); if (canvas.error) setDismissedError(canvas.error); }}>{t("clawdle.dismiss")}</Button>}
          >{shownStatus.text}</Note>
        </div>
      )}

      {presenting && <ClawdlePresent {...presenting} canvasId={canvasId} canvas={canvas} drawIn={drawIn} imageFor={imageFor} />}
    </div>
    </div>
  );
}
