"use client";

import { useEffect, useRef, type CSSProperties, type ReactElement, type RefObject } from "react";
import { listenForDeskKeys, openDeskMenu } from "@/components/desk/keys";
import { newLook } from "@/lib/look";

/**
 * A sign of the shell's in the new look (TASK-3907). It wraps the span the shell
 * draws; in a build with the shipped look it is that very element. `name` says
 * which sign stands for a menu's emoji.
 */
export default function DeskGlyph({ name, children }: { name?: string; children: ReactElement }) {
  if (!newLook) return children;
  const { children: text, className = "", style, ...rest } = children.props as { children?: unknown; className?: string; style?: CSSProperties };
  const id = name ?? (typeof text === "string" ? text.trim() : "");
  if (!id) return children;
  const size = typeof style?.fontSize === "number" ? style.fontSize : 18;
  return (
    <span {...rest} className={className.replace("material-symbols-rounded", "desk-glyph")} style={{ ...style, width: size, height: size }} data-glyph={id}>
      <span className="material-symbols-rounded" style={{ fontSize: size }}>{id}</span>
    </span>
  );
}

/** The keyboard in a menu of the shell's (src/components/desk/keys.ts): put the ref on the menu's box. */
export function useDeskMenu(openKey: unknown): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (newLook && openKey && ref.current) return openDeskMenu(ref.current);
  }, [openKey]);
  return ref;
}

/** The desktop's arrow keys: among its icons and the launcher's tiles. */
export function DeskKeys() {
  useEffect(() => {
    if (newLook) return listenForDeskKeys();
  }, []);
  return null;
}
