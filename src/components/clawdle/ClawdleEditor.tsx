"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/file-icons";
import { TEXT_FONT_FAMILY, bitmapToBlob, createBitmap, renderPage, sharedMeasurer } from "@/components/screenshot/render";
import { loadCanvasImages, useCanvasImages } from "@/components/clawdle/assets";
import { useDrawIn } from "@/components/clawdle/draw-in";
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
  fitZoom,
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
  type ClawdleObject,
  type ClawdleOp,
  type ObjectPatch,
} from "@/lib/clawdle/model";
import { useClawdleCanvas } from "@/lib/clawdle/use-clawdle-canvas";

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
  | { kind: "erase" };

interface Status {
  kind: "ok" | "error";
  text: string;
}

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
}

export default function ClawdleEditor({ canvasId, trailing, onMissing }: ClawdleEditorProps) {
  const { t } = useT();
  const measure = useMemo(() => sharedMeasurer(), []);
  const drawIn = useDrawIn();
  const canvas = useClawdleCanvas(canvasId, { onOp: drawIn.onOp });
  const { doc, apply, undo, redo } = canvas;
  const { imageFor } = useCanvasImages(doc?.id ?? null, doc?.objects);
  /** The doc as it is now, for work that resumes after an await. */
  const docRef = useRef(doc);
  useEffect(() => {
    docRef.current = doc;
  }, [doc]);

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

  const [box, setBox] = useState<Size>({ width: 0, height: 0 });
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

  const page: Size = doc ?? { width: 1, height: 1 };
  const zoom = fitZoom(page, { width: box.width - 32, height: box.height - 32 }, 1);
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
    const update = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasDoc]);

  // What is painted: the canvas as the hook holds it (the agent's newest
  // objects drawing in), with the gesture in flight laid over it.
  const { frame, tick } = drawIn;
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !doc) return;
    const handle = requestAnimationFrame(() => {
      const shown = frame(doc.objects, performance.now());
      let list = shown.objects;
      if (moving) list = list.map((o) => (o.id === moving.id ? moveObject(o, moving.dx, moving.dy) : o));
      if (textEdit?.id) list = list.filter((o) => o.id !== textEdit.id);
      if (erasing.size > 0) list = list.filter((o) => !erasing.has(o.id));
      if (draft) list = [...list, draft];
      renderPage(el, { width: doc.width, height: doc.height, objects: list }, imageFor, shown.alphaOf);
      const target = selectedId ? list.find((o) => o.id === selectedId) : null;
      const ctx = target ? el.getContext("2d") : null;
      if (target && ctx) drawFrame(ctx, target.type === "image" ? normalizeRect(target.rect) : annotationBounds(target, measure), zoom);
    });
    return () => cancelAnimationFrame(handle);
  }, [doc, frame, tick, imageFor, moving, textEdit, erasing, draft, selectedId, zoom, measure]);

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

  const toPage = (e: { clientX: number; clientY: number }): Point => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!doc || !rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return { x: ((e.clientX - rect.left) / rect.width) * doc.width, y: ((e.clientY - rect.top) / rect.height) * doc.height };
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

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!doc || (e.pointerType === "mouse" && e.button !== 0)) return;
    // A second finger while one is drawing neither starts nor joins anything.
    if (gesture.current && e.pointerId !== gesturePointer.current) return;
    if (textRef.current) {
      // A press outside the text box finishes the typing; it does not also start something new.
      commitText();
      return;
    }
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
        openText("text", p, null);
        break;
      case "callout":
        setSelectedId(null);
        setDraft({ id, type: "line", ...style, from: p, to: p });
        gesture.current = { kind: "callout", tip: p };
        break;
      case "step":
        add({ id, type: "step", ...style, at: p, number: nextStepNumber(annotations), radius: stepRadiusFor(style.strokeWidth) });
        break;
      case "emoji":
        add({ id, type: "emoji", ...style, at: p, emoji, size: emojiSizeFor(style.strokeWidth) });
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
        if (final.type === "pen" || final.type === "highlighter") final = { ...final, points: simplifyStroke(final.points) };
        else if ("rect" in final) final = { ...final, rect: normalizeRect(final.rect) };
        if (isMeaningful(final)) add(final);
        break;
      }
      case "callout": {
        setDraft(null);
        if (cancelled) break;
        // Dragged: the bubble goes where the drag ended. Just pressed: beside the point.
        const at = distance(g.tip, p) >= 12 ? p : { x: g.tip.x + 36, y: g.tip.y - 72 };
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
    send([{ op: "crop", rect: area }]);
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
    if (mod && key === "z" && !e.shiftKey) {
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
  const cursor = tool === "select" ? (moving ? "grabbing" : "default") : tool === "text" ? "text" : "crosshair";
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
    <div
      ref={rootRef}
      tabIndex={-1}
      onKeyDown={onKeyDown}
      className="flex h-full min-h-0 flex-col bg-[var(--bg-deep)] text-[var(--text-primary)] outline-none"
      data-testid="clawdle-editor"
    >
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
        className="hidden"
        data-testid="clawdle-image-input"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void placeImage(file);
        }}
      />

      <div ref={viewportRef} className="relative flex min-h-0 flex-1 overflow-auto bg-[#0b0f17]" data-testid="clawdle-viewport">
        {!doc || !hasDoc ? (
          <div className="m-auto flex flex-col items-center gap-3 p-6 text-center text-sm text-[var(--text-secondary)]" data-testid="clawdle-placeholder">
            {canvas.status === "missing" ? (
              <>
                <span>{t("clawdle.missing")}</span>
                {onMissing && (
                  <button type="button" onClick={onMissing} className="cursor-pointer rounded-lg bg-white/[0.1] px-3 py-1.5 text-sm hover:bg-white/[0.18]">
                    {t("clawdle.openCurrent")}
                  </button>
                )}
              </>
            ) : (
              <span>{t("clawdle.loading")}</span>
            )}
          </div>
        ) : (
          <div className="m-auto shrink-0 p-4">
            <div
              className="relative bg-white shadow-[0_0_0_1px_rgba(255,255,255,0.08),0_12px_40px_rgba(0,0,0,0.5)]"
              style={{ width: doc.width * zoom, height: doc.height * zoom }}
            >
              <canvas
                ref={canvasRef}
                aria-label={t("clawdle.canvasLabel")}
                data-testid="clawdle-canvas"
                data-objects={doc.objects.length}
                className="block h-full w-full"
                style={{ touchAction: "none", cursor, backgroundColor: "#ffffff" }}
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
                  className="pointer-events-none absolute border border-white"
                  style={{
                    left: cropRect.x * zoom,
                    top: cropRect.y * zoom,
                    width: cropRect.width * zoom,
                    height: cropRect.height * zoom,
                    boxShadow: "0 0 0 100000px rgba(0, 0, 0, 0.55)",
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
                  className="absolute resize-none overflow-hidden whitespace-pre rounded-md border border-dashed border-slate-500 outline-none placeholder:text-current placeholder:opacity-50"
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
          </div>
        )}

        {tool === "crop" && doc && (
          // Over the canvas rather than in a bar of its own, so the page does not shift under the pointer.
          <div className="absolute left-1/2 top-3 flex -translate-x-1/2 items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] px-3 py-1.5 text-sm shadow-lg" data-testid="clawdle-crop-panel">
            <span className="whitespace-nowrap tabular-nums text-[var(--text-secondary)]">
              {cropRect && isUsableRegion(cropRect, 4) ? formatSize(cropRect) : t("clawdle.cropHint")}
            </span>
            <button
              type="button"
              onClick={applyCrop}
              disabled={!cropRect || !isUsableRegion(cropRect, 4)}
              className="h-8 cursor-pointer whitespace-nowrap rounded-lg bg-[var(--coral-bright)] px-3 text-sm font-medium text-white hover:brightness-110 disabled:cursor-default disabled:opacity-40"
              data-testid="clawdle-crop-apply"
            >
              {t("clawdle.cropApply")}
            </button>
            <button type="button" onClick={() => chooseTool("select")} className="h-8 cursor-pointer rounded-lg bg-white/[0.08] px-3 text-sm hover:bg-white/[0.14]">
              {t("clawdle.cancel")}
            </button>
          </div>
        )}

        {canvas.status === "reconnecting" && (
          <div className="absolute right-3 top-3 flex items-center gap-1.5 rounded-full bg-amber-500/20 px-2.5 py-1 text-xs text-amber-100" role="status" data-testid="clawdle-reconnecting">
            <Icon name="sync" size={14} className="motion-safe:animate-spin" />
            {t("clawdle.reconnecting")}
          </div>
        )}
      </div>

      {shownStatus && (
        <div
          className={`flex shrink-0 items-center gap-2 border-t px-3 py-2 text-sm ${
            shownStatus.kind === "error" ? "border-red-500/30 bg-red-500/10 text-red-200" : "border-emerald-500/30 bg-emerald-500/10 text-emerald-100"
          }`}
          role={shownStatus.kind === "error" ? "alert" : "status"}
          data-testid="clawdle-status"
        >
          <Icon name={shownStatus.kind === "error" ? "error" : "check_circle"} size={18} className="shrink-0" />
          <span className="min-w-0 flex-1">{shownStatus.text}</span>
          <button
            type="button"
            onClick={() => {
              setStatus(null);
              if (canvas.error) setDismissedError(canvas.error);
            }}
            title={t("clawdle.dismiss")}
            aria-label={t("clawdle.dismiss")}
            className="shrink-0 cursor-pointer rounded-md p-1 hover:bg-white/[0.08]"
          >
            <Icon name="close" size={18} />
          </button>
        </div>
      )}
    </div>
  );
}
