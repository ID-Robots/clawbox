"use client";

import { useEffect, useRef, type CSSProperties, type ReactElement, type RefObject } from "react";
import { builtInDesktopStyle, useDesktopStylePack } from "@/lib/desktop-style";

/**
 * A shell glyph that a desktop style direction may redraw. It wraps the span
 * the shell already draws and, with no direction on, returns that very element,
 * so the shipped markup is unchanged. `name` is for a glyph that is not a
 * Material Symbols name in the child's text (the menus' emoji).
 */
export default function DeskGlyph({ name, children }: { name?: string; children: ReactElement }) {
  const pack = useDesktopStylePack();
  if (!pack) return children;
  const { children: text, className = "", style, ...rest } = children.props as { children?: unknown; className?: string; style?: CSSProperties };
  const id = name ?? (typeof text === "string" ? text.trim() : "");
  const size = typeof style?.fontSize === "number" ? style.fontSize : 18;
  const drawn = pack.glyph(id, size);
  if (!drawn) return children;
  return (
    <span
      {...rest}
      className={className.replace("material-symbols-rounded", "desk-glyph")}
      style={{ ...style, width: size, height: size }}
      data-glyph={id}
    >
      {drawn}
    </span>
  );
}

/**
 * The menu keys of a direction (arrows, Home/End, type-ahead, focus back where
 * it was) on a menu of the shell's that has none today. Put the ref on the
 * menu's box; with no direction on it does nothing.
 */
export function useDeskMenu(openKey: unknown): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  const pack = useDesktopStylePack();
  useEffect(() => {
    if (!pack || !openKey || !ref.current) return;
    return pack.openMenu(ref.current);
  }, [pack, openKey]);
  return ref;
}

/** Loads the direction this build was made with; nothing at all without the flag. */
export function DeskStyleLoader() {
  useEffect(() => {
    const choice = builtInDesktopStyle();
    if (choice) void import("@/components/desk/pack").then((m) => m.activateDesktopStyle(choice));
  }, []);
  return null;
}
