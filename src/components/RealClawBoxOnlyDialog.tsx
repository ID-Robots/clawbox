"use client";

import { useCallback, useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, ButtonLink, Dialog, useInKit } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { useModalDialog } from "@/hooks/useModalDialog";
import { CLAWBOX_BUY_URL } from "@/lib/trial-banner";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { useSettledSessionUser } from "@/lib/use-session-user";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/**
 * "Available only on the real ClawBox" (TASK-3232, docs/agents/trial-vm.md):
 * the one pop-up a trial box shows IN PLACE OF a function that needs the
 * ClawBox's own hardware, which the cloud server a trial runs on does not
 * have — WiFi and the hotspot, Local AI's on-device models, Performance mode
 * and the desktop on a connected screen. One line says why, "Get ClawBox"
 * opens the shop in a new tab, Close goes back.
 *
 * Gated on the trial flag alone (`/users/me` `trial: true`), never on missing
 * hardware: on every other box `gate()` answers false and the function runs
 * exactly as before.
 */

export type RealClawBoxOnlyFeature = "network" | "localAi" | "device";

const WHY_KEYS: Record<RealClawBoxOnlyFeature, string> = {
  network: "desktop.trial.onlyRealNetwork",
  localAi: "desktop.trial.onlyRealLocalAi",
  device: "desktop.trial.onlyRealDevice",
};

interface RealOnlyProps { feature: RealClawBoxOnlyFeature; onClose: () => void }

export function RealClawBoxOnlyDialog(props: RealOnlyProps) {
  return useInKit() ? <InSettings {...props} /> : <OnDesktop {...props} />;
}

function InSettings({ feature, onClose }: RealOnlyProps) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const whyId = useId();
  return (
    <Dialog open over onClose={onClose} testId="real-clawbox-only-dialog" describedBy={whyId} data={{ "data-feature": feature }} title={t("desktop.trial.onlyRealTitle")}
      actions={<><Button onClick={onClose} testId="real-clawbox-only-close">{t("desktop.trial.close")}</Button>{!inApp && <ButtonLink kind="main" href={CLAWBOX_BUY_URL} testId="real-clawbox-only-buy">{t("desktop.trial.getClawBox")}</ButtonLink>}</>}>
      <p id={whyId}>{t(WHY_KEYS[feature])}</p>
    </Dialog>
  );
}

function OnDesktop({ feature, onClose }: RealOnlyProps) {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const panelRef = useModalDialog<HTMLDivElement>({ onClose });
  const titleId = useId();
  const whyId = useId();
  if (typeof document === "undefined") return null;
  return createPortal(
    <div
      className="main-screen-scrim fixed inset-0 flex items-center justify-center bg-black/65 p-4"
      // Over the trial banner too: nothing of the page is reachable meanwhile.
      style={{ zIndex: DESKTOP_LAYERS.modal + 2 }}
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={whyId}
        data-testid="real-clawbox-only-dialog"
        data-feature={feature}
        className="w-full max-w-sm rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-deep)] p-5 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5">
          <span className="material-symbols-rounded text-[var(--coral-bright)]" style={{ fontSize: 22 }} aria-hidden="true">memory</span>
          <h2 id={titleId} className="text-base font-semibold text-[var(--text-primary)]">{t("desktop.trial.onlyRealTitle")}</h2>
        </div>
        <p id={whyId} className="mt-2.5 text-sm leading-relaxed text-[var(--text-secondary)]">{t(WHY_KEYS[feature])}</p>
        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            data-testid="real-clawbox-only-close"
            className="cursor-pointer rounded-lg border border-white/10 bg-transparent px-4 py-2 text-sm text-[var(--text-secondary)] hover:bg-white/[0.06]"
          >
            {t("desktop.trial.close")}
          </button>
          {!inApp && <a
            href={CLAWBOX_BUY_URL}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="real-clawbox-only-buy"
            className="rounded-lg bg-[var(--coral-bright)] px-4 py-2 text-sm font-semibold text-white no-underline hover:bg-[var(--coral-mid)]"
          >
            {t("desktop.trial.getClawBox")}
          </a>}
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * The gate a hardware-only control calls first: on a trial box it opens the
 * pop-up and answers true (the control then does nothing else); on any other
 * box — and until `/users/me` has answered — it answers false. Render
 * `dialog` once, anywhere in the component; `trial` is for a control that is
 * greyed out where the hardware is missing, so a trial box can still press it.
 *
 * `strictGate` is `gate` for a control whose change outlives the session (the
 * boot target): while `/users/me` has not answered, or could not be read, it
 * answers true too — the control does nothing — and asks again, so an
 * unknown box is never taken for a real one.
 */
export function useRealClawBoxOnly(): {
  trial: boolean;
  gate: (feature: RealClawBoxOnlyFeature) => boolean;
  strictGate: (feature: RealClawBoxOnlyFeature) => boolean;
  dialog: ReactNode;
} {
  const [askAgain, setAskAgain] = useState(0);
  const user = useSettledSessionUser(askAgain);
  const settled = !!user;
  const trial = user?.trial === true;
  const [feature, setFeature] = useState<RealClawBoxOnlyFeature | null>(null);
  const gate = useCallback((next: RealClawBoxOnlyFeature) => {
    if (!trial) return false;
    setFeature(next);
    return true;
  }, [trial]);
  const strictGate = useCallback((next: RealClawBoxOnlyFeature) => {
    if (!settled) {
      setAskAgain((n) => n + 1);
      return true;
    }
    return gate(next);
  }, [settled, gate]);
  const close = useCallback(() => setFeature(null), []);
  return { trial, gate, strictGate, dialog: feature ? <RealClawBoxOnlyDialog feature={feature} onClose={close} /> : null };
}
