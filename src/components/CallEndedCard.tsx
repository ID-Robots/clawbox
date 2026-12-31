"use client";

import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { CloseIcon } from "@/components/CallParts";
import { useModalDialog } from "@/hooks/useModalDialog";
import { formatRecordingClock } from "@/lib/chat-voice-input";
import { CALL_PAUSE_MAX_MS } from "@/lib/call/call-state";
import type { CallEngineId } from "@/lib/call/engine";
import { callSummary, type CallLine, type EndedCall } from "@/lib/call/ended-call";
import { CLAWBOX_CRAB_DATA_URI } from "@/lib/clawbox-crab-inline";
import { useTr } from "@/lib/i18n-floor";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/** An engine's name on the card and in Settings. */
export const CALL_ENGINE_NAMES: Record<CallEngineId, readonly [key: string, english: string]> = {
  "openclaw-live": ["call.engine.live", "Live call (GPT-Live)"],
  "clawbox-ai-live": ["call.engine.clawboxAi", "Live call (ClawBox AI)"],
  simple: ["call.engine.simple", "Simple call"],
};

const chevron = (
  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M9 18l6-6-6-6" />
  </svg>
);

function TranscriptPanel({ lines, title, name, onClose }: { lines: CallLine[] | null; title: string; name: string; onClose: () => void }) {
  const tr = useTr();
  const panelRef = useModalDialog<HTMLDivElement>({ onClose });
  const titleId = useId();
  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: DESKTOP_LAYERS.overlay, background: "rgba(3,7,18,0.5)", display: "flex", justifyContent: "flex-end" }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div ref={panelRef} className="chat-surface" role="dialog" aria-modal="true" aria-labelledby={titleId} tabIndex={-1} data-testid="call-transcript"
        style={{ width: "min(400px, 100%)", height: "100%", background: "var(--chat-ground)", borderLeft: "1px solid var(--chat-line)", boxShadow: "var(--chat-shadow-pop)", display: "flex", flexDirection: "column", outline: "none", paddingTop: "env(safe-area-inset-top, 0px)", boxSizing: "border-box" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 10px 14px 18px", borderBottom: "1px solid var(--chat-line)" }}>
          <h2 id={titleId} style={{ margin: 0, flex: 1, minWidth: 0, fontSize: 16, fontWeight: 600 }}>{title}</h2>
          <button type="button" onClick={onClose} aria-label={tr("call.close", "Close")} data-testid="call-transcript-close"
            className="chat-icon-button" style={{ width: 44, height: 44 }}>
            <CloseIcon size={18} />
          </button>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "16px 18px 28px" }}>
          {lines === null ? (
            <p role="status" style={{ margin: 0, fontSize: 14, color: "var(--chat-ink-2)" }}>{tr("call.transcriptLoading", "Loading the transcript…")}</p>
          ) : lines.length === 0 ? (
            <p style={{ margin: 0, fontSize: 14, color: "var(--chat-ink-2)" }}>{tr("call.transcriptEmpty", "Nothing was said in this call.")}</p>
          ) : (
            <dl style={{ margin: 0, display: "flex", flexDirection: "column", gap: 14 }}>
              {lines.map((line, i) => (
                <div key={i}>
                  <dt style={{ fontSize: 12.5, fontWeight: 600, color: line.role === "user" ? "var(--chat-accent-ink)" : "var(--chat-ok-ink)" }}>
                    {line.role === "user" ? tr("call.you", "You") : name}
                  </dt>
                  <dd style={{ margin: "2px 0 0", fontSize: 14.5, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{line.text}</dd>
                </div>
              ))}
            </dl>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** "Call ended", where the call was in the conversation; a press opens what was said. */
export default function CallEndedCard({ call, name, loadTranscript }: {
  call: EndedCall;
  name: string;
  /** What the box holds of the call; empty when it holds nothing. */
  loadTranscript: (call: EndedCall) => Promise<CallLine[]>;
}) {
  const tr = useTr();
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<CallLine[] | null>(null);
  useEffect(() => {
    if (!open) return;
    let gone = false;
    loadTranscript(call).catch(() => []).then((held) => {
      // What the page heard stands in for a history that has not got it.
      if (!gone) setLines(held.length >= call.lines.length ? held : call.lines);
    });
    return () => { gone = true; };
  }, [open, call, loadTranscript]);

  const title = tr("call.endedTitle", "Call ended · {duration}", { duration: formatRecordingClock(call.durationMs) });
  const engine = tr(...CALL_ENGINE_NAMES[call.engine]);
  const summary = callSummary(call.lines);
  return (
    <>
      <button type="button" onClick={() => { setLines(null); setOpen(true); }} data-testid="call-ended-card" aria-haspopup="dialog"
        title={tr("call.transcriptOpen", "Open the transcript")}
        style={{
          width: "100%", maxWidth: 440, display: "flex", alignItems: "center", gap: 12, padding: "10px 12px", borderRadius: 14, textAlign: "left", cursor: "pointer",
          background: "var(--chat-fill-1)", border: "1px solid var(--chat-line-2)", color: "var(--chat-ink)", font: "inherit",
        }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={CLAWBOX_CRAB_DATA_URI} alt="" width={36} height={36} style={{ width: 36, height: 36, objectFit: "contain", flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontSize: 13.5, fontWeight: 600 }}>{title}</span>
          <span style={{ display: "block", fontSize: 12, color: "var(--chat-ink-3)" }}>{engine}</span>
          {call.pausedOut && <span data-testid="call-paused-out" style={{ display: "block", marginTop: 3, fontSize: 12.5, color: "var(--chat-ink-2)" }}>{tr("call.endedPaused", "It was paused for {minutes} minutes, so the call ended.", { minutes: CALL_PAUSE_MAX_MS / 60_000 })}</span>}
          {summary && <span data-testid="call-summary" style={{ display: "block", marginTop: 3, fontSize: 12.5, color: "var(--chat-ink-2)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{summary}</span>}
        </span>
        <span style={{ color: "var(--chat-ink-3)", flexShrink: 0 }}>{chevron}</span>
      </button>
      {open && <TranscriptPanel lines={lines} title={title} name={name} onClose={() => setOpen(false)} />}
    </>
  );
}
