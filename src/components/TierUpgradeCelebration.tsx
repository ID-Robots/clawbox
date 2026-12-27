"use client";

import {
  memo,
  useEffect,
  useId,
  useReducer,
  type MouseEvent,
  type ReactNode,
} from "react";
import { useModalDialog } from "@/hooks/useModalDialog";
import { useClawboxLogin } from "@/lib/use-clawbox-login";
import { useT } from "@/lib/i18n";
import { PORTAL_DASHBOARD_URL } from "@/lib/max-subscription";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import * as kv from "@/lib/client-kv";

// Announces account-PLAN transitions:
//   - upgrade (Free → Pro → Max): celebratory modal, shown once per plan
//   - downgrade to Free (paid → Free): informational "plan is now Free" modal
//   - intermediate downgrade (Max → Pro): silent
//
// The plan is `useClawboxLogin().plan` — the portal's plan verdict — and
// NEVER the box's model tier. A Free sign-in stamps the box "flash", the same
// stamp the Pro plan gets (both run DeepSeek V4 Flash), so a model tier read
// as the plan greeted Free accounts with "Welcome to ClawBox Pro". A plan
// that is not known yet (null) is neither a transition nor a baseline.
//
// Backed by client-kv so a poll re-reporting the same plan doesn't reopen
// the dialog, and so a later climb back to the same paid plan doesn't
// re-celebrate something the user already saw. A real cancel + resubscribe
// flow *does* re-celebrate, because the downgrade resets the seen marker.

const SEEN_KEY = "clawai_tier_seen";
const FREE_SEEN_VALUE = "free";

// Plan ordering, in the plan words `mapPortalPlanVerdict` answers with
// (flash = Pro plan, pro = Max plan, free = unpaid). The seen marker stores
// the same words, so a marker written by an earlier build still compares.
const PLAN_RANK: Record<string, number> = { flash: 1, pro: 2 };

function rankOf(plan: string | null | undefined): number {
  if (!plan) return 0;
  return PLAN_RANK[plan] ?? 0;
}

type DialogState =
  | { kind: "upgrade"; tier: "flash" | "pro" }
  | { kind: "downgrade-free" };

type DialogAction =
  | { type: "OPEN_UPGRADE"; tier: "flash" | "pro" }
  | { type: "OPEN_DOWNGRADE" }
  | { type: "CLOSE" };

// Local reducer for the dialog's open/close lifecycle. CodeRabbit's
// review on PR #132 suggested wiring this through a window-state hook,
// but that hook is purpose-built for desktop windows with z-order /
// minimize / maximize semantics — none of which apply to a transient
// centred modal. A local reducer captures the spirit of the
// "reducer pattern" coding guideline and silences the ESLint
// `set-state-in-effect` warning without forcing a fake `appId` /
// `icon` / `defaultWidth` through a window manager that has no
// business managing modals. The peer `ClawBoxLoginModal.tsx`
// follows the same shape.
function dialogReducer(
  state: DialogState | null,
  action: DialogAction,
): DialogState | null {
  switch (action.type) {
    case "OPEN_UPGRADE":
      // Latch the first transition we observe; a later effect tick
      // re-reporting the same paid tier must not bump the dialog
      // out from under the user.
      return state ?? { kind: "upgrade", tier: action.tier };
    case "OPEN_DOWNGRADE":
      return state ?? { kind: "downgrade-free" };
    case "CLOSE":
      return null;
  }
}

// Per-dialog content + presentation. Keyed by the upgrade tier
// ("flash" = Pro plan, "pro" = Max plan) or "free" for the downgrade.
// Translation keys are referenced literally here so the i18n
// invariant test can still discover them.
type ContentKey = "flash" | "pro" | "free";
type Tone = "paid" | "muted";

interface DialogContent {
  tone: Tone;
  badgeKey: string;
  headlineKey: string;
  bodyKey: string;
}

