"use client";

import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import * as kv from "@/lib/client-kv";

const never = () => () => undefined;
const asksForStillness = () => window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches ?? false;

/** How long the mascot takes to go and to come back. */
export const MASCOT_FADE_MS = 180;

/*
 * On the mascot's own element, not on a box around it: a half-clear box would
 * put it in a layer of its own, and it would dip behind the taskbar as it goes.
 */
const FADE_CSS = `
@keyframes mascot-stage-in { from { opacity: 0 } }
[data-mascot-stage] > [data-mascot] { animation: mascot-stage-in ${MASCOT_FADE_MS}ms ease-out; }
[data-mascot-stage="going"] > [data-mascot] { opacity: 0; transition: opacity ${MASCOT_FADE_MS}ms ease-in; }
[data-mascot-stage="going"] * { pointer-events: none !important; }
@media (prefers-reduced-motion: reduce) { [data-mascot-stage] > [data-mascot] { animation: none; } }
`;

/**
 * Where the desktop's mascot stands (TASK-3907). `away`, it is taken off the
 * page: no picture, press, bubble or timer. It fades on the way out, and from
 * the start it is not drawn at all, so nothing flashes while the desktop loads.
 *
 * The owner's switch for the mascot is not this: it is the mascot's own, kept
 * under `clawbox-mascot-hidden`. Should it be moved while the mascot is away,
 * it is kept here the way the mascot itself would have.
 */
export default function MascotStage({ away, fade, children }: { away: boolean; /** Only a look that sends it away has a coming and going. */ fade: boolean; children: ReactNode }) {
  const [gone, setGone] = useState(away);
  const still = useSyncExternalStore(never, asksForStillness, () => false);
  const drawn = !away || (!gone && !still);

  useEffect(() => {
    const timer = setTimeout(() => setGone(away), away && !still ? MASCOT_FADE_MS : 0);
    return () => clearTimeout(timer);
  }, [away, still]);

  useEffect(() => {
    if (drawn) return;
    const onShow = () => kv.remove("clawbox-mascot-hidden");
    const onHide = () => kv.set("clawbox-mascot-hidden", "1");
    window.addEventListener("clawbox-show-mascot", onShow);
    window.addEventListener("clawbox-hide-mascot", onHide);
    return () => { window.removeEventListener("clawbox-show-mascot", onShow); window.removeEventListener("clawbox-hide-mascot", onHide); };
  }, [drawn]);

  if (!drawn) return null;
  return (
    <div style={{ display: "contents" }} data-mascot-stage={!fade ? undefined : away ? "going" : "here"} inert={away}>
      {fade && <style>{FADE_CSS}</style>}
      {children}
    </div>
  );
}
