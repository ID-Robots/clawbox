"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Icon } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { ANNOTATION_COLORS, EMOJI_STAMPS, STROKE_WIDTHS, type AnnotationStyle } from "@/lib/screenshot/annotations";
import { toolsShown, type ClawdleTool } from "@/lib/clawdle/tools";

/**
 * Clawdle's toolbar (TASK-2881): ONE row, drawn from the manifest
 * (src/lib/clawdle/tools.ts) in its order — the essentials, then the picture
 * tools while the canvas holds a picture, then one overflow button for the
 * rest. Every button is the same 40 px square with a 20 px glyph and says its
 * name under the pointer; colour, width, export and the overflow open a small
 * panel under their button. Where the window is too narrow for one row the
 * tools go on to a second one: a row that scrolled out of sight hid half of them.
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
  // Escape takes the tool's name away until the pointer or the keyboard comes to it again: it can lie over another tool.
  const [quiet, setQuiet] = useState(false);
  const [at, setAt] = useState(false);
  useEffect(() => {
    if (!at) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setQuiet(true); };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [at]);
  const come = () => { setAt(true); setQuiet(false); };
  return (
    <button
      type="button"
      className="cd-tool"
      data-quiet={quiet ? "" : undefined}
      onPointerEnter={come}
      onPointerLeave={(e) => setAt(e.currentTarget === document.activeElement)}
      onFocus={come}
      onBlur={(e) => setAt(e.currentTarget.matches(":hover"))}
      aria-label={label}
      aria-pressed={active || undefined}
      aria-expanded={expanded}
      // `aria-disabled`, not `disabled`: a focused button that becomes disabled
      // swallows the key presses after it (Undo under Ctrl+Z, ScreenshotEditor's rule).
      aria-disabled={disabled || undefined}
      onClick={disabled ? undefined : onClick}
      data-testid={testId}
    >
      <Icon name={icon} />
      {children}
      <span className="cd-word" aria-hidden="true">{label}</span>
    </button>
  );
}

const EXPORTS: readonly { kind: ExportKind; icon: string; words: string }[] = [
  { kind: "png", icon: "download", words: "clawdle.exportPng" },
  { kind: "jpg", icon: "download", words: "clawdle.exportJpg" },
  { kind: "copy", icon: "content_copy", words: "clawdle.copy" },
];

function Divider() {
  return <span className="cd-line" aria-hidden />;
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
  /** Drawn at the row's far end (above the tools in a narrow window): which canvas, and where it can go. */
  trailing?: ReactNode;
}

