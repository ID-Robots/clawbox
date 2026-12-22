"use client";

import { useLayoutEffect, type RefObject } from "react";

/**
 * Keep a full-screen phone surface on the part of the screen that can be seen.
 *
 * The on-screen keyboard does not shrink the page here (`interactiveWidget:
 * "resizes-visual"` in app/layout.tsx, and iOS never did): it covers the lower
 * half, and the browser pans the page to bring the field up. A chat fixed to
 * the page then had its composer under the keyboard, its header off the top,
 * and could be dragged about. So while something covers the page the surface is
 * laid on the visual viewport itself: its top and its bottom go on the element
 * as `--view-top` and `--view-bottom`, at most once a frame and past React.
 *
 * The visible part is taken as it is, never worked out by subtracting a
 * keyboard, so a browser that resizes the page itself changes nothing: the
 * visible part is the whole page there, and the properties are not set at all.
 *
 * `--view-below` is a shadow in the chat's own ground under the surface: a
 * keyboard on its way down uncovers that strip before it says so, and the
 * desktop showed through.
 */

export interface VisibleArea { top: number; bottom: number }

/** The visible part of the page, or null while that is all of it. `lastTop`: where it began before a pinch. */
export function visibleArea(
  view: { offsetTop: number; height: number; scale: number },
  pageHeight: number,
  lastTop: number,
): VisibleArea | null {
  // Pinched in, the viewport is a window the reader moves over the page. How
  // much the keyboard leaves is still its height, at scale 1; where it is, is not.
  const pinched = Math.abs(view.scale - 1) > 0.01;
  const height = pinched ? view.height * view.scale : view.height;
  // As tall as the page: nothing covers it, whatever offset a closing keyboard left behind.
  if (height >= pageHeight - 1) return null;
  const top = pinched ? lastTop : Math.max(0, view.offsetTop);
  return { top, bottom: top + height };
}

const scrolls = (el: Element, axis: "x" | "y"): boolean => {
  const [size, room] = axis === "y" ? [el.scrollHeight, el.clientHeight] : [el.scrollWidth, el.clientWidth];
  if (size <= room + 1) return false;
  const style = getComputedStyle(el);
  return /auto|scroll/.test(axis === "y" ? style.overflowY : style.overflowX);
};

export function useVisibleArea(ref: RefObject<HTMLElement | null>, enabled: boolean): void {
  useLayoutEffect(() => {
    const el = ref.current;
    const view = window.visualViewport;
    if (!enabled || !el || !view) return;
    let frame: number | null = null;
    let area: VisibleArea | null = null;

    // With the keyboard up the page is taller than what is seen of it, and a
    // finger on anything that does not scroll drags the page. Only then: a
    // listener that may cancel a touch makes every scroll wait for it.
    let start: { x: number; y: number } | null = null;
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      start = event.touches.length === 1 && touch ? { x: touch.clientX, y: touch.clientY } : null;
    };
    const onTouchMove = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!start || event.touches.length !== 1 || !touch || !event.cancelable) return;
      const axis = Math.abs(touch.clientX - start.x) > Math.abs(touch.clientY - start.y) ? "x" : "y";
      for (let at = event.target instanceof Element ? event.target : null; at; at = at === el ? null : at.parentElement) if (scrolls(at, axis)) return;
      event.preventDefault();
    };
    const guard = (on: boolean) => {
      const change = on ? el.addEventListener.bind(el) : el.removeEventListener.bind(el);
      change("touchstart", onTouchStart as EventListener, { passive: true });
      change("touchmove", onTouchMove as EventListener, { passive: false });
    };

    const write = () => {
      frame = null;
      const next = visibleArea(view, document.documentElement.clientHeight, area?.top ?? 0);
      if ((next === null) !== (area === null)) guard(next !== null);
      if (next) {
        if (next.top !== area?.top) el.style.setProperty("--view-top", `${next.top}px`);
        if (next.bottom !== area?.bottom) el.style.setProperty("--view-bottom", `${next.bottom}px`);
        const height = next.bottom - next.top;
        if (!area || height !== area.bottom - area.top) el.style.setProperty("--view-below", [1, 2].map((n) => `0 ${n * height}px 0 0 var(--chat-ground)`).join(", "));
        // The gesture bar's room is under the keyboard now.
        if (!area) el.style.setProperty("--view-safe-bottom", "0px");
      } else if (area) {
        clear();
        // iOS can leave the page where it panned it to.
        if (window.scrollY > 0 || view.offsetTop >= 1) window.scrollTo({ top: 0, behavior: "instant" });
      }
      area = next;
    };
    const clear = () => { for (const name of ["--view-top", "--view-bottom", "--view-below", "--view-safe-bottom"]) el.style.removeProperty(name); };
    const onChange = () => { frame ??= requestAnimationFrame(write); };

    write();
    view.addEventListener("resize", onChange);
    view.addEventListener("scroll", onChange);
    window.addEventListener("resize", onChange);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      view.removeEventListener("resize", onChange);
      view.removeEventListener("scroll", onChange);
      window.removeEventListener("resize", onChange);
      if (area) guard(false);
      clear();
    };
  }, [ref, enabled]);
}
