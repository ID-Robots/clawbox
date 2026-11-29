"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/file-icons";
import { useT } from "@/lib/i18n";
import { ANNOTATION_COLORS, EMOJI_STAMPS, STROKE_WIDTHS, type AnnotationStyle } from "@/lib/screenshot/annotations";
import { toolsShown, type ClawdleTool } from "@/lib/clawdle/tools";

/**
 * Clawdle's toolbar (TASK-2881): ONE row, drawn from the manifest
 * (src/lib/clawdle/tools.ts) in its order — the essentials, then the picture
 * tools while the canvas holds a picture, then one overflow button for the
 * rest. Every button is the same 40 px square with a 20 px glyph; colour,
 * width, export and the overflow open a small panel under their button.
 */

/** The glyph each manifest tool is drawn with (all in the bundled Material Symbols subset). */
export const TOOL_GLYPHS: Readonly<Record<string, string>> = {
  select: "arrow_selector_tool",
  pen: "draw",
  line: "horizontal_rule",
  arrow: "north_east",
  // Outlines, as these tools draw them (the subset's `rectangle` and `circle` are solid).
  rect: "check_box_outline_blank",
  ellipse: "radio_button_unchecked",
  text: "title",
  eraser: "ink_eraser",
  image: "add_photo_alternate",
  color: "palette",
  width: "line_weight",
  undo: "undo",
  redo: "redo",
  export: "ios_share",
  blur: "blur_on",
  pixelate: "grid_on",
  crop: "crop",
  highlighter: "ink_highlighter",
  callout: "chat_bubble",
  step: "counter_1",
  emoji: "add_reaction",
};

/** The tools that are held (a press on the page uses them), as against the buttons that act at once. */
export const DRAW_TOOLS = [
  "select", "pen", "line", "arrow", "rect", "ellipse", "text", "eraser",
  "blur", "pixelate", "crop", "highlighter", "callout", "step", "emoji",
] as const;
export type DrawTool = (typeof DRAW_TOOLS)[number];

export function isDrawTool(id: string): id is DrawTool {
  return (DRAW_TOOLS as readonly string[]).includes(id);
}

export type ExportKind = "png" | "jpg" | "copy";
type Panel = "color" | "width" | "export" | "more";

export function ToolButton({
  icon,
  label,
  active = false,
  disabled = false,
  onClick,
  testId,
  expanded,
  children,
}: {
  icon: string;
  label: string;
  active?: boolean;
  disabled?: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
  testId?: string;
  expanded?: boolean;
  children?: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active || undefined}
      aria-expanded={expanded}
      // `aria-disabled`, not `disabled`: a focused button that becomes disabled
      // swallows the key presses after it (Undo under Ctrl+Z, ScreenshotEditor's rule).
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      data-testid={testId}
      className={`relative flex h-10 w-10 shrink-0 items-center justify-center rounded-lg transition-colors ${
        active
          ? "bg-[var(--coral-bright)] text-white"
          : "text-[var(--text-secondary)] hover:bg-white/[0.08] hover:text-[var(--text-primary)]"
      } ${disabled ? "cursor-default opacity-35 hover:bg-transparent" : "cursor-pointer"}`}
    >
      <Icon name={icon} size={20} />
      {children}
    </button>
  );
}

function Divider() {
  return <span className="mx-1 h-6 w-px shrink-0 bg-white/10" aria-hidden />;
}

export interface ClawdleToolbarProps {
  tool: DrawTool;
  onTool: (tool: DrawTool) => void;
  style: AnnotationStyle;
  onStyle: (patch: Partial<AnnotationStyle>) => void;
  emoji: string;
  onEmoji: (emoji: string) => void;
  hasImage: boolean;
  canUndo: boolean;
  canRedo: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onImage: () => void;
  onExport: (kind: ExportKind) => void;
  busy: boolean;
  /** Drawn at the row's far end: the canvas switcher. */
  trailing?: ReactNode;
}

