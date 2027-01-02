// The approve/deny card for one pending operator approval.
//
// The reading and the state machine are `gateway-approvals.ts`; this is the
// face. Shaped after `chat-clarify.tsx` deliberately — both are "the agent is
// blocked, waiting on the person at the box", and two different-looking cards
// for the same situation would be a third thing for the owner to learn.
//
// A card NEVER disappears without saying what happened. That is the failure
// behind TASK-612: an approval nothing rendered sat until it expired, and the
// only trace of it is a row in `approval.history`. So a resolved, denied or
// expired approval keeps its card and says which — greyed, without controls.

import { useT } from "@/lib/i18n";
import {
  APPROVAL_NO_DECISION_RECORDED,
  approvalIsActionable,
  approvalsAfterResolve,
  type ApprovalCard,
  type ApprovalDecision,
} from "@/lib/gateway-approvals";
import type { TurnEvent } from "@/lib/harness/transport";

// ── Hermes (TASK-4302) ──────────────────────────────────────────────────────
//
// The same card for a command a Hermes turn waits on. It lives in the turn:
// Hermes says when it is over, so the card has no clock of its own, and once
// answered it goes: the turn beside it shows the command run, or not.

export function hermesApprovalCard(event: Extract<TurnEvent, { kind: "approval" }>, t: (key: string) => string): ApprovalCard {
  return {
    id: event.requestId,
    kind: "exec",
    headline: event.reason,
    detail: event.command,
    context: event.approvable ? [] : [t("chat.approval.rejectOnly")],
    decisions: event.approvable ? ["allow-once", "deny"] : ["deny"],
    severity: "warning",
    createdAtMs: Date.now(),
    expiresAtMs: Number.POSITIVE_INFINITY,
    status: "pending",
    hermes: true,
  };
}

/** Hermes is done with it: gone when it was answered, kept and said when nobody did in time. */
export function approvalsAfterHermesClosed(cards: readonly ApprovalCard[], id: string, expired = false): ApprovalCard[] {
  return cards.flatMap((card) => {
    if (card.id !== id || card.status !== "pending") return [card];
    return expired ? [{ ...card, status: "expired" as const, busy: undefined, error: undefined }] : [];
  });
}

/** The turn is over, and nothing of it can be answered any more. */
export function approvalsAfterHermesTurn(cards: ApprovalCard[]): ApprovalCard[] {
  const over = (card: ApprovalCard) => card.hermes === true && card.status === "pending";
  return cards.some(over) ? cards.filter((card) => !over(card)) : cards;
}

/** What the answer came to: a card Hermes already closed keeps what it says, and a refusal puts the buttons back. */
export function approvalsAfterHermesAnswer(
  cards: ApprovalCard[],
  id: string,
  result: { ok: true } | { ok: false; error: string | null },
): ApprovalCard[] {
  if (result.ok) return approvalsAfterHermesClosed(cards, id);
  if (!cards.some((card) => card.id === id && card.status === "pending")) return cards;
  return approvalsAfterResolve(cards, id, new Error(result.error || APPROVAL_NO_DECISION_RECORDED));
}

/** The label for each decision the request offered, in the gateway's order. */
const DECISION_LABEL: Record<ApprovalDecision, string> = {
  "allow-once": "chat.approval.allowOnce",
  "allow-always": "chat.approval.allowAlways",
  deny: "chat.approval.deny",
};

