"use client";

import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useT } from "@/lib/i18n";
import { boxNowMs, formatBoxTime } from "@/lib/box-clock";
import {
  PROGRESS_CARD_COLLAPSED_KEY,
  claimProgressCardAutoRefresh,
  formatProgressCardSince,
  isProgressCardStale,
  progressCardAge,
  progressCardCounts,
  progressCardCurrentStep,
  progressCardWaitingFor,
  progressStepWaitingFor,
  readProgressCardCollapsed,
  useProgressCardDismissal,
  useProgressCardStaleMinutes,
  writeProgressCardCollapsed,
  type ProgressCard,
  type ProgressCardRefreshState,
  type ProgressStepStatus,
} from "@/lib/chat-progress-card";
import {
  parseProgressMarkdown,
  progressInlineText,
  type ProgressBar,
  type ProgressBlock,
  type ProgressInline,
} from "@/lib/progress-card-markdown";

// ── The agent's "Task progress" card, pinned over the composer (TASK-896) ────
//
// The OpenClaw Control UI keeps the session's progress card — the one the agent
// maintains with its `progress_card` tool — in a collapsible surface inside the
// composer. The ClawBox chat showed nothing of it, so an owner chatting here
// never saw what the agent was working on. This is that surface: a header row
// that is also the fold toggle (title, "Updated N ago", the step the agent is
// on, the done/total count), and under it the note — Markdown parsed by
// `progress-card-markdown.ts` into React elements, never HTML — and the plan.
//
// It sits IN the column between the transcript and the composer, never over
// either: the transcript is the flex child that gives up the height, and the
// body is capped (the Control UI's 300px, tighter on a short or narrow screen —
// see CARD_CSS) and scrolls inside itself, so a long card cannot push the text
// box away.
// Folding it is remembered in localStorage and shared by both chat surfaces.
//
// Beside the header sit the Control UI's controls for putting it away
// (TASK-2147): refresh (ask the agent to bring the card up to date), clear
// (trash: the session's saved card, for every client) and dismiss (X: this
// chat only, until the agent writes a newer card — remembered across reloads).
// Refresh and clear need a card with a home on the server and are drawn only
// where the caller hands them in; the X works on any card.
//
// TASK-3662: a card whose step in progress nobody has written for longer than
// the owner's setting (default 20 min) is drawn STALE — no spinner, "Not
// updated since 16:51" — and asks the session for ONE refresh by itself
// (`claimProgressCardAutoRefresh`); a step or note line "Waiting for you: …"
// is shown at the top and counted as blocked, not in progress.

const TITLE_FG = "var(--chat-ink)";
const BODY_FG = "var(--chat-ink)";
const MUTED_FG = "var(--chat-ink-3)";
const HAIRLINE = "var(--chat-line)";
const CORAL = "var(--chat-accent)";
const DONE_GREEN = "var(--chat-ok-ink)";
const WAITING_AMBER = "var(--chat-wait-ink)";
const MONO = "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

/** How often "Updated N ago" is re-read while the card is on screen. */
const AGE_TICK_MS = 30_000;