export default function ClawdleToolbar(props: ClawdleToolbarProps) {
  const { t } = useT();
  const { tool, onTool, style, onStyle, emoji, onEmoji, hasImage, canUndo, canRedo, onUndo, onRedo, onImage, onExport, busy, trailing } = props;
  const shown = toolsShown(hasImage);
  const [panel, setPanel] = useState<{ which: Panel; left: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The button that opened the panel: the focus goes back to it when the panel closes from the keyboard or a choice. */
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const label = (entry: ClawdleTool) => {
    const key = `clawdle.tool.${entry.id}`;
    const text = t(key);
    return text && text !== key ? text : entry.label;
  };

  const closePanel = () => {
    setPanel(null);
    triggerRef.current?.focus({ preventScroll: true });
  };

  // Opened: the focus moves into the panel, which comes after the whole row in the tab order.
  const openPanel = panel?.which ?? null;
  useEffect(() => {
    if (openPanel) panelRef.current?.querySelector<HTMLElement>("button, input")?.focus({ preventScroll: true });
  }, [openPanel]);

  useEffect(() => {
    if (!panel) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (panelRef.current?.contains(target)) return;
      if ((target as Element).closest?.("[data-clawdle-panel-button]")) return;
      setPanel(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      setPanel(null);
      triggerRef.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [panel]);

  const toggle = (which: Panel, e: React.MouseEvent<HTMLButtonElement>) => {
    if (panel?.which === which) return setPanel(null);
    const root = rootRef.current?.getBoundingClientRect();
    const button = e.currentTarget.getBoundingClientRect();
    const left = root ? Math.max(0, Math.min(button.left - root.left, root.width - 280)) : 0;
    triggerRef.current = e.currentTarget;
    setPanel({ which, left });
  };

  const pick = (next: DrawTool, fromPanel = false) => {
    if (fromPanel) closePanel();
    else setPanel(null);
    onTool(next);
  };

  const button = (entry: ClawdleTool) => {
    const id = entry.id;
    const common = { icon: TOOL_GLYPHS[id] ?? "circle", label: label(entry), testId: `clawdle-tool-${id}` };
    if (isDrawTool(id)) return <ToolButton {...common} active={tool === id} onClick={() => pick(id)} />;
    switch (id) {
      case "image":
        return <ToolButton {...common} disabled={busy} onClick={() => { setPanel(null); onImage(); }} />;
      case "undo":
        return <ToolButton {...common} disabled={!canUndo} onClick={onUndo} />;
      case "redo":
        return <ToolButton {...common} disabled={!canRedo} onClick={onRedo} />;
      case "color":
      case "width":
      case "export":
        return (
          <span data-clawdle-panel-button className="contents">
            <ToolButton {...common} expanded={panel?.which === id} disabled={id === "export" && busy} onClick={(e) => toggle(id, e)}>
              {id === "color" && (
                <span className="absolute bottom-1 left-2.5 right-2.5 h-1 rounded-full ring-1 ring-white/60" style={{ backgroundColor: style.color }} aria-hidden />
              )}
            </ToolButton>
          </span>
        );
      default:
        return <ToolButton {...common} onClick={() => setPanel(null)} />;
    }
  };

  const breaksBefore = new Set(["color", "undo", "export"]);
  const moreActive = shown.more.some((entry) => entry.id === tool);

  return (
    <div ref={rootRef} className="relative z-20 shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div
        className="flex items-center gap-1 overflow-x-auto px-2 py-1.5 [scrollbar-width:none]"
        role="toolbar"
        aria-label={t("clawdle.tools")}
        data-testid="clawdle-toolbar"
      >
        {shown.essential.map((entry) => (
          <span key={entry.id} className="contents">
            {breaksBefore.has(entry.id) && <Divider />}
            {button(entry)}
          </span>
        ))}
        {shown.picture.length > 0 && <Divider />}
        {shown.picture.map((entry) => (
          <span key={entry.id} className="contents">
            {button(entry)}
          </span>
        ))}
        <Divider />
        <span data-clawdle-panel-button className="contents">
          <ToolButton
            icon="more_horiz"
            label={t("clawdle.more")}
            active={moreActive}
            expanded={panel?.which === "more"}
            onClick={(e) => toggle("more", e)}
            testId="clawdle-more"
          />
        </span>
        <span className="min-w-2 flex-1" />
        {trailing}
      </div>

      {panel && (
        <div
          ref={panelRef}
          className="absolute top-full mt-1 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)] p-2 shadow-[0_12px_32px_rgba(0,0,0,0.45)]"
          style={{ left: panel.left + 8 }}
          role="dialog"
          aria-label={panel.which === "more" ? t("clawdle.more") : label(shown.essential.find((e) => e.id === panel.which) ?? shown.essential[0])}
          data-testid={`clawdle-panel-${panel.which}`}
        >
          {panel.which === "color" && (
            <div className="grid grid-cols-6 gap-1.5">
              {ANNOTATION_COLORS.map((color) => (
                <button
                  key={color}
                  type="button"
                  title={color}
                  aria-label={`${t("clawdle.tool.color")} ${color}`}
                  aria-pressed={style.color === color}
                  onClick={() => onStyle({ color })}
                  className={`h-8 w-8 cursor-pointer rounded-full border-2 ${style.color === color ? "border-[var(--coral-bright)]" : "border-white/20 hover:border-white/50"}`}
                  style={{ backgroundColor: color }}
                />
              ))}
              <label
                className="relative flex h-8 w-8 cursor-pointer items-center justify-center overflow-hidden rounded-full border-2 border-white/20"
                title={t("clawdle.customColor")}
                style={{ background: "conic-gradient(#ef4444, #facc15, #22c55e, #06b6d4, #3b82f6, #a855f7, #ef4444)" }}
              >
                <input
                  type="color"
                  value={/^#[0-9a-f]{6}$/i.test(style.color) ? style.color : "#111827"}
                  onChange={(e) => onStyle({ color: e.target.value })}
                  aria-label={t("clawdle.customColor")}
                  className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                />
              </label>
            </div>
          )}
          {panel.which === "width" && (
            <div className="flex items-center gap-1">
              {STROKE_WIDTHS.map((width) => (
                <button
                  key={width}
                  type="button"
                  title={`${t("clawdle.tool.width")} ${width}`}
                  aria-label={`${t("clawdle.tool.width")} ${width}`}
                  aria-pressed={style.strokeWidth === width}
                  onClick={() => onStyle({ strokeWidth: width })}
                  className={`flex h-10 w-10 cursor-pointer items-center justify-center rounded-lg text-[var(--text-primary)] ${style.strokeWidth === width ? "bg-white/[0.16]" : "hover:bg-white/[0.08]"}`}
                >
                  <span className="rounded-full bg-current" style={{ width: 20, height: Math.min(width, 14) }} />
                </button>
              ))}
            </div>
          )}
          {panel.which === "export" && (
            <div className="flex min-w-44 flex-col">
              {([
                ["png", "download", t("clawdle.exportPng")],
                ["jpg", "download", t("clawdle.exportJpg")],
                ["copy", "content_copy", t("clawdle.copy")],
              ] as const).map(([kind, icon, text]) => (
                <button
                  key={kind}
                  type="button"
                  onClick={() => {
                    closePanel();
                    onExport(kind);
                  }}
                  className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-left text-sm text-[var(--text-primary)] hover:bg-white/[0.08]"
                  data-testid={`clawdle-export-${kind}`}
                >
                  <Icon name={icon} size={18} />
                  {text}
                </button>
              ))}
            </div>
          )}
          {panel.which === "more" && (
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-1">
                {shown.more.map((entry) => (
                  <ToolButton
                    key={entry.id}
                    icon={TOOL_GLYPHS[entry.id] ?? "circle"}
                    label={label(entry)}
                    active={tool === entry.id}
                    onClick={() => (isDrawTool(entry.id) ? pick(entry.id, true) : closePanel())}
                    testId={`clawdle-tool-${entry.id}`}
                  />
                ))}
              </div>
              <div className="grid grid-cols-6 gap-0.5 border-t border-white/10 pt-1" role="group" aria-label={label(shown.more.find((e) => e.id === "emoji") ?? shown.more[0])}>
                {EMOJI_STAMPS.map((stamp) => (
                  <button
                    key={stamp}
                    type="button"
                    aria-label={stamp}
                    aria-pressed={tool === "emoji" && emoji === stamp}
                    onClick={() => {
                      onEmoji(stamp);
                      pick("emoji", true);
                    }}
                    className={`flex h-9 w-9 cursor-pointer items-center justify-center rounded-lg text-lg ${tool === "emoji" && emoji === stamp ? "bg-white/[0.16]" : "hover:bg-white/[0.08]"}`}
                  >
                    {stamp}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
