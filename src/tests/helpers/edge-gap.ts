import { edgeGap, type SnapRect, type SnapZone } from "@/lib/window-snap";

/**
 * `rect`, the whole share of the desktop a zone takes ("top": all of it, as a
 * maximized window does), less the hair such a window keeps from the work
 * area's edges (TASK-4052). A docked chat's side (`rInset`, `lInset`) keeps none.
 */
export function hair(rect: SnapRect, zone: Exclude<SnapZone, null>, rInset = 0, lInset = 0): SnapRect {
  const gap = edgeGap();
  const at = (side: "left" | "right" | "top" | "bottom") => {
    if (side === "left") return zone.includes("right") || lInset > 0 ? 0 : gap;
    if (side === "right") return zone.includes("left") || rInset > 0 ? 0 : gap;
    if (side === "top") return zone.includes("bottom") ? 0 : gap;
    return zone === "top-left" || zone === "top-right" ? 0 : gap;
  };
  return { x: rect.x + at("left"), y: rect.y + at("top"), width: rect.width - at("left") - at("right"), height: rect.height - at("top") - at("bottom") };
}
