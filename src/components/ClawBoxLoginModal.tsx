"use client";

import { Button, ButtonLink, Dialog, useInKit } from "./kit";
import { useModalDialog } from "@/hooks/useModalDialog";
import { PORTAL_LOGIN_URL } from "@/lib/max-subscription";
import { useTr } from "@/lib/i18n-floor";

// Reusable "Sign in to ClawBox" modal. Surfaced when a user tries to use a
// feature that requires a ClawBox AI account (Remote Control, ClawKeep, etc.)
// without one. The actual sign-in happens on the portal — we open it in a
// new tab so the user can come back to the device once authenticated.
//
// The `feature` prop only changes the headline and the body copy; the action
// is always the same (open the portal). Keep the per-feature copy short — the
// modal is a redirect prompt, not an explainer.

export type ClawBoxLoginFeature = "remote" | "clawkeep" | "generic";

interface Props {
  open: boolean;
  onClose: () => void;
  feature?: ClawBoxLoginFeature;
}

const COPY: Record<ClawBoxLoginFeature, { title: string; body: string }> = {
  remote: {
    title: "Sign in to use Remote Control",
    body: "Remote Control needs your ClawBox account so the portal can publish a secure tunnel back to this device. Sign in and come back — it'll just work.",
  },
  clawkeep: {
    title: "Sign in to use ClawKeep",
    // Not "your OpenClaw backups": ClawKeep archives whichever agent the
    // device runs, and naming the wrong one is the first thing a Hermes owner
    // would read here.
    body: "ClawKeep stores this device's backups in the ClawBox cloud. You need a ClawBox account to claim a private prefix. Sign in and come back to pair.",
  },
  generic: {
    title: "Sign in to ClawBox",
    body: "This feature needs a ClawBox account. Sign in to the portal and come back — the device will pick it up automatically.",
  },
};

export default function ClawBoxLoginModal(props: Props) {
  return useInKit() ? <InSettings {...props} /> : <OnDesktop {...props} />;
}

function InSettings({ open, onClose, feature = "generic" }: Props) {
  const tr = useTr();
  return (
    <Dialog open={open} onClose={onClose} title={COPY[feature].title}
      actions={(
        <>
          <Button onClick={onClose}>{tr("login.maybeLater", "Maybe later")}</Button>
          {/* Closes as the new tab opens: back here, the next status poll finds the account. */}
          <ButtonLink kind="main" icon="open_in_new" href={PORTAL_LOGIN_URL} onClick={() => { setTimeout(onClose, 50); }}>{tr("login.openPortal", "Open ClawBox Portal")}</ButtonLink>
        </>
      )}>
      <p>{COPY[feature].body}</p>
      <p className="k-small">{tr("login.alreadySignedIn", "Already signed in elsewhere? The device will detect your account on its next status poll (~5s).")}</p>
    </Dialog>
  );
}

function OnDesktop({ open, onClose, feature = "generic" }: Props) {
  // Escape, focus-in, the Tab cycle and focus-restore all come from the shared
  // hook. The trap used to be "intentionally light" — no trap at all, in
  // practice: Tab walked straight out of the modal onto the page behind it, so
  // a keyboard user could not reliably get back to "Open ClawBox Portal".
  const dialogRef = useModalDialog<HTMLDivElement>({ open, onClose });
  const tr = useTr();

  if (!open) return null;

  const copy = COPY[feature];

  return (
    <div
      // No backdrop blur under the dim: a full-screen blur is redone over the whole
      // desktop on every frame anything beneath it moves (the mascot always does).
      // One step darker keeps the look.
      className="main-screen-scrim fixed inset-0 z-[100000] flex items-center justify-center bg-black/75 p-4"
      onClick={onClose}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="clawbox-login-title"
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-md rounded-2xl border border-white/10 bg-[var(--bg-deep)] p-6 shadow-2xl"
      >
        <div className="flex items-start gap-4 mb-4">
          <img
            src="/clawbox-crab.png"
            alt=""
            width={42}
            height={42}
            className="shrink-0 select-none pointer-events-none drop-shadow-[0_0_12px_rgba(249,115,22,0.5)]"
          />
          <div className="flex-1 min-w-0">
            <h2 id="clawbox-login-title" className="text-base font-semibold text-white mb-1">
              {copy.title}
            </h2>
            <p className="text-sm text-white/60 leading-relaxed">{copy.body}</p>
          </div>
        </div>
        <div className="flex flex-col gap-2">
          <a
            href={PORTAL_LOGIN_URL}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => {
              // Close the modal as the new tab opens — when the user comes
              // back, the next status poll will flip them into the
              // logged-in branch.
              setTimeout(onClose, 50);
            }}
            className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl btn-gradient text-sm font-medium text-white cursor-pointer"
          >
            <span className="material-symbols-rounded" style={{ fontSize: 18 }}>open_in_new</span>
            {tr("login.openPortal", "Open ClawBox Portal")}
          </a>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-sm text-white/60 hover:text-white/85 hover:bg-white/[0.04] cursor-pointer"
          >
            {tr("login.maybeLater", "Maybe later")}
          </button>
        </div>
        <p className="mt-4 text-[11px] text-white/35 text-center">
          {tr("login.alreadySignedIn", "Already signed in elsewhere? The device will detect your account on its next status poll (~5s).")}
        </p>
      </div>
    </div>
  );
}
