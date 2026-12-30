"use client";

import { createPortal } from "react-dom";
import { CallCrab, CallMotion, CallRoundButton, CloseIcon, HangUpIcon, LaterIcon, PhoneIcon, useCallErrorText } from "@/components/CallParts";
import { IDLE_CALL } from "@/lib/call/call-state";
import type { RingReply } from "@/lib/call/ring-rules";
import { useTr } from "@/lib/i18n-floor";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/**
 * The assistant is ringing the owner: a card at the top of the desktop, the
 * whole screen on a phone. It never takes the focus, no key of somebody typing answers it, so
 * somebody typing cannot open their microphone by accident. It stands over the
 * notice cards: on a phone they would cover who is calling.
 *
 * `ringing` is the call that comes in; `opening` the moment between Answer and
 * the call; `failed` when it could not be opened after all.
 */
export type IncomingStage = "ringing" | "opening" | "failed";

const CRAB = { state: { ...IDLE_CALL, phase: "connecting" as const }, outputLevel: () => 0 };

export default function IncomingCall({ stage, name, about, phone, canAnswer, busy, onReply, onClose }: {
  stage: IncomingStage;
  name: string;
  about: string;
  phone: boolean;
  /** False on a page without a microphone: plain http. */
  canAnswer: boolean;
  busy: boolean;
  onReply: (reply: RingReply) => void;
  /** Leaves `opening` and `failed`. */
  onClose: () => void;
}) {
  const tr = useTr();
  const errorText = useCallErrorText();
  const ringing = stage === "ringing";
  const size = phone ? 76 : 48;
  const icon = phone ? 32 : 21;
  const status = stage === "failed"
    ? tr("call.ring.failed", "The call could not be opened. The message is in the chat.")
    : ringing ? tr("call.ring.calling", "is calling you") : tr("call.status.connecting", "Connecting…");
  const buttons = ringing ? (
    <>
      <CallRoundButton label={tr("call.ring.decline", "Decline")} size={size} tone="end" showLabel onClick={() => { if (!busy) onReply("decline"); }} testId="ring-decline"><HangUpIcon size={icon} /></CallRoundButton>
      <CallRoundButton label={tr("call.ring.later", "Later")} size={size} tone="glass" showLabel onClick={() => { if (!busy) onReply("later"); }} testId="ring-later"><LaterIcon size={icon} /></CallRoundButton>
      {canAnswer && <CallRoundButton label={tr("call.ring.answer", "Answer")} size={size} tone="answer" showLabel onClick={() => { if (!busy) onReply("answer"); }} testId="ring-answer"><PhoneIcon size={icon} /></CallRoundButton>}
    </>
  ) : (
    <CallRoundButton label={tr("call.close", "Close")} size={size} tone="glass" showLabel onClick={onClose} testId="ring-close"><CloseIcon size={icon} /></CallRoundButton>
  );
  const insecure = ringing && !canAnswer && <p data-testid="ring-insecure" style={{ margin: 0, fontSize: phone ? 14 : 12.5, lineHeight: 1.45, color: "rgba(255,255,255,0.8)", textAlign: "center" }}>{errorText("insecure")}</p>;
  const shared = { role: "alertdialog", "aria-modal": false, "aria-labelledby": "ring-name", "aria-describedby": "ring-about", "data-testid": "incoming-call", "data-stage": stage } as const;
  const words: React.CSSProperties = { margin: 0, overflowWrap: "anywhere" };

  if (phone) {
    return createPortal(
      <div {...shared} style={{
        position: "fixed", inset: 0, zIndex: DESKTOP_LAYERS.menu, color: "#fff", overflow: "hidden", display: "flex", flexDirection: "column", alignItems: "center",
        background: "radial-gradient(90% 60% at 20% 10%, rgba(234,88,12,0.5), rgba(234,88,12,0) 100%), radial-gradient(100% 60% at 90% 95%, rgba(20,184,166,0.36), rgba(20,184,166,0) 100%), var(--q-call-ground, #0f1a2b)",
        padding: "calc(env(safe-area-inset-top, 0px) + 72px) 0 calc(env(safe-area-inset-bottom, 0px) + 44px)",
      }}>
        <CallMotion />
        <div style={{ flex: "1 1 0", minHeight: 0, overflowY: "auto", width: "100%", boxSizing: "border-box", padding: "0 28px", display: "flex", flexDirection: "column", alignItems: "center", gap: 14, textAlign: "center" }}>
          <CallCrab call={CRAB} size={118} />
          <h2 id="ring-name" style={{ ...words, fontSize: 24, fontWeight: 600 }}>{name}</h2>
          <p role="status" style={{ ...words, fontSize: 17, color: "rgba(255,255,255,0.86)" }}>{status}</p>
          <p id="ring-about" data-testid="ring-about" style={{ ...words, marginTop: 14, fontSize: 19, lineHeight: 1.45 }}>{about}</p>
        </div>
        {insecure && <div style={{ padding: "0 28px 22px" }}>{insecure}</div>}
        <div style={{ flexShrink: 0, width: "100%", display: "grid", gridAutoFlow: "column", gridAutoColumns: "minmax(0, 116px)", justifyContent: "center" }}>{buttons}</div>
      </div>,
      document.body,
    );
  }
  return createPortal(
    <div {...shared} style={{
      position: "fixed", zIndex: DESKTOP_LAYERS.menu, top: 16, left: "50%", transform: "translateX(-50%)", width: 380, maxWidth: "calc(100vw - 32px)", boxSizing: "border-box",
      padding: 18, borderRadius: 20, color: "#fff", border: "1px solid rgba(255,255,255,0.14)", boxShadow: "0 18px 50px rgba(0,0,0,0.5)",
      background: "radial-gradient(120% 130% at 0% 0%, rgba(234,88,12,0.38), rgba(234,88,12,0) 60%), radial-gradient(120% 130% at 100% 100%, rgba(20,184,166,0.28), rgba(20,184,166,0) 60%), var(--q-call, #172030)",
      display: "flex", flexDirection: "column", gap: 14,
    }}>
      <CallMotion />
      <div style={{ display: "flex", alignItems: "center", gap: 14 }}>
        <CallCrab call={CRAB} size={56} />
        <div style={{ minWidth: 0, flex: 1 }}>
          <div id="ring-name" style={{ fontSize: 15, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{name}</div>
          <div role="status" style={{ fontSize: 13, color: "rgba(255,255,255,0.8)" }}>{status}</div>
        </div>
      </div>
      <p id="ring-about" data-testid="ring-about" style={{ ...words, fontSize: 15, lineHeight: 1.45 }}>{about}</p>
      {insecure}
      <div style={{ display: "flex", justifyContent: "center", gap: 34 }}>{buttons}</div>
    </div>,
    document.body,
  );
}