// The body's ceiling: the Control UI's 300px, but never more than about a
// third of the screen — the chat panel is shorter than the window, and on a
// short screen (a laptop browser, a phone with its keyboard up) the transcript
// has to keep most of the height. Anything taller scrolls inside the card.
// The header's break point is measured on the fold toggle, not the card, so
// the buttons beside it count against the room the title and time have; the
// buttons grow to a finger's size on a touch screen. The summary has no width
// of its own (`flex: 1 1 0`): it fills what the time leaves, so on a phone the
// time stays whole while any summary is left to give up.
const CARD_CSS = `
.chat-progress-body { max-height: min(300px, 34dvh); }
@media (max-height: 760px) { .chat-progress-body { max-height: min(220px, 28dvh); } }
@media (max-width: 640px) { .chat-progress-body { max-height: min(240px, 30dvh); } }
@keyframes chat-progress-spin { to { transform: rotate(360deg) } }
@keyframes chat-progress-sweep { 0% { transform: translateX(-100%) } 100% { transform: translateX(250%) } }
.chat-progress-spinner { animation: chat-progress-spin 0.9s linear infinite; }
.chat-progress-indeterminate { animation: chat-progress-sweep 1.4s ease-in-out infinite; }
@media (prefers-reduced-motion: reduce) {
  .chat-progress-spinner { animation: none; }
  .chat-progress-indeterminate { animation: none; transform: translateX(75%); }
}
.chat-progress-body a:focus-visible, .chat-progress-toggle:focus-visible, .chat-progress-action:focus-visible { outline: 2px solid var(--chat-focus); outline-offset: 2px; }
.chat-progress-toggle { container: chat-progress / inline-size; }
.chat-progress-actions { display: flex; align-items: center; gap: 2px; padding-right: 6px; flex-shrink: 0; }
.chat-progress-action { width: 28px; height: 28px; padding: 0; border: none; border-radius: 8px; background: none; color: ${MUTED_FG}; cursor: pointer; display: flex; align-items: center; justify-content: center; flex-shrink: 0; transition: background 0.15s, color 0.15s; }
.chat-progress-action:hover:not([aria-disabled="true"]) { background: var(--chat-accent-tint); color: ${CORAL}; }
.chat-progress-action.chat-progress-danger:hover:not([aria-disabled="true"]) { background: var(--chat-bad-tint); color: var(--chat-bad-ink); }
.chat-progress-action[aria-disabled="true"] { cursor: default; }
@media (pointer: coarse) { .chat-progress-action { width: 34px; height: 34px; } }
.chat-progress-head { flex: 1; min-width: 0; display: flex; align-items: baseline; gap: 6px; overflow: hidden; white-space: nowrap; }
.chat-progress-title { flex-shrink: 0; }
.chat-progress-meta { display: contents; }
.chat-progress-sep { flex-shrink: 0; }
.chat-progress-time, .chat-progress-summary { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.chat-progress-time { flex-shrink: 1; }
.chat-progress-summary { flex: 1 1 0; }
@container chat-progress (max-width: 374px) {
  .chat-progress-head { flex-direction: column; align-items: stretch; gap: 1px; }
  .chat-progress-title { overflow: hidden; text-overflow: ellipsis; }
  .chat-progress-meta { display: flex; align-items: baseline; gap: 6px; min-width: 0; overflow: hidden; }
  .chat-progress-meta > .chat-progress-sep:first-child { display: none; }
}
`;