export default function ClawdleToolbar(props: ClawdleToolbarProps) {
  const { t } = useT();
  const { tool, onTool, style, onStyle, emoji, onEmoji, hasImage, canUndo, canRedo, onUndo, onRedo, onImage, onExport, busy, trailing } = props;
  const shown = toolsShown(hasImage);
  const [panel, setPanel] = useState<{ which: Panel; left: number; top: number; room?: number } | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  /** The button that opened the panel: the focus goes back to it when the panel closes from the keyboard or a choice. */
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  const label = (entry: ClawdleTool) => {
    const key = `clawdle.tool.${entry.id}`;
    const text = t(key);
    return text && text !== key ? text : entry.label;
  };

  const closePanel = useCallback(() => {
    setPanel(null);
    triggerRef.current?.focus({ preventScroll: true });
  }, []);

  // Opened: the focus moves into the panel, which comes after the whole row in the tab order.
  const openPanel = panel?.which ?? null;
  useEffect(() => {
    if (openPanel) panelRef.current?.querySelector<HTMLElement>("button, input")?.focus({ preventScroll: true });
  }, [openPanel]);

  /** Under its own button (the tools may stand in two rows), and no taller than what is left of the window. */
  const place = (which: Panel, trigger: HTMLElement) => {
    const root = rootRef.current?.getBoundingClientRect();
    const button = trigger.getBoundingClientRect();
    if (!root) return { which, left: 0, top: 0 };
    const top = button.bottom - root.top + 6;
    const end = rootRef.current?.closest(".cd")?.getBoundingClientRect().bottom;
    return { which, left: Math.max(0, Math.min(button.left - root.left, root.width - 280)), top, room: end ? Math.max(120, end - root.top - top - 8) : undefined };
  };

  // The window was made another size: the button the panel hangs from may stand elsewhere.
  useEffect(() => {
    const root = rootRef.current;
    if (!openPanel || !root) return;
    const observer = new ResizeObserver(() => { if (triggerRef.current) setPanel(place(openPanel, triggerRef.current)); });
    observer.observe(root.closest(".cd") ?? root);
    return () => observer.disconnect();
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
    triggerRef.current = e.currentTarget;
    setPanel(place(which, e.currentTarget));
  };

  const pick = (next: DrawTool, fromPanel = false) => {
    if (fromPanel) closePanel();
    else setPanel(null);
    onTool(next);
  };

  const exportAs = (kind: ExportKind) => {
    closePanel();
    onExport(kind);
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
          <span data-clawdle-panel-button className="cd-group">
            <ToolButton {...common} expanded={panel?.which === id} disabled={id === "export" && busy} onClick={(e) => toggle(id, e)}>
              {id === "color" && (
                <span className="cd-ink" style={{ backgroundColor: style.color }} aria-hidden />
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
    <div ref={rootRef} className="cd-top">
      <div className="cd-bar">
        <div className="cd-tools" role="toolbar" aria-label={t("clawdle.tools")} data-testid="clawdle-toolbar">
          {shown.essential.map((entry) => (
            <span key={entry.id} className="cd-group">
              {breaksBefore.has(entry.id) && <Divider />}
              {button(entry)}
            </span>
          ))}
          {shown.picture.length > 0 && <Divider />}
          {shown.picture.map((entry) => <span key={entry.id} className="cd-group">{button(entry)}</span>)}
          <Divider />
          <span data-clawdle-panel-button className="cd-group">
            <ToolButton
              icon="more_horiz"
              label={t("clawdle.more")}
              active={moreActive}
              expanded={panel?.which === "more"}
              onClick={(e) => toggle("more", e)}
              testId="clawdle-more"
            />
          </span>
        </div>
        {trailing}
      </div>

      {panel && (
        <div
          ref={panelRef}
          className="cd-panel"
          style={{ left: panel.left + 8, top: panel.top, maxHeight: panel.room }}
          role="dialog"
          aria-label={panel.which === "more" ? t("clawdle.more") : label(shown.essential.find((e) => e.id === panel.which) ?? shown.essential[0])}
          data-testid={`clawdle-panel-${panel.which}`}
        >
          {panel.which === "color" && (
            <div className="cd-colours">
              {ANNOTATION_COLORS.map((color) => (
                <button
                  key={color} type="button" className="cd-colour" title={color}
                  aria-label={`${t("clawdle.tool.color")} ${color}`} aria-pressed={style.color === color}
                  onClick={() => onStyle({ color })} style={{ backgroundColor: color }}
                />
              ))}
              <label className="cd-colour cd-any" title={t("clawdle.customColor")}>
                <input
                  type="color"
                  value={/^#[0-9a-f]{6}$/i.test(style.color) ? style.color : "#111827"}
                  onChange={(e) => onStyle({ color: e.target.value })}
                  aria-label={t("clawdle.customColor")}
                />
              </label>
            </div>
          )}
          {panel.which === "width" && (
            <div className="cd-row">
              {STROKE_WIDTHS.map((width) => (
                <button key={width} type="button" className="cd-tool" aria-label={`${t("clawdle.tool.width")} ${width}`} aria-pressed={style.strokeWidth === width} onClick={() => onStyle({ strokeWidth: width })}>
                  <span className="cd-width" style={{ height: Math.min(width, 14) }} />
                </button>
              ))}
            </div>
          )}
          {panel.which === "export" && EXPORTS.map((one) => (
            <button key={one.kind} type="button" className="cd-item" onClick={() => exportAs(one.kind)} data-testid={`clawdle-export-${one.kind}`}>
              <Icon name={one.icon} />{t(one.words)}
            </button>
          ))}
          {panel.which === "more" && (
            <>
              {shown.more.filter((entry) => entry.id !== "emoji").map((entry) => (
                <button key={entry.id} type="button" className="cd-item" aria-pressed={tool === entry.id} onClick={() => (isDrawTool(entry.id) ? pick(entry.id, true) : closePanel())} data-testid={`clawdle-tool-${entry.id}`}>
                  <Icon name={TOOL_GLYPHS[entry.id] ?? "circle"} />{label(entry)}
                </button>
              ))}
              {shown.more.filter((entry) => entry.id === "emoji").map((entry) => (
                <div key={entry.id} role="group" aria-label={label(entry)}>
                  <button type="button" className="cd-item" aria-pressed={tool === entry.id} onClick={() => pick("emoji", true)} data-testid={`clawdle-tool-${entry.id}`}><Icon name={TOOL_GLYPHS.emoji} />{label(entry)}</button>
                  <div className="cd-stamps">
                    {EMOJI_STAMPS.map((stamp) => (
                      <button key={stamp} type="button" className="cd-stamp" aria-label={stamp} aria-pressed={tool === "emoji" && emoji === stamp} onClick={() => { onEmoji(stamp); pick("emoji", true); }}>{stamp}</button>
                    ))}
                  </div>
                </div>
              ))}
            </>
          )}
        </div>
      )}
    </div>
  );
}