const CONTENT: Record<ContentKey, DialogContent> = {
  flash: {
    tone: "paid",
    badgeKey: "tierCelebration.proBadge",
    headlineKey: "tierCelebration.proHeadline",
    bodyKey: "tierCelebration.proBody",
  },
  pro: {
    tone: "paid",
    badgeKey: "tierCelebration.maxBadge",
    headlineKey: "tierCelebration.maxHeadline",
    bodyKey: "tierCelebration.maxBody",
  },
  free: {
    tone: "muted",
    badgeKey: "tierCelebration.freeBadge",
    headlineKey: "tierCelebration.freeHeadline",
    bodyKey: "tierCelebration.freeBody",
  },
};

// Memoized: it takes no props — the plan comes from the shared login poll and
// the copy from the language context, both of which re-render it themselves —
// so the desktop's own renders have nothing to tell it.
export default memo(function TierUpgradeCelebration() {
  // A second call beside the page's own costs the box nothing: every mounted
  // useClawboxLogin() is answered by the one shared poll (it used to be a
  // second 30 s chain asking the status route the same question).
  const { plan, loading } = useClawboxLogin();
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const [dialog, dispatch] = useReducer(dialogReducer, null);

  useEffect(() => {
    if (loading) return;
    // Not known — the portal has not answered for this account and nothing
    // is on record. Announcing anything here would be a guess, in either
    // direction: Pro to a Free account, or "your plan is now Free" to a
    // subscriber whose portal is merely out of reach.
    if (plan === null) return;
    const seen = kv.get(SEEN_KEY);
    // The paid plan, or null for Free.
    const tier = plan === "flash" || plan === "pro" ? plan : null;
    const currentSeenValue = tier ?? FREE_SEEN_VALUE;

    // First observation on this browser/device is a baseline, not a
    // transition. Without this guard, already-paid accounts see the
    // celebration every time this feature reaches a fresh client cache.
    if (seen === null) {
      kv.set(SEEN_KEY, currentSeenValue);
      return;
    }

    const currentRank = rankOf(tier);
    const seenRank = rankOf(seen);

    // Upgrade to a paid tier we haven't celebrated yet.
    if (currentRank > seenRank && (tier === "flash" || tier === "pro")) {
      dispatch({ type: "OPEN_UPGRADE", tier });
      return;
    }
    // Downgrade from any paid tier to Free.
    if (currentRank === 0 && seenRank > 0) {
      dispatch({ type: "OPEN_DOWNGRADE" });
      return;
    }
    // Intermediate downgrade (Max → Pro) or no-change tick: silently
    // sync `seen` so a later climb back to the same tier doesn't re-fire
    // the celebration the user already saw.
    if (seen !== currentSeenValue) kv.set(SEEN_KEY, currentSeenValue);
  }, [plan, loading]);

  if (!dialog) return null;

  const onClose = () => {
    if (dialog.kind === "upgrade") {
      kv.set(SEEN_KEY, dialog.tier);
    } else {
      kv.set(SEEN_KEY, FREE_SEEN_VALUE);
    }
    dispatch({ type: "CLOSE" });
  };

  const contentKey: ContentKey = dialog.kind === "upgrade" ? dialog.tier : "free";
  const content = CONTENT[contentKey];
  // No `autoFocus` in either branch: useModalDialog focuses the first focusable
  // control in DOM order, and React applies autoFocus during commit — before
  // effects — so the hook would win and leave the attribute lying about who
  // gets focus. DOM order is therefore the only knob, and it is used below.
  const primary = dialog.kind === "upgrade" ? (
    <button
      type="button"
      onClick={onClose}
      className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl btn-gradient text-sm font-medium text-white cursor-pointer w-full"
    >
      {t("tierCelebration.upgradeCta")}
    </button>
  ) : (
    // Dismiss FIRST in DOM order so the trap opens on it rather than on a link
    // that leaves the device for the billing portal in a new tab.
    // `flex-col-reverse` renders the first child last, so the paid CTA still
    // sits on top visually — the layout is unchanged, only the focus order.
    <div className="flex flex-col-reverse gap-2">
      <button
        type="button"
        onClick={onClose}
        className="px-4 py-2 rounded-xl text-sm text-white/60 hover:text-white/85 hover:bg-white/[0.04] cursor-pointer"
      >
        {t("tierCelebration.freeCta")}
      </button>
      {!inApp && <a
        href={PORTAL_DASHBOARD_URL}
        target="_blank"
        rel="noopener noreferrer"
        onClick={() => setTimeout(onClose, 50)}
        className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl btn-gradient text-sm font-medium text-white cursor-pointer no-underline"
      >
        <span className="material-symbols-rounded" style={{ fontSize: 18 }}>open_in_new</span>
        {t("tierCelebration.resubscribe")}
      </a>}
    </div>
  );

  return (
    <CelebrationShell
      tone={content.tone}
      badge={t(content.badgeKey)}
      headline={t(content.headlineKey)}
      body={t(inApp && contentKey === "free" ? "inApp.planEnded" : content.bodyKey)}
      onClose={onClose}
      primary={primary}
    />
  );
});

