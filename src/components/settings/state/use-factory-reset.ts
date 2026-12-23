"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useModalDialog } from "@/hooks/useModalDialog";
import type { SettingsContext } from "./context";

/** Erasing the box: the password and the typed word first, then the wait until it is back. Moved as it was from SettingsApp (TASK-3907). */
export function useFactoryReset({ t }: Pick<SettingsContext, "t">) {
  /* ── Factory Reset ── */
  const [resetConfirm, setResetConfirm] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [resetPassword, setResetPassword] = useState("");
  const [resetTyped, setResetTyped] = useState("");
  const [resetError, setResetError] = useState<string | null>(null);
  const [resetSubmitting, setResetSubmitting] = useState(false);

  const [resetPhase, setResetPhase] = useState<"waiting" | "reconnecting" | "done" | null>(null);
  const [resetDots, setResetDots] = useState(0);
  const resetPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const resetDotsRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const resetReconnectTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetPollControllerRef = useRef<AbortController | null>(null);
  // Every reset attempt owns one generation. A hard timeout increments it so
  // even a fetch implementation that ignores AbortSignal cannot publish a
  // late success and schedule the /setup redirect.
  const resetPollGenerationRef = useRef(0);

  /** Clear every owner-entered value when the reset confirmation is dismissed. */
  const clearResetConfirm = useCallback(() => {
    setResetConfirm(false);
    setResetPassword("");
    setResetTyped("");
    setResetError(null);
  }, []);
  const closeResetConfirm = useCallback(() => {
    // The request has crossed the destructive boundary. Neither Escape nor a
    // stray click may dismiss its progress context until the route answers.
    if (resetSubmitting) return;
    clearResetConfirm();
  }, [clearResetConfirm, resetSubmitting]);
  const keepResetProgressOpen = useCallback(() => {
    // Once the wipe was accepted there is no safe dismiss action. Escape is
    // still captured by useModalDialog so it cannot reach the desktop behind.
  }, []);
  const factoryResetProgressPanelRef = useModalDialog<HTMLDivElement>({
    open: resetting && resetPhase !== null,
    onClose: keepResetProgressOpen,
  });

  const resetSetup = async () => {
    if (resetSubmitting) return;
    setResetSubmitting(true);
    setResetError(null);

    // The wipe only starts once the box has accepted the password and the typed
    // word. Until then this stays a plain dialog: the old flow fired the request
    // and went straight to the "erasing…" overlay without ever reading the
    // response, so a refusal looked exactly like a reset in progress.
    let accepted = false;
    try {
      const res = await fetch("/setup-api/setup/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ password: resetPassword, confirm: resetTyped }),
      });
      accepted = res.ok;
      if (!res.ok) {
        const detail = await res.json().catch(() => ({}));
        setResetError(detail.error || t("settings.factoryResetRefused"));
      }
    } catch {
      // The reset route schedules reboot only after it has returned a success
      // response. A fetch exception therefore gives us no evidence the wipe
      // was accepted; treating it as success strands the UI in reconnect
      // polling when the request never reached the device.
      setResetError(t("settings.connectionFailed"));
    } finally {
      setResetSubmitting(false);
    }

    if (!accepted) return;

    setResetting(true);
    clearResetConfirm();
    setResetPhase("waiting");
    setResetDots(0);
    resetPollControllerRef.current?.abort();
    resetPollControllerRef.current = null;
    const pollGeneration = ++resetPollGenerationRef.current;

    // Animate dots
    resetDotsRef.current = setInterval(() => setResetDots(d => (d + 1) % 4), 500);
    resetReconnectTimeoutRef.current = setTimeout(() => {
      if (resetPollGenerationRef.current !== pollGeneration) return;
      resetReconnectTimeoutRef.current = null;
      resetPollGenerationRef.current += 1;
      if (resetPollRef.current) clearInterval(resetPollRef.current);
      if (resetDotsRef.current) clearInterval(resetDotsRef.current);
      resetPollControllerRef.current?.abort();
      resetPollControllerRef.current = null;
      resetPollRef.current = null;
      resetDotsRef.current = null;
      setResetting(false);
      setResetPhase(null);
      setResetError(t("settings.connectionFailed"));
      setResetConfirm(true);
    }, 5 * 60 * 1000);

    // Wait for device to go down, then poll for reconnect
    setTimeout(() => {
      if (resetPollGenerationRef.current !== pollGeneration) return;
      setResetPhase("reconnecting");
      resetPollRef.current = setInterval(() => {
        if (resetPollGenerationRef.current !== pollGeneration || resetPollControllerRef.current) return;
        const controller = new AbortController();
        resetPollControllerRef.current = controller;
        const requestTimeout = setTimeout(() => controller.abort(), 3000);
        void (async () => {
          try {
            const res = await fetch("/setup-api/setup/status", { signal: controller.signal });
            if (
              res.ok
              && !controller.signal.aborted
              && resetPollGenerationRef.current === pollGeneration
            ) {
              if (resetPollRef.current) clearInterval(resetPollRef.current);
              if (resetDotsRef.current) clearInterval(resetDotsRef.current);
              if (resetReconnectTimeoutRef.current) clearTimeout(resetReconnectTimeoutRef.current);
              resetReconnectTimeoutRef.current = null;
              setResetPhase("done");
              setTimeout(() => {
                if (resetPollGenerationRef.current === pollGeneration) {
                  window.location.replace("/setup");
                }
              }, 1500);
            }
          } catch {
            /* still offline */
          } finally {
            clearTimeout(requestTimeout);
            if (resetPollControllerRef.current === controller) {
              resetPollControllerRef.current = null;
            }
          }
        })();
      }, 3000);
    }, 5000);
  };

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      resetPollGenerationRef.current += 1;
      if (resetPollRef.current) clearInterval(resetPollRef.current);
      if (resetDotsRef.current) clearInterval(resetDotsRef.current);
      if (resetReconnectTimeoutRef.current) clearTimeout(resetReconnectTimeoutRef.current);
      resetPollControllerRef.current?.abort();
      resetPollControllerRef.current = null;
    };
  }, []);

  return {
    resetConfirm,
    setResetConfirm,
    resetting,
    setResetting,
    resetPassword,
    setResetPassword,
    resetTyped,
    setResetTyped,
    resetError,
    setResetError,
    resetSubmitting,
    setResetSubmitting,
    resetPhase,
    setResetPhase,
    resetDots,
    setResetDots,
    resetPollRef,
    resetDotsRef,
    resetReconnectTimeoutRef,
    resetPollControllerRef,
    resetPollGenerationRef,
    clearResetConfirm,
    closeResetConfirm,
    keepResetProgressOpen,
    factoryResetProgressPanelRef,
    resetSetup,
  };
}