export function ChatProgressCard({
  card,
  onClear,
  onRefresh,
  refreshState = "idle",
}: {
  card: ProgressCard;
  /**
   * Clear the session's saved card (the trash). Resolves true once it is
   * gone, false when a newer card was kept instead; rejects on a refusal.
   * Absent where the card has no server-side state to clear.
   */
  onClear?: (card: ProgressCard) => Promise<boolean>;
  /** Ask the agent to bring the card up to date. Absent where nothing can. */
  onRefresh?: () => void;
  refreshState?: ProgressCardRefreshState;
}) {
  const { t, locale } = useT();
  const bodyId = useId();
  const [collapsed, setCollapsed] = useState(() => readProgressCardCollapsed());
  // The box's clock (src/lib/box-clock.ts): the gateway stamped `updatedAt`.
  const [now, setNow] = useState(() => boxNowMs());
  const { dismissed, dismiss, forget } = useProgressCardDismissal(card);
  const sectionRef = useRef<HTMLElement>(null);
  // A clear in flight, or the one that failed — for the revision it was asked on.
  const [clearing, setClearing] = useState<{ revision: number; state: "pending" | "failed" } | null>(null);

  // A second chat surface (the popup and the full page in two tabs) folding the card folds this one.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === PROGRESS_CARD_COLLAPSED_KEY) setCollapsed(event.newValue === "1");
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  // "Updated 2h ago" has to keep counting while nothing new arrives; a new
  // revision re-reads the clock at once so it never says "5m ago" for a write
  // that just landed.
  useEffect(() => {
    const tick = () => setNow(boxNowMs());
    const first = window.setTimeout(tick, 0);
    const timer = window.setInterval(tick, AGE_TICK_MS);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [card.revision, card.updatedAt]);

  const blocks = useMemo(() => parseProgressMarkdown(card.markdown), [card.markdown]);
  const { done, total, blocked } = progressCardCounts(card);
  const current = progressCardCurrentStep(card);
  const summary = current?.step ?? firstLine(blocks);
  const waitingFor = progressCardWaitingFor(card);
  // Only a note that waits, with no step saying so, blocks the step in progress (progressCardCounts' rule).
  const noteWaiting = waitingFor !== null && !card.steps.some((s) => progressStepWaitingFor(s) !== null);
  const staleMinutes = useProgressCardStaleMinutes();
  const stale = staleMinutes !== null && isProgressCardStale(card, now, staleMinutes);

  // A stale card asks its session for one refresh by itself — once per write
  // of the card, across reloads and both chat surfaces, never in a loop. Not
  // for a card the owner put away, nor while a refresh is already out.
  useEffect(() => {
    if (!stale || !onRefresh || dismissed || refreshState !== "idle") return;
    if (claimProgressCardAutoRefresh(card)) onRefresh();
  }, [stale, onRefresh, dismissed, refreshState, card]);

  // Everything the agent wrote was stripped (a note of nothing but raw HTML): nothing left to show.
  if (blocks.length === 0 && card.steps.length === 0) return null;
  // The owner put this very card away; the agent's next write brings it back.
  if (dismissed) return null;

  const age = progressCardAge(card.updatedAt, now);
  const updatedIso = card.updatedAt !== null ? new Date(card.updatedAt).toISOString() : undefined;
  const updatedFull = card.updatedAt !== null ? formatBoxTime(card.updatedAt, locale) : undefined;
  // Far ahead of the box's clock there is no age to give: the time itself.
  const agoText = age === null
    ? null
    : age.unit === "ahead"
      ? updatedFull ?? null
      : age.unit === "now"
        ? t("chat.progressCard.justNow")
        : age.unit === "minutes"
          ? t("chat.progressCard.minutesAgo", { n: age.n })
          : age.unit === "hours"
            ? t("chat.progressCard.hoursAgo", { n: age.n })
            : t("chat.progressCard.daysAgo", { n: age.n });

  const toggle = () => {
    const next = !collapsed;
    setCollapsed(next);
    writeProgressCardCollapsed(next);
  };

  // Busy buttons stay focusable (aria-disabled, not disabled), so a keyboard
  // user's focus is not dropped while a request is out; a button that takes
  // the card away hands that focus on past it, to the composer.
  const clearPending = clearing?.state === "pending";
  const clear = (event: MouseEvent<HTMLButtonElement>) => {
    if (!onClear || clearPending) return;
    const next = viaKeyboard(event) ? focusTargetAfter(sectionRef.current) : null;
    const revision = card.revision;
    setClearing({ revision, state: "pending" });
    onClear(card).then(
      (gone) => {
        if (gone) {
          forget();
          next?.focus();
        }
        setClearing(null);
      },
      () => setClearing({ revision, state: "failed" }),
    );
  };
  const putAway = (event: MouseEvent<HTMLButtonElement>) => {
    const next = viaKeyboard(event) ? focusTargetAfter(sectionRef.current) : null;
    dismiss();
    next?.focus();
  };

  // What the last clear or refresh came to, when it did not do what was asked.
  // A newer card answers the clear's failure (it was about the old one).
  const notice = clearing?.state === "failed" && clearing.revision === card.revision
    ? t("chat.progressCard.clearFailed")
    : refreshState === "failed"
      ? t("chat.progressCard.refreshFailed")
      : refreshState === "timeout"
        ? t("chat.progressCard.refreshTimeout")
        : null;
  const refreshPending = refreshState === "pending";
  const refreshLabel = refreshPending ? t("chat.progressCard.refreshPending") : t("chat.progressCard.refresh");

  const sinceText = stale && card.updatedAt !== null
    ? t("chat.progressCard.stale", { time: formatProgressCardSince(card.updatedAt, now, locale) })
    : null;

  const statusLabel = (status: ProgressStepStatus) =>
    status === "completed"
      ? t("chat.progressCard.status.completed")
      : status === "in_progress"
        ? t("chat.progressCard.status.inProgress")
        : t("chat.progressCard.status.pending");

  return (
    <section
      ref={sectionRef}
      className="chat-progress-card"
      data-testid="chat-progress-card"
      data-collapsed={collapsed ? "true" : "false"}
      data-revision={card.revision}
      data-stale={stale ? "true" : undefined}
      data-waiting={waitingFor !== null ? "true" : undefined}
      aria-label={t("chat.progressCard.title")}
      style={{ padding: "6px 12px 4px", background: "var(--chat-bar)", flexShrink: 0 }}
    >
      <style>{CARD_CSS}</style>
      <div style={{ border: `1px solid ${waitingFor !== null ? "var(--chat-wait-edge)" : HAIRLINE}`, background: "var(--chat-raised)", borderRadius: 13, overflow: "hidden" }}>
        <div style={{ display: "flex", alignItems: "center" }}>
          <button
            type="button"
            className="chat-progress-toggle"
            data-testid="chat-progress-card-toggle"
            aria-expanded={!collapsed}
            aria-controls={bodyId}
            title={collapsed ? t("chat.progressCard.expand") : t("chat.progressCard.collapse")}
            onClick={toggle}
            style={{
              flex: 1, minWidth: 0, minHeight: 40, display: "flex", alignItems: "center", gap: 8,
              padding: "6px 6px 6px 10px", border: "none", background: "none", cursor: "pointer",
              color: BODY_FG, fontFamily: "inherit", fontSize: 13.5, textAlign: "left",
            }}
          >
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 17, color: CORAL, flexShrink: 0 }}>
              checklist
            </span>
            {/* One line where it fits. On a narrow card (a phone, a long locale)
                the time and summary move under the title; either way the summary
                gives way first and the time last, with an ellipsis, never cut. */}
            <span className="chat-progress-head">
              <span data-testid="chat-progress-card-title" className="chat-progress-title" style={{ fontWeight: 600, color: TITLE_FG }}>
                {t("chat.progressCard.title")}
              </span>
              {(agoText !== null || summary) && (
                <span className="chat-progress-meta">
                  {sinceText !== null ? (
                    <>
                      <span className="chat-progress-sep" aria-hidden="true" style={{ color: MUTED_FG }}>·</span>
                      <time
                        data-testid="chat-progress-card-updated"
                        data-stale="true"
                        className="chat-progress-time"
                        dateTime={updatedIso}
                        title={updatedFull}
                        style={{ color: WAITING_AMBER, fontSize: 12.5 }}
                      >
                        {sinceText}
                      </time>
                    </>
                  ) : agoText !== null && (
                    <>
                      <span className="chat-progress-sep" aria-hidden="true" style={{ color: MUTED_FG }}>·</span>
                      <time
                        data-testid="chat-progress-card-updated"
                        className="chat-progress-time"
                        dateTime={updatedIso}
                        title={updatedFull}
                        style={{ color: MUTED_FG, fontSize: 12.5 }}
                      >
                        {t("chat.progressCard.updated", { ago: agoText })}
                      </time>
                    </>
                  )}
                  {summary && (
                    <>
                      <span className="chat-progress-sep" aria-hidden="true" style={{ color: MUTED_FG }}>·</span>
                      <span
                        data-testid="chat-progress-card-summary"
                        className="chat-progress-summary"
                        style={{ color: "var(--chat-ink-2)" }}
                      >
                        {summary}
                      </span>
                    </>
                  )}
                </span>
              )}
            </span>
            {total > 0 && (
              <span
                data-testid="chat-progress-card-count"
                style={{
                  flexShrink: 0, fontSize: 11, fontWeight: 600, fontVariantNumeric: "tabular-nums",
                  padding: "1px 7px", borderRadius: 999,
                  color: done === total ? DONE_GREEN : TITLE_FG,
                  background: done === total ? "var(--chat-ok-wash)" : "var(--chat-accent-tint)",
                }}
              >
                {/* The words are for assistive tech, the figures for the eye: an
                    aria-label on a role-less span is prohibited and not reliably
                    read, so the spoken form is real (visually hidden) text. */}
                <span aria-hidden="true">{done}/{total}</span>
                <span className="sr-only" data-testid="chat-progress-card-count-label">
                  {blocked > 0 ? t("chat.progressCard.countBlocked", { done, total, blocked }) : t("chat.progressCard.count", { done, total })}
                </span>
              </span>
            )}
            {blocked > 0 && (
              <span
                data-testid="chat-progress-card-blocked"
                aria-hidden="true"
                style={{
                  flexShrink: 0, display: "flex", alignItems: "center", gap: 2, fontSize: 11, fontWeight: 600,
                  fontVariantNumeric: "tabular-nums", padding: "1px 6px 1px 4px", borderRadius: 999,
                  color: WAITING_AMBER, background: "var(--chat-wait-tint)",
                }}
              >
                <span className="material-symbols-rounded" style={{ fontSize: 13 }}>hourglass_top</span>
                {blocked}
              </span>
            )}
            <span
              className="material-symbols-rounded"
              aria-hidden="true"
              style={{ fontSize: 18, color: MUTED_FG, flexShrink: 0, transition: "transform 120ms ease", transform: collapsed ? "none" : "rotate(180deg)" }}
            >
              expand_more
            </span>
          </button>
          <div className="chat-progress-actions">
            {onRefresh && (
              <button
                type="button"
                className="chat-progress-action"
                data-testid="chat-progress-card-refresh"
                data-state={refreshState}
                aria-label={refreshLabel}
                aria-busy={refreshPending || undefined}
                title={refreshLabel}
                aria-disabled={refreshPending || undefined}
                onClick={() => {
                  if (refreshPending) return;
                  // The owner asked for this write already: no automatic ask after it.
                  if (stale) claimProgressCardAutoRefresh(card);
                  onRefresh();
                }}
              >
                <span
                  className={refreshPending ? "material-symbols-rounded chat-progress-spinner" : "material-symbols-rounded"}
                  aria-hidden="true"
                  style={{ fontSize: 17 }}
                >
                  refresh
                </span>
              </button>
            )}
            {onClear && (
              <button
                type="button"
                className="chat-progress-action chat-progress-danger"
                data-testid="chat-progress-card-clear"
                aria-label={t("chat.progressCard.clear")}
                aria-busy={clearPending || undefined}
                title={t("chat.progressCard.clear")}
                aria-disabled={clearPending || undefined}
                onClick={clear}
              >
                <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 17 }}>delete</span>
              </button>
            )}
            <button
              type="button"
              className="chat-progress-action"
              data-testid="chat-progress-card-dismiss"
              aria-label={t("chat.progressCard.dismiss")}
              title={t("chat.progressCard.dismissHint")}
              onClick={putAway}
            >
              <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 18 }}>close</span>
            </button>
          </div>
        </div>
        {/* One segment per step: how far along it is, read without opening it. */}
        {total > 1 && total <= 16 && (
          <div aria-hidden="true" data-testid="chat-progress-card-track" style={{ display: "flex", gap: 3, padding: "0 12px 9px" }}>
            {card.steps.map((step, index) => (
              <span
                key={index}
                style={{
                  flex: 1, height: 3, borderRadius: 2,
                  // Waiting is decided per step, as the plan list below decides it.
                  background: step.status === "completed" ? "var(--chat-ok)"
                    : progressStepWaitingFor(step) !== null || (step.status === "in_progress" && noteWaiting) ? "var(--chat-wait)"
                      : step.status !== "in_progress" ? "var(--chat-fill-3)"
                        : stale ? "var(--chat-ink-4)" : CORAL,
                }}
              />
            ))}
          </div>
        )}
        {/* What the agent waits for the owner to do, at the top and shown folded too. */}
        {waitingFor !== null && (
          <div
            data-testid="chat-progress-card-waiting"
            style={{
              display: "flex", alignItems: "flex-start", gap: 6, padding: "0 12px 6px 12px",
              color: WAITING_AMBER, fontSize: 12, fontWeight: 600, lineHeight: 1.4, wordBreak: "break-word",
            }}
          >
            <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 16, flexShrink: 0 }}>hourglass_top</span>
            <span>{t("chat.progressCard.waiting", { what: waitingFor })}</span>
          </div>
        )}
        {/* Always in the tree, so a screen reader hears the notice when it appears. */}
        <div
          role="status"
          data-testid="chat-progress-card-notice"
          style={notice ? { padding: "0 12px 6px 35px", color: "var(--chat-bad-ink)", fontSize: 12.5, lineHeight: 1.4 } : undefined}
        >
          {notice}
        </div>
        {!collapsed && (
          <div
            id={bodyId}
            className="chat-progress-body"
            data-testid="chat-progress-card-body"
            style={{
              overflowY: "auto", overscrollBehavior: "contain", padding: "2px 12px 10px",
              borderTop: `1px solid ${HAIRLINE}`, color: BODY_FG, fontSize: 13.5, lineHeight: 1.5,
              wordBreak: "break-word", scrollbarWidth: "thin", scrollbarColor: "var(--chat-line-2) transparent",
            }}
          >
            {blocks.length > 0 && (
              <div data-testid="chat-progress-card-markdown">
                <ProgressBlocks blocks={blocks} statusLabel={statusLabel} barLabel={t("chat.progressCard.bar")} locale={locale} />
              </div>
            )}
            {card.steps.length > 0 && (
              <ol
                data-testid="chat-progress-card-plan"
                aria-label={t("chat.progressCard.plan")}
                style={{ listStyle: "none", margin: blocks.length > 0 ? "8px 0 0" : "6px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 4 }}
              >
                {card.steps.map((step, index) => {
                  // A note that waits for the owner, when no step does, blocks the step in progress too.
                  const waiting = progressStepWaitingFor(step) !== null || (step.status === "in_progress" && noteWaiting);
                  const active = step.status === "in_progress" && !waiting;
                  return (
                    <li
                      key={index}
                      data-testid="chat-progress-step"
                      data-status={waiting ? "waiting" : step.status}
                      aria-current={active ? "step" : undefined}
                      style={{ display: "flex", alignItems: "flex-start", gap: 8 }}
                    >
                      <StepIcon status={step.status} waiting={waiting} stale={stale} />
                      <span
                        data-testid="chat-progress-step-text"
                        style={{
                          flex: 1, minWidth: 0,
                          color: waiting ? WAITING_AMBER : step.status === "completed" ? MUTED_FG : BODY_FG,
                          fontWeight: active || waiting ? 600 : 400,
                        }}
                      >
                        <span className="sr-only">{waiting ? t("chat.progressCard.status.waiting") : statusLabel(step.status)}: </span>
                        {step.step}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/** A click made with Enter or Space (no pointer press), where moving the focus is expected. */
function viaKeyboard(event: MouseEvent): boolean {
  return event.detail === 0;
}

const TEXT_ENTRY = "textarea, [contenteditable='true']";
const FOCUSABLE = "textarea, input:not([type=hidden]):not([type=file]), button, select, [contenteditable='true'], [tabindex]:not([tabindex='-1'])";

/**
 * Where the focus goes when the card is taken away from under it: the first
 * text box after the card (the composer), else the first control there.
 */
function focusTargetAfter(section: HTMLElement | null): HTMLElement | null {
  const usable = (el: HTMLElement) =>
    !el.matches(":disabled") && !el.closest("[hidden], [aria-hidden='true']") && getComputedStyle(el).display !== "none" && getComputedStyle(el).visibility !== "hidden";
  for (const selector of [TEXT_ENTRY, FOCUSABLE]) {
    for (let sibling = section?.nextElementSibling ?? null; sibling; sibling = sibling.nextElementSibling) {
      const found = [sibling, ...Array.from(sibling.querySelectorAll(selector))]
        .find((el): el is HTMLElement => el instanceof HTMLElement && el.matches(selector) && usable(el));
      if (found) return found;
    }
  }
  return null;
}

function StepIcon({ status, waiting = false, stale = false }: { status: ProgressStepStatus; waiting?: boolean; stale?: boolean }) {
  const box: CSSProperties = { width: 18, height: 19, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center" };
  // Blocked on the owner, or nobody has moved it in a while: nothing is spinning.
  if (waiting || (status === "in_progress" && stale)) {
    return (
      <span
        className="material-symbols-rounded"
        aria-hidden="true"
        data-testid={waiting ? "chat-progress-step-waiting" : "chat-progress-step-stale"}
        style={{ ...box, fontSize: 16, color: waiting ? WAITING_AMBER : "var(--chat-ink-3)" }}
      >
        {waiting ? "hourglass_top" : "pause_circle"}
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span aria-hidden="true" style={box}>
        <span
          className="chat-progress-spinner"
          style={{ width: 12, height: 12, borderRadius: "50%", border: "2px solid var(--chat-accent-edge)", borderTopColor: CORAL, boxSizing: "border-box" }}
        />
      </span>
    );
  }
  return (
    <span
      className="material-symbols-rounded"
      aria-hidden="true"
      style={{
        ...box, fontSize: 16,
        color: status === "completed" ? DONE_GREEN : "var(--chat-ink-4)",
        fontVariationSettings: status === "completed" ? "'FILL' 1" : undefined,
      }}
    >
      {status === "completed" ? "check_circle" : "radio_button_unchecked"}
    </span>
  );
}

/** The first thing the note says, for the header when there is no plan step to name. */
function firstLine(blocks: ProgressBlock[]): string | null {
  for (const block of blocks) {
    if (block.type === "heading" || block.type === "paragraph") {
      const text = progressInlineText(block.children);
      if (text) return text;
    } else if (block.type === "progress" && block.label) {
      return block.label;
    }
  }
  return null;
}

// ── The note ────────────────────────────────────────────────────────────────

interface BlockProps {
  statusLabel: (status: ProgressStepStatus) => string;
  barLabel: string;
  locale: string;
}

function ProgressBlocks({ blocks, ...props }: { blocks: ProgressBlock[] } & BlockProps) {
  return <>{blocks.map((block, index) => <Block key={index} block={block} {...props} />)}</>;
}

function Block({ block, ...props }: { block: ProgressBlock } & BlockProps) {
  switch (block.type) {
    case "paragraph":
      return <p style={{ margin: "6px 0" }}><Inlines nodes={block.children} {...props} /></p>;
    case "heading":
      return (
        <div
          role="heading"
          aria-level={Math.min(6, block.level + 2)}
          style={{ margin: "8px 0 4px", fontWeight: 600, color: "var(--chat-ink)", fontSize: block.level <= 2 ? 13.5 : 12.5 }}
        >
          <Inlines nodes={block.children} {...props} />
        </div>
      );
    case "rule":
      return <hr style={{ border: "none", borderTop: `1px solid ${HAIRLINE}`, margin: "8px 0" }} />;
    case "code":
      return (
        <pre style={{ margin: "6px 0", padding: "6px 8px", borderRadius: 6, background: "var(--chat-well)", overflowX: "auto", fontFamily: MONO, fontSize: 12.5, lineHeight: 1.45, whiteSpace: "pre" }}>
          {block.text}
        </pre>
      );
    case "quote":
      return (
        <blockquote style={{ margin: "6px 0", paddingLeft: 8, borderLeft: "2px solid var(--chat-line-2)", color: "var(--chat-ink-2)" }}>
          <ProgressBlocks blocks={block.children} {...props} />
        </blockquote>
      );
    case "progress":
      return <ProgressBarView bar={block} fallbackLabel={props.barLabel} locale={props.locale} />;
    case "list": {
      const ListTag = block.ordered ? "ol" : "ul";
      const allTasks = block.items.every((item) => item.checked !== null);
      return (
        <ListTag
          start={block.ordered && block.start !== 1 ? block.start : undefined}
          style={{ margin: "6px 0", paddingLeft: allTasks ? 2 : 18, listStyle: allTasks ? "none" : undefined }}
        >
          {block.items.map((item, index) => (
            <li key={index} style={{ margin: `2px 0 2px ${item.depth * 14}px`, listStyle: item.checked !== null ? "none" : undefined }}>
              {item.checked !== null && (
                <span style={{ display: "inline-flex", verticalAlign: "-3px", marginRight: 4 }}>
                  <span className="material-symbols-rounded" aria-hidden="true" style={{ fontSize: 15, color: item.checked ? DONE_GREEN : "var(--chat-ink-3)" }}>
                    {item.checked ? "check_box" : "check_box_outline_blank"}
                  </span>
                  <span className="sr-only">{props.statusLabel(item.checked ? "completed" : "pending")}: </span>
                </span>
              )}
              <Inlines nodes={item.children} {...props} />
            </li>
          ))}
        </ListTag>
      );
    }
    case "table":
      return (
        <div data-testid="chat-progress-card-table" style={{ margin: "6px 0", overflowX: "auto", maxWidth: "100%" }}>
          <table style={{ borderCollapse: "collapse", fontSize: 12, minWidth: "100%" }}>
            <thead>
              <tr>
                {block.header.map((cell, c) => (
                  <th
                    key={c}
                    scope="col"
                    style={{
                      textAlign: block.align[c] ?? "left", padding: "4px 8px", borderBottom: "1px solid var(--chat-line-2)",
                      color: "var(--chat-ink-2)", fontWeight: 600, fontSize: 11, letterSpacing: "0.03em", whiteSpace: "nowrap",
                    }}
                  >
                    <Inlines nodes={cell} {...props} />
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, r) => (
                <tr key={r}>
                  {row.map((cell, c) => (
                    <td key={c} style={{ textAlign: block.align[c] ?? "left", padding: "4px 8px", borderBottom: `1px solid ${HAIRLINE}`, verticalAlign: "top" }}>
                      <Inlines nodes={cell} {...props} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
  }
}

function Inlines({ nodes, ...props }: { nodes: ProgressInline[] } & BlockProps): ReactNode {
  return <>{nodes.map((node, index) => <Inline key={index} node={node} {...props} />)}</>;
}

function Inline({ node, ...props }: { node: ProgressInline } & BlockProps): ReactNode {
  switch (node.type) {
    case "text":
      return node.text;
    case "break":
      return <br />;
    case "strong":
      return <strong style={{ fontWeight: 600, color: "var(--chat-ink)" }}><Inlines nodes={node.children} {...props} /></strong>;
    case "em":
      return <em><Inlines nodes={node.children} {...props} /></em>;
    case "del":
      return <del style={{ color: MUTED_FG }}><Inlines nodes={node.children} {...props} /></del>;
    case "code":
      return (
        <code style={{ fontFamily: MONO, fontSize: "0.92em", padding: "1px 4px", borderRadius: 4, background: "var(--chat-fill-2)" }}>
          {node.text}
        </code>
      );
    case "link":
      // `href` is the sanitiser's own output: http(s) or mailto, nothing else reaches here.
      return (
        <a href={node.href} target="_blank" rel="noopener noreferrer nofollow" style={{ color: "var(--chat-accent-ink)", textDecoration: "underline", textUnderlineOffset: 2 }}>
          <Inlines nodes={node.children} {...props} />
        </a>
      );
    case "progress":
      return <ProgressBarView bar={node} fallbackLabel={props.barLabel} locale={props.locale} inline />;
  }
}

function formatPercent(fraction: number, locale: string): string {
  try {
    return new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 }).format(fraction);
  } catch {
    return `${Math.round(fraction * 100)}%`;
  }
}

/**
 * A `<progress>` from the note, drawn as a bar the chat styles itself (the
 * native element looks different in every engine). Its `aria-label` is shown as
 * the bar's caption, the way the Control UI pins it above the note.
 */
function ProgressBarView({ bar, fallbackLabel, locale, inline = false }: { bar: ProgressBar; fallbackLabel: string; locale: string; inline?: boolean }) {
  const fraction = bar.value === null ? null : bar.max > 0 ? bar.value / bar.max : 0;
  const percent = fraction === null ? null : formatPercent(fraction, locale);
  const track = (
    <span
      role="progressbar"
      aria-label={bar.label ?? fallbackLabel}
      aria-valuemin={0}
      aria-valuemax={bar.max}
      aria-valuenow={bar.value ?? undefined}
      aria-valuetext={percent ?? undefined}
      data-testid="chat-progress-bar"
      style={{
        position: "relative", display: "block", overflow: "hidden", borderRadius: 999,
        height: inline ? 6 : 7, background: "var(--chat-fill-3)",
        width: inline ? 88 : "100%", flexShrink: 0,
      }}
    >
      <span
        className={fraction === null ? "chat-progress-indeterminate" : undefined}
        style={{
          position: "absolute", top: 0, bottom: 0, left: 0, borderRadius: 999,
          width: fraction === null ? "40%" : `${Math.max(0, Math.min(1, fraction)) * 100}%`,
          background: fraction !== null && fraction >= 1 ? DONE_GREEN : CORAL,
          transition: "width 240ms ease",
        }}
      />
    </span>
  );
  if (inline) {
    return (
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, verticalAlign: "middle" }}>
        {track}
        {percent && <span aria-hidden="true" style={{ fontSize: 11, color: MUTED_FG, fontVariantNumeric: "tabular-nums" }}>{percent}</span>}
      </span>
    );
  }
  return (
    <div style={{ margin: "8px 0" }}>
      {(bar.label || percent) && (
        <div aria-hidden="true" style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 4, fontSize: 12.5 }}>
          <span style={{ color: BODY_FG, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{bar.label}</span>
          {percent && <span style={{ color: MUTED_FG, fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>{percent}</span>}
        </div>
      )}
      {track}
    </div>
  );
}
