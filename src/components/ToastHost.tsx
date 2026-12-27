"use client";

import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { screensaverOnScreen } from "@/components/Screensaver";
import { useT } from "@/lib/i18n";
import { formatAge } from "@/lib/system-age";
import { notifyActionLabel, parseNotifyAction, type NotifyAction } from "@/lib/notify-action";
import { dispatchOpenSettingsSection } from "@/lib/ui-events";
import { NOTICE_AUTO_HIDE_MS } from "@/lib/use-auto-hide";
import DeskGlyph from "@/components/DeskGlyph";
import { setVisibleInterval } from "@/lib/visible-interval";

/**
 * The desktop's toast surface.
 *
 * Every server-side "tell the owner" path goes through the owner-notice ring
 * (`ui:pending-actions`, src/lib/pending-actions.ts) that every open desktop
 * polls: the MCP `ui_notify` tool, `clawbox notify` and notifyOwner() in
 * src/lib/email-notify.ts all push onto it, and src/app/page.tsx turns a
 * `notify` action into a `clawbox:toast` window event. (The coding agent's
 * finish notice rides the same ring but becomes a top-right card, not a
 * toast — only `notify` actions end here.) Until this component existed
 * nothing LISTENED — the event fired into the void and every one of those
 * notices was invisible. Keep this mounted once, on the desktop.
 *
 * Text is shown as text. It may have been authored by the agent (ui_notify),
 * so it is never rendered as markup.
 *
 * A notice may also name WHERE IT TAKES THE OWNER: the email-approval toast
 * carries `{ open: "settings", section: "email" }`, and its body — everything
 * but the X — is then a button that opens Settings there and dismisses itself.
 * The destination is an allowlisted pair (src/lib/notify-action.ts), checked
 * again here: the same ring carries agent-written notices, and a toast that
 * can be clicked must never take the owner somewhere the assistant chose.
 *
 * WHERE: in the desktop's top-right notice column, under its cards — one
 * place for every bubble, which neither the chat nor anything else moves, and
 * one place in the stacking order (src/lib/notice-layer.ts). The column places
 * this list; it used to stand on its own in the bottom-right corner, over the
 * docked chat's composer and, on a phone, over the full-screen chat's input.
 * A toast arriving raises the column (`onArrive`), like any new bubble.
 *
 * The owner's desktop also asks the box for the cloud budget notice that
 * nobody has shown yet (`budgetNotice`, TASK-3655): the ring's entry would be
 * gone after a minute, so that notice is kept on the box instead, shown here
 * as an ordinary toast the next time a desktop is open and visible, and
 * acknowledged once shown. The assistant's yearly birthday notice
 * (`birthdayNotice`, TASK-3940) waits on the box the same way, but is claimed
 * BEFORE it is shown: it comes once, however many desktops are open.
 */

export const TOAST_EVENT = "clawbox:toast";
/** A notice that only says something. Long enough to read, short enough to stay out of the way. */
const TOAST_MS = 8_000;
/**
 * A notice the owner can ACT on: the desktop's shared clock
 * (`NOTICE_AUTO_HIDE_MS`, the one the finish card, the update card and the
 * pairing request run on), because eight seconds is the time it takes to read
 * a bubble, not the time it takes to decide to click it — and a toast that
 * vanishes under the pointer leaves the owner back at the walk to Settings
 * this exists to remove.
 */
const ACTIONABLE_TOAST_MS = NOTICE_AUTO_HIDE_MS;
const MAX_TOASTS = 4;
const MAX_CHARS = 280;
const BUDGET_NOTICE_URL = "/setup-api/coding-agent/machines/budget/notice";
/** How often a visible desktop asks for the pending cloud budget notice, on top of asking when it opens. */
const BUDGET_NOTICE_POLL_MS = 60_000;
const BUDGET_NOTICE_TIMEOUT_MS = 15_000;
const SYSTEM_AGE_URL = "/setup-api/system/age";
/** How often a visible desktop asks whether it is the birthday: often enough to come soon after midnight or the screensaver. */
const BIRTHDAY_POLL_MS = 5 * 60_000;
/** When a raised notice is looked for on the screen: drawn, and its slide-in over. */
const BUDGET_NOTICE_DRAWN_MS = 500;

interface Toast {
  id: number;
  message: string;
  /** Where clicking the body goes, or null for a notice that only says something. */
  action: NotifyAction | null;
  /** The box's cloud budget notice: acknowledged once this very toast was seen. */
  budget: boolean;
}

/** Whether a toast raised now would be seen: not in a hidden tab, under the screensaver, or under an app or video in fullscreen. */
function toastsInSight(): boolean {
  const full = document.fullscreenElement;
  return document.visibilityState !== "hidden" && !screensaverOnScreen() && (!full || full === document.documentElement);
}

