"use client";

import { useLayoutEffect, useRef } from "react";
import { useT } from "@/lib/i18n";
import { useKioskBarInset } from "@/lib/kiosk-bar-inset";
import { CLAWBOX_BUY_URL, setTrialBannerInset } from "@/lib/trial-banner";
import { useInClawBoxApp } from "@/lib/use-in-clawbox-app";
import { DESKTOP_LAYERS } from "@/lib/window-snap";

/**
 * The trial ClawBox's banner (TASK-3231): a slim orange strip pinned to the
 * top of the desktop, in front of every window, the chat and the notices, with
 * no close button — "This is the test version of ClawBox." and "Get the full
 * ClawBox" (a new tab). The desktop draws it only once `/users/me` has said
 * `trial: true`, so a physical box never draws it, not even for a moment.
 *
 * It reports its own height (`setTrialBannerInset`), measured rather than
 * fixed, because a narrow phone wraps the line, and the desktop lays every
 * window, the chat and the notices out below it. On the laptop's kiosk it sits
 * under the kiosk bar, the one strip above it.
 */
export default function TrialBanner() {
  const { t } = useT();
  const inApp = useInClawBoxApp();
  const kioskTop = useKioskBarInset();
  const ref = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const report = () => setTrialBannerInset(el.getBoundingClientRect().height);
    report();
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(report) : null;
    observer?.observe(el);
    window.addEventListener("resize", report);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", report);
      setTrialBannerInset(0);
    };
  }, []);

  return (
    <div
      ref={ref}
      role="region"
      aria-label={t("desktop.trial.bannerText")}
      data-testid="trial-banner"
      className="fixed inset-x-0 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 px-3 py-1.5 text-center text-[13px] font-medium leading-5 text-white shadow-md"
      style={{
        top: kioskTop,
        // In front of every window, the chat, the notices and the menus; a
        // dialog that owns the screen (`DESKTOP_LAYERS.modal`) is drawn over it.
        zIndex: DESKTOP_LAYERS.modal - 1,
        background: "var(--coral-mid)",
        // A phone with a notch: the strip starts under the status bar.
        paddingTop: kioskTop > 0 ? undefined : "calc(0.375rem + env(safe-area-inset-top, 0px))",
      }}
    >
      <span>{t("desktop.trial.bannerText")}</span>
      {!inApp && <a
        href={CLAWBOX_BUY_URL}
        target="_blank"
        rel="noopener noreferrer"
        data-testid="trial-banner-buy"
        className="shrink-0 rounded-md bg-white px-2.5 py-0.5 text-[12px] font-semibold text-[var(--coral-dark)] hover:bg-orange-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white"
      >
        {t("desktop.trial.bannerBuy")}
      </a>}
    </div>
  );
}