interface ShellProps {
  tone: Tone;
  badge: string;
  headline: string;
  body: string;
  primary: ReactNode;
  onClose: () => void;
}

function CelebrationShell({ tone, badge, headline, body, primary, onClose }: ShellProps) {
  // useId gives stable, collision-free IDs per dialog instance so
  // assistive tech can link aria-labelledby / aria-describedby
  // without us hand-rolling per-variant string IDs.
  const titleId = useId();
  const descriptionId = useId();

  // Esc, focus-in, the Tab cycle and focus-restore all come from the shared
  // hook. Esc alone was not enough: this dialog interrupts the desktop
  // unprompted, so a keyboard user who never touched it had focus still parked
  // somewhere behind the scrim, with nothing to tell them the dialog was there
  // and no reliable way to Tab to its dismiss button.
  // Mounted only while the dialog is up (parent gates with `if (!dialog) return null`).
  const panelRef = useModalDialog<HTMLDivElement>({ onClose });

  const glowClass = tone === "paid"
    ? "drop-shadow-[0_0_18px_rgba(217,70,239,0.6)]"
    : "drop-shadow-[0_0_12px_rgba(255,255,255,0.18)]";
  const badgeClass = tone === "paid"
    ? "bg-gradient-to-r from-fuchsia-500 to-pink-500 text-white shadow-[0_4px_12px_rgba(217,70,239,0.3)]"
    : "bg-white/10 text-white/70 border border-white/15";

  // Close on backdrop click only. Previously the inner card stopped
  // propagation; using target === currentTarget is the same effect
  // expressed positively at the source (no stopPropagation gymnastics).
  const onOverlayClick = (e: MouseEvent) => {
    if (e.target === e.currentTarget) onClose();
  };

  return (
    <div
      // No backdrop blur under the dim: a full-screen blur is redone over the whole
      // desktop on every frame anything beneath it moves (the mascot always does).
      // One step darker keeps the look.
      className="main-screen-scrim fixed inset-0 z-[100001] flex items-center justify-center bg-black/75 p-4"
      onClick={onOverlayClick}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        className="w-full max-w-md rounded-2xl border border-white/10 bg-[var(--bg-deep)] p-6 shadow-2xl text-center"
      >
        <div className="flex flex-col items-center gap-4 mb-5">
          <img
            src="/clawbox-crab.png"
            alt=""
            width={55}
            height={55}
            className={"select-none pointer-events-none " + glowClass}
          />
          <span
            className={
              "inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-[10px] font-bold uppercase tracking-wider " +
              badgeClass
            }
          >
            {badge}
          </span>
          <h2 id={titleId} className="text-lg font-semibold text-white">
            {headline}
          </h2>
          <p id={descriptionId} className="text-sm text-white/65 leading-relaxed">
            {body}
          </p>
        </div>
        {primary}
      </div>
    </div>
  );
}
