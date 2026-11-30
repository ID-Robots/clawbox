"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import ClawdleCanvasView from "@/components/clawdle/ClawdleCanvasView";
import { useT } from "@/lib/i18n";
import type { ClawdleChatCard as Card } from "@/lib/clawdle/use-clawdle-chat-cards";

/**
 * A Clawdle canvas the agent presented in the chat, as a small LIVE card
 * (TASK-2881), in the host of the coding-run cards (CodingChatCards.tsx). It
 * is drawn with ClawdleCanvasView, so the agent's shapes appear as they land
 * on the canvas's stream; **Open** pops it out to the Clawdle window and ×
 * puts it away. Only a card on screen opens the stream: the view is mounted
 * while the card is in view (IntersectionObserver, where the engine has one)
 * and the page is visible, and the box keeps its height either way.
 */

const VIEW_HEIGHT = 168;

function subscribeVisibility(onChange: () => void): () => void {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
}

function usePageVisible(): boolean {
  return useSyncExternalStore(subscribeVisibility, () => document.visibilityState !== "hidden", () => false);
}

function useInView(ref: React.RefObject<HTMLElement | null>): boolean {
  const [inView, setInView] = useState(true);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => {
      const entry = entries[entries.length - 1];
      if (entry) setInView(entry.isIntersecting);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return inView;
}

export default function ClawdleChatCard({ card, onOpen, onDismiss }: {
  card: Card;
  /** Pop the canvas out to the Clawdle window. */
  onOpen: () => void;
  /** Put the card away. */
  onDismiss: () => void;
}) {
  const { t } = useT();
  const ref = useRef<HTMLDivElement>(null);
  const inView = useInView(ref);
  const visible = usePageVisible();
  const title = card.title || t("app.clawdle");
  return (
    <div
      ref={ref}
      role="group"
      aria-label={t("clawdle.chat.card", { title })}
      data-testid="clawdle-chat-card"
      data-canvas-id={card.id}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 8,
        padding: "10px 12px",
        borderRadius: 14,
        background: "rgba(0,0,0,0.35)",
        border: "1px solid rgba(255,255,255,0.1)",
        color: "rgba(255,255,255,0.85)",
        fontSize: 12,
        maxWidth: "100%",
        minWidth: 220,
        alignSelf: "stretch",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18, color: "#f97316", flexShrink: 0 }}>draw</span>
        <span
          style={{ fontWeight: 600, fontSize: 12.5, color: "rgba(255,255,255,0.9)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}
          data-testid="clawdle-chat-card-title"
        >
          {title}
        </span>
        <button
          type="button"
          onClick={onOpen}
          title={t("clawdle.chat.openHint")}
          aria-label={t("clawdle.chat.openHint")}
          data-testid="clawdle-chat-card-open"
          // The run card's Open: a 32 px green outline.
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            minHeight: 32,
            minWidth: 32,
            margin: "-6px 0",
            background: "transparent",
            border: "1px solid rgba(52,211,153,0.35)",
            borderRadius: 8,
            color: "#a7f3d0",
            cursor: "pointer",
            font: "inherit",
            fontSize: 12,
            fontWeight: 600,
            padding: "0 10px",
            flexShrink: 0,
          }}
        >
          {t("clawdle.chat.open")}
        </button>
        <button
          type="button"
          onClick={onDismiss}
          title={t("clawdle.chat.dismiss")}
          aria-label={t("clawdle.chat.dismiss")}
          data-testid="clawdle-chat-card-dismiss"
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 44,
            height: 44,
            margin: "-12px -14px -12px 0",
            padding: 0,
            border: 0,
            borderRadius: 8,
            background: "transparent",
            color: "rgba(255,255,255,0.45)",
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>close</span>
        </button>
      </div>
      <div style={{ height: VIEW_HEIGHT, borderRadius: 8, overflow: "hidden", background: "rgba(255,255,255,0.04)" }}>
        {inView && visible ? <ClawdleCanvasView canvasId={card.id} className="h-full" /> : null}
      </div>
    </div>
  );
}