/** Whether all of `el` is on the screen: not past its edge, and with nothing over it (looked for at nine points, inside its rounded corners). */
function onScreen(el: Element | null | undefined): boolean {
  if (!el) return false;
  const box = el.getBoundingClientRect();
  return [box.top + 2, box.top + box.height / 2, box.bottom - 2].every((y) =>
    [box.left + 16, box.left + box.width / 2, box.right - 16].every((x) => el.contains(document.elementFromPoint(x, y))));
}

/** Take the owner where the notice points. */
function openNotifyAction(action: NotifyAction): void {
  switch (action.open) {
    case "settings":
      // The deep link that already exists: it leaves a handoff on `window` so
      // a COLD open of Settings still lands on the section, and fires the
      // event for a Settings window that is already up. The focus, when the
      // notice names one, travels the same two ways.
      dispatchOpenSettingsSection(action.section, action.focus);
      return;
    default: {
      // `open` is typed from the allowlist table, so adding an app there stops
      // this assignment compiling until it gets an arm above.
      const unhandled: never = action.open;
      return unhandled;
    }
  }
}

function ToastHost({ onArrive, budgetNotice = false, birthdayNotice = false }: { onArrive?: () => void; budgetNotice?: boolean; birthdayNotice?: boolean }) {
  const { t, locale, localeResolved, tableLocale } = useT();
  // Not before the desktop has its language: the one notice of the year would be in English.
  const askBirthday = birthdayNotice && localeResolved && tableLocale === locale;
  const [toasts, setToasts] = useState<Toast[]>([]);
  const listRef = useRef<HTMLDivElement>(null);
  // Read at the event rather than subscribed with: the listener stays put.
  const onArriveRef = useRef(onArrive);
  useLayoutEffect(() => {
    onArriveRef.current = onArrive;
  }, [onArrive]);
  // Read once the box has given the notice out: the gate may have closed since (What's new).
  const askBirthdayRef = useRef(askBirthday);
  useLayoutEffect(() => {
    askBirthdayRef.current = askBirthday;
  }, [askBirthday]);
  // Not the effect below's own cleanup: that also runs when the gate closes, and a notice already taken outlives it.
  const unmounted = useRef(false);
  useEffect(() => {
    unmounted.current = false;
    return () => { unmounted.current = true; };
  }, []);
  const birthdayText = useRef<(name: string, years: number) => string>(() => "");
  useLayoutEffect(() => {
    birthdayText.current = (name, years) => t("desktop.toast.birthday", { name, age: formatAge({ years, months: 0, days: 0 }, locale) });
  }, [t, locale]);
  const dismiss = useCallback((id: number) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  useEffect(() => {
    let seq = 0;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ message?: unknown; action?: unknown; budget?: unknown }>).detail;
      const message = typeof detail?.message === "string" ? detail.message.trim() : "";
      if (!message) return;
      const action = parseNotifyAction(detail?.action);
      seq += 1;
      const id = seq;
      setToasts((prev) => [...prev.slice(-(MAX_TOASTS - 1)), { id, message: message.slice(0, MAX_CHARS), action, budget: detail?.budget === true }]);
      const timer = setTimeout(() => {
        timers.delete(timer);
        setToasts((prev) => prev.filter((toast) => toast.id !== id));
      }, action ? ACTIONABLE_TOAST_MS : TOAST_MS);
      timers.add(timer);
      onArriveRef.current?.();
    };
    window.addEventListener(TOAST_EVENT, handler);
    return () => {
      window.removeEventListener(TOAST_EVENT, handler);
      for (const timer of timers) clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!budgetNotice) return;
    let stopped = false;
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      try {
        // A request that never settles must not stop the next ask for good.
        const res = await fetch(BUDGET_NOTICE_URL, { cache: "no-store", signal: AbortSignal.timeout(BUDGET_NOTICE_TIMEOUT_MS) });
        if (!res.ok) return;
        const notice = (await res.json())?.notice;
        if (!notice || typeof notice.message !== "string" || typeof notice.month !== "string" || typeof notice.level !== "string" || typeof notice.capEur !== "number") return;
        // The page may have gone away, or been hidden or covered, while the box
        // answered: the notice stays pending and a later tick shows it.
        if (stopped || !toastsInSight()) return;
        window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: notice.message, budget: true } }));
        // Drawn below the cards that fill the column, under a dialog, or pushed out
        // by later toasts, it was not seen: it stays pending and a later tick
        // shows it again.
        await new Promise((resolve) => setTimeout(resolve, BUDGET_NOTICE_DRAWN_MS));
        if (stopped || !toastsInSight() || !onScreen(Array.from(listRef.current?.querySelectorAll("[data-budget-notice]") ?? []).at(-1))) return;
        // Shown: only now may the box count it so. A refused or lost
        // acknowledgement leaves it pending, and it is shown again.
        await fetch(BUDGET_NOTICE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ month: notice.month, level: notice.level, capEur: notice.capEur }),
          signal: AbortSignal.timeout(BUDGET_NOTICE_TIMEOUT_MS),
        });
      } catch {
        // The next tick asks again.
      } finally {
        asking = false;
      }
    };
    // Not into a hidden tab: nobody would see it, and it would be counted as shown.
    if (document.visibilityState !== "hidden") void ask();
    const stop = setVisibleInterval(() => { void ask(); }, BUDGET_NOTICE_POLL_MS);
    return () => {
      stopped = true;
      stop();
    };
  }, [budgetNotice]);

  useEffect(() => {
    if (!askBirthday) return;
    let stopped = false;
    let asking = false;
    const ask = async () => {
      if (asking) return;
      asking = true;
      try {
        const res = await fetch(SYSTEM_AGE_URL, { cache: "no-store", signal: AbortSignal.timeout(BUDGET_NOTICE_TIMEOUT_MS) });
        // Claimed only where it would be seen now; until then it stays due.
        if (!res.ok || (await res.json())?.age?.birthday !== true || stopped || !toastsInSight()) return;
        // No timeout: once the box has given the notice out, a late answer is still the one to show.
        const claim = await fetch(SYSTEM_AGE_URL, { method: "POST" });
        const notice = claim.ok ? (await claim.json())?.notice : null;
        if (typeof notice?.name !== "string" || typeof notice.years !== "number") return;
        // Hidden, covered or held back while the box answered: it is taken, so it is kept here until it can be seen.
        while (!unmounted.current && (!askBirthdayRef.current || !toastsInSight())) await new Promise((resolve) => setTimeout(resolve, 1000));
        if (unmounted.current) return;
        window.dispatchEvent(new CustomEvent(TOAST_EVENT, { detail: { message: birthdayText.current(notice.name, notice.years) } }));
      } catch {
        // The next tick asks again.
      } finally {
        asking = false;
      }
    };
    if (document.visibilityState !== "hidden") void ask();
    const stop = setVisibleInterval(() => { void ask(); }, BIRTHDAY_POLL_MS);
    return () => {
      stopped = true;
      stop();
    };
  }, [askBirthday]);

  if (toasts.length === 0) return null;

  return (
    <div ref={listRef} className="flex flex-col gap-3" data-testid="toast-host">
      {toasts.map((toast) => {
        const action = toast.action;
        const body = (
          <>
            <DeskGlyph><span className="material-symbols-rounded text-[var(--coral-bright)] shrink-0" style={{ fontSize: 20 }} aria-hidden="true">
              notifications
            </span></DeskGlyph>
            <span className="block flex-1 min-w-0 text-sm text-white break-words">
              {toast.message}
              {/* Where the click goes, SAID on an actionable notice: the whole
                  bubble is the button, and a bubble that only reads like a
                  remark gave the owner no reason to click it. Hidden from the
                  accessibility tree because the button's label already ends
                  with the same words. */}
              {action && (
                <span
                  className="mt-1 flex items-center gap-0.5 text-xs font-medium text-[var(--coral-bright)]"
                  aria-hidden="true"
                  data-testid="toast-action-label"
                >
                  {notifyActionLabel(action, t)}
                  <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 14 }}>chevron_right</span></DeskGlyph>
                </span>
              )}
            </span>
          </>
        );
        // The bubble's own padding sits on these two children rather than on
        // the row, so that on an actionable notice the whole area around the
        // text is inside the button — the owner asked to click "inside the
        // bubble", and padding that did nothing is still bubble to them.
        const bodyClass = "flex flex-1 min-w-0 items-start gap-3 pl-4 pr-1 py-3 text-left";
        return (
          <div
            key={toast.id}
            data-budget-notice={toast.budget || undefined}
            role="status"
            aria-live="polite"
            className="pointer-events-auto flex items-start rounded-xl bg-[var(--bg-elevated)] border border-white/10 shadow-2xl animate-in slide-in-from-top-2 fade-in duration-300"
          >
            {action ? (
              <button
                type="button"
                // The MESSAGE first, then where the click goes. A bare
                // "Open Settings → Email" would be the whole accessible name
                // of this button — and the toast is a live region, whose
                // announcement is computed from its subtree's accessible
                // names, so a screen reader would hear the destination and
                // never the notice itself.
                aria-label={`${toast.message} — ${notifyActionLabel(action, t)}`}
                onClick={() => {
                  openNotifyAction(action);
                  dismiss(toast.id);
                }}
                className={`${bodyClass} cursor-pointer rounded-l-xl hover:bg-white/[0.06] focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--coral-bright)]`}
              >
                {body}
              </button>
            ) : (
              <div className={bodyClass}>{body}</div>
            )}
            <button
              type="button"
              aria-label={t("desktop.toast.dismiss")}
              onClick={() => dismiss(toast.id)}
              className="shrink-0 cursor-pointer pl-1 pr-4 py-3 text-white/50 hover:text-white"
            >
              <DeskGlyph><span className="material-symbols-rounded" style={{ fontSize: 18 }} aria-hidden="true">close</span></DeskGlyph>
            </button>
          </div>
        );
      })}
    </div>
  );
}

// Memoized: its one prop is the desktop's stable raise and it learns of a
// toast through its window event, so a desktop render — of which there are
// many, on a page that is on screen all day — has nothing to tell it.
export default memo(ToastHost);