export interface ApprovalPromptProps {
  card: ApprovalCard;
  /** Now, passed in so the expiry check is the caller's clock and testable. */
  nowMs: number;
  /** Resolve through the gateway. One call per press; the caller marks it busy. */
  onDecide: (card: ApprovalCard, decision: ApprovalDecision) => void | Promise<void>;
  /**
   * How many approvals are waiting on the chat right now, this one included.
   * Above one, a card that offers allow-once also offers "Allow all (N)" —
   * the owner's ask of 2026-09-07, when a turn raised a card per shell
   * command and each wanted its own press. It answers every waiting card
   * with allow-once, one resolve each: a batch of the consent the card
   * already offers, never a standing allow, so a request that refuses
   * `allow-always` is not widened by it.
   */
  pendingCount?: number;
  /** Answer every waiting approval with allow-once. */
  onAllowAll?: () => void | Promise<void>;
}
export function ApprovalPrompt({ card, nowMs, onDecide, pendingCount = 1, onAllowAll }: ApprovalPromptProps) {
  const { t } = useT();
  const actionable = approvalIsActionable(card, nowMs);
  // Pending but past its window is NOT "still waiting": the gateway would
  // refuse the decision, so the card says the same thing the gateway would.
  const lapsed = card.status === "expired" || (card.status === "pending" && card.expiresAtMs <= nowMs);
  const settled = card.status !== "pending" || lapsed;
  const critical = card.severity === "critical";

  const ending = card.status === "allowed"
    ? t("chat.approval.allowed")
    : card.status === "denied"
      ? t("chat.approval.denied")
      : lapsed
        ? t("chat.approval.expired")
        : "";

  if (settled && !card.error) {
    // Decided: one line — what became of it, then what it was — so the record
    // stays without standing between the question and the answer.
    return (
      <div
        data-testid="chat-approval"
        data-approval-id={card.id}
        data-approval-kind={card.kind}
        data-approval-status={lapsed && card.status === "pending" ? "expired" : card.status}
        className="chat-decided"
        data-parted={card.headline && card.detail ? "true" : undefined}
        data-tone={card.status === "allowed" ? "ok" : undefined}
      >
        <span className="material-symbols-rounded" aria-hidden="true">
          {card.status === "allowed" ? "check_circle" : lapsed ? "timer_off" : "block"}
        </span>
        <div style={{ minWidth: 0 }}>
          <span data-testid="chat-approval-result" role="status" aria-live="polite">{ending}</span>{" "}
          {card.headline ? <span data-testid="chat-approval-headline">{card.headline}</span> : null}{" "}
          {card.detail ? (
            // As it was approved: spaces and line breaks can be the difference between two commands.
            <span data-testid="chat-approval-detail" className={card.kind === "exec" ? "chat-decided-code" : undefined} style={{ whiteSpace: "pre-wrap" }}>{card.detail}</span>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="chat-approval"
      data-approval-id={card.id}
      data-approval-kind={card.kind}
      data-approval-status={lapsed && card.status === "pending" ? "expired" : card.status}
      className="chat-ask"
      data-critical={critical && !settled ? "true" : undefined}
      // Settled is a state to SEE. The card stays so a question the box asked
      // never silently vanishes, and it is obviously no longer a control.
      data-settled={settled ? "true" : undefined}
    >
      <div className="chat-ask-head">
        <span className="material-symbols-rounded" aria-hidden="true">
          {settled ? (card.status === "allowed" ? "check_circle" : lapsed ? "timer_off" : "block") : critical ? "warning" : "gpp_maybe"}
        </span>
        <span>{t("chat.approval.title")}</span>
      </div>

      {card.headline ? (
        <div
          data-testid="chat-approval-headline"
          className="chat-ask-lede"
        >
          {card.headline}
        </div>
      ) : null}

      {card.detail ? (
        <div
          data-testid="chat-approval-detail"
          // The command as written, because that is the thing being judged.
          className={card.kind === "exec" ? "chat-ask-code" : "chat-ask-lede"}
          style={card.kind === "exec" ? undefined : { whiteSpace: "pre-wrap" }}
        >
          {card.detail}
        </div>
      ) : null}

      {card.context.length > 0 ? (
        <div data-testid="chat-approval-context" className="chat-ask-note">
          {card.context.join(" · ")}
        </div>
      ) : null}

      {settled ? (
        <div
          data-testid="chat-approval-result"
          role="status"
          aria-live="polite"
          className="chat-ask-note"
        >
          {ending}
        </div>
      ) : (
        <>
          {/* The one state that needs the owner to DO something is the one
              that arrives on its own — from the replay or from a
              `session.approval` push — so it is the one that has to announce
              itself. The terminal line and the failure line already do. */}
          <div
            role="status"
            aria-live="polite"
            className="chat-ask-note"
          >
            {t("chat.approval.summary")}
          </div>
          <div className="chat-ask-actions">
            {card.decisions.map((decision) => (
              <button
                key={decision}
                type="button"
                data-testid="chat-approval-decision"
                data-decision={decision}
                // `aria-disabled`, never the native attribute: a disabled
                // button leaves the tab order, so the keyboard user loses the
                // card the moment a press is in flight. Same rule the email
                // batch card follows, and the handler is what refuses.
                aria-disabled={!actionable}
                onClick={() => {
                  if (!actionable) return;
                  void onDecide(card, decision);
                }}
                className="chat-button"
                data-kind={decision === "deny" ? "danger" : decision === "allow-once" ? "primary" : undefined}
              >
                {card.busy === decision ? t("chat.approval.working") : t(card.hermes && decision === "deny" ? "codingAgent.approvals.reject" : DECISION_LABEL[decision])}
              </button>
            ))}
            {onAllowAll && pendingCount > 1 && card.decisions.includes("allow-once") ? (
              <button
                type="button"
                data-testid="chat-approval-allow-all"
                data-pending-count={pendingCount}
                aria-disabled={!actionable}
                onClick={() => {
                  if (!actionable) return;
                  void onAllowAll();
                }}
                className="chat-button"
              >
                {t("chat.approval.allowAll").replace("{count}", String(pendingCount))}
              </button>
            ) : null}
          </div>
        </>
      )}

      {card.error ? (
        // The gateway's OWN words beside the box's. It has permanent refusals
        // on this path — an id it cannot see, a record bound to another
        // reviewer's device, a window that closed — and a fixed "try again"
        // over one of those is a false failure that invites a retry which can
        // never work. The line the box owns says only what it knows; the
        // reason underneath is the gateway's.
        <div
          data-testid="chat-approval-error"
          role="alert"
          className="chat-ask-note"
          style={{ color: "var(--chat-bad-ink)" }}
        >
          <div>{t("chat.approval.failed")}</div>
          <div data-testid="chat-approval-error-reason" style={{ color: "var(--chat-ink-3)", marginTop: 2 }}>
            {card.error === APPROVAL_NO_DECISION_RECORDED
              ? t("chat.approval.unreadable")
              : card.error}
          </div>
        </div>
      ) : null}
    </div>
  );
}
