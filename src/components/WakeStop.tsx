"use client";

import { switchWakeWord, useWakePage } from "@/lib/call/wake-listen";
import { useTr } from "@/lib/i18n-floor";

/** The phone bar's microphone, there while this page listens for the wake phrase. One press switches that off. */
export default function WakeStop({ size, className }: { size: number; className: string }) {
  const tr = useTr();
  const { listening } = useWakePage();
  if (listening !== "listening") return null;
  const stop = tr("call.wake.stop", "Stop listening");
  return (
    <button type="button" onClick={() => switchWakeWord(false)} title={stop} aria-label={stop} data-testid="wake-word-sign" data-state={listening} className={className}>
      <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: size }}>mic</span>
    </button>
  );
}
