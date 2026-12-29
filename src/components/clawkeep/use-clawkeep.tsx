"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { lastClawkeepStatusSeq, pollClawkeepStatus, refreshClawkeepStatus, type ClawkeepStatusResult } from "@/hooks/useClawkeepShieldStatus";
import { boxNowMs } from "@/lib/box-clock";
import { isBackupRunning } from "@/lib/clawkeep-protection";
import { useT } from "@/lib/i18n";
import { jsonOrError } from "../clawkeep-ui";
import { agentLabelFor, backupErrorText, failureText, readRefusal, type BackupResponse, type ClawKeepStatus, type RestoreResponse, type ScheduleSaveResponse } from "./model";

/**
 * What the ClawKeep window knows and can do: the box's status and its polling,
 * a backup, a restore, leaving the account, and the questions they ask first.
 */
export function useClawKeep() {
  const { t, locale } = useT();
  const [status, setStatus] = useState<ClawKeepStatus | null>(null);
  // Which agent this box archives, for the strings that name it. Read before
  // the status has landed too, hence the optional chain — the default is the
  // word every one of those strings used to be hardcoded to.
  const agent = agentLabelFor(status?.agent);
  // Two different things went wrong: the box did not answer a look (gone with
  // the next answer), and something the owner asked for failed. The second one
  // stays until they close it or ask again: every ten-second look used to wipe
  // it, so "the account is full" was on screen for a few seconds and gone.
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<"" | "backup" | "unpair" | "restore">("");
  const [backupResult, setBackupResult] = useState<BackupResponse | null>(null);
  const [restoreResult, setRestoreResult] = useState<RestoreResponse | null>(null);
  // Set-passphrase modal — shown either as a one-shot before the first
  // backup (if the user hasn't configured encryption yet) or via an
  // explicit "Change encryption passphrase" button. The pending action
  // is what we run after the passphrase is saved and status refetched.
  const [passphraseSetup, setPassphraseSetup] = useState<{
    onSaved?: () => void;
  } | null>(null);
  // Restore-passphrase modal — shown when the daemon reports the archive
  // needs a passphrase the device doesn't currently have stored, or when
  // a previous attempt's passphrase was wrong. We retain the snapshot
  // name so the user can retry without picking from the list again.
  const [restorePassphrase, setRestorePassphrase] = useState<{
    name: string;
    error?: string;
  } | null>(null);
  const [confirmPending, setConfirmPending] = useState<{
    title: string;
    body: ReactNode;
    confirmLabel: string;
    danger?: boolean;
    onConfirm: () => void;
  } | null>(null);
  // One clock for every judgement this window draws — the protection verdict,
  // the "how long ago" beside it, and whether a backup is still in flight.
  // Sampled on a tick of its own rather than read during render: a box whose
  // daemon is gone answers /setup-api/clawkeep with the same bytes for ever,
  // and a refresh that throws leaves `status` untouched, so a verdict drawn
  // only from new data would freeze. Seeded with the current time so a lapsed
  // box never flashes green on first paint. A minute is finer than anything it
  // decides (a 36 h window, a 1 h run cap) and coarse enough to cost nothing.
  // It is the box's clock (src/lib/box-clock.ts), as every time it is held
  // against is, and an answer re-reads it so a backup that has just finished
  // is held against a "now" from after it, not one up to a minute old.
  const [nowMs, setNowMs] = useState(() => boxNowMs());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(boxNowMs()), 60_000);
    return () => window.clearInterval(id);
  }, []);

  // The newest request whose answer this window has drawn. The requests are
  // the page's (`pollClawkeepStatus`, shared with the shelf's shield), and an
  // answer can land after a newer one — a poll still out when an action's
  // refresh came back — so an older one is not drawn over what is on screen.
  const shownSeq = useRef(0);
  const take = useCallback(async ({ answer, seq }: ClawkeepStatusResult) => {
    let next: ClawKeepStatus | null = null;
    let failure: string | null = null;
    try {
      if (!answer.response) throw answer.error;
      // The same reading as a Response of its own: `jsonOrError` uses only
      // `ok`, `status`, `statusText` and `json()`, which the shared answer
      // replays for every reader.
      next = await jsonOrError<ClawKeepStatus>(answer.response as unknown as Response);
    } catch (e) {
      failure = (e as Error).message;
    }
    if (seq <= shownSeq.current) return;
    shownSeq.current = seq;
    if (next) {
      setStatus(next);
      setNowMs(boxNowMs());
      setLoadError(null);
    } else {
      setLoadError(failure);
    }
  }, []);

  // A look that starts now: the window's first, and every one after an
  // action, whose effect the answer must already show.
  const refresh = useCallback(async () => {
    await take(await refreshClawkeepStatus());
  }, [take]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  // Poll the dashboard at a cadence that depends on whether a backup is
  // running: fast (3s) during a backup so the live "running" step stays
  // current, slow (10s) otherwise so an already-open window still reflects
  // state changed elsewhere — e.g. switching the ClawBox AI account unpairs
  // ClawKeep server-side, and without this the window keeps showing the stale
  // "you're protected" screen until the user clicks something. getStatus() is
  // a cheap local-file read (no portal call). The effect re-runs whenever
  // `status` changes, so the period re-evaluates the moment a backup starts or
  // ends.
  //
  // The requests are the page's, not this window's: every answer also reaches
  // the shelf's shield, which then skips its own 5 s look, and a tick that
  // falls due while one is already out — the shield's, or this window's own
  // still on its way — joins it, which is also what keeps a slow or hung
  // request from stacking concurrent ones on the Jetson. While the page is
  // hidden nothing is asked (no window of it can be seen); a tick that fell
  // due meanwhile is asked on the visible edge, as the shield does.
  useEffect(() => {
    // Reads the clock directly rather than `nowMs`: this is an effect, not a
    // render, and taking `nowMs` as a dependency would tear the poll down and
    // re-arm it every minute.
    const intervalMs = isBackupRunning(status, boxNowMs()) ? 3000 : 10000;
    const hidden = () => document.visibilityState === "hidden";
    let missed = false;
    const look = () => {
      missed = false;
      void pollClawkeepStatus().then(take);
    };
    const id = window.setInterval(() => {
      if (hidden()) {
        missed = true;
        return;
      }
      look();
    }, intervalMs);
    const onVisibility = () => {
      if (!hidden() && missed) look();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, take]);

  const onUnpair = useCallback(() => {
    setConfirmPending({
      title: t("clawkeep.confirm.unpairTitle"),
      body: <>{t("clawkeep.confirm.unpairBody")}</>,
      confirmLabel: t("clawkeep.unpairButton"),
      danger: true,
      onConfirm: async () => {
        setBusy("unpair");
        setError(null);
        try {
          await jsonOrError<{ ok: true }>(
            await fetch("/setup-api/clawkeep/unpair", { method: "POST" }),
          );
          await refresh();
        } catch (e) {
          setError(failureText(e, t));
        } finally {
          setBusy("");
        }
      },
    });
  }, [refresh, t]);

  const runBackupNow = useCallback(async (label?: string, onKept?: () => void) => {
    setBusy("backup");
    setError(null);
    setBackupResult(null);
    try {
      const trimmed = label?.trim();
      const res = await fetch("/setup-api/clawkeep/backup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(trimmed ? { label: trimmed } : {}),
      });
      if (!res.ok) {
        // The route answers a stable `code` beside its English sentence
        // precisely so a client never has to read the English — and this panel
        // is otherwise entirely in the owner's language, so it must not be the
        // one client that discards it. The server's own sentence is the LAST
        // resort, for a code this build does not know.
        const body = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
          refusal?: unknown;
        };
        if (body.code === "needs_passphrase") {
          // There is a modal for exactly this, reached today only by a status
          // check that can be seconds stale. The failure itself can open it.
          setPassphraseSetup({ onSaved: () => { void runBackupNowRef.current(label, onKept); } });
          return;
        }
        // The run changed what the page should say — a refusal lapses it, and
        // a run already in flight is the progress bar's to show — so the page
        // is brought up to date before the sentence goes up.
        await refresh();
        setError(backupErrorText(body.code, body.error, t, readRefusal(body.refusal), locale));
        return;
      }
      setBackupResult((await res.json()) as BackupResponse);
      onKept?.();
      await refresh();
    } catch (e) {
      setError(failureText(e, t));
    } finally {
      setBusy("");
    }
  }, [refresh, t, locale]);
  // `needs_passphrase` re-runs the backup after the modal saves, and the
  // callback cannot name itself.
  const runBackupNowRef = useRef(runBackupNow);
  useEffect(() => { runBackupNowRef.current = runBackupNow; }, [runBackupNow]);

  const onResetStuck = useCallback(() => {
    // Surface a dire-warning confirm because a stuck heartbeat *might*
    // still be a slow-but-real upload — clearing the spinner doesn't
    // kill the underlying clawkeepd process, but it does hide its
    // progress signal until the next status poll, which can confuse
    // someone watching a 100MB+ upload over a flaky link.
    setConfirmPending({
      title: t("clawkeep.confirm.resetStuckTitle"),
      body: <>{t("clawkeep.confirm.resetStuckBody")}</>,
      confirmLabel: t("clawkeep.confirm.resetStuckButton"),
      onConfirm: async () => {
        try {
          await jsonOrError<{ ok: true }>(
            await fetch("/setup-api/clawkeep/reset-state", { method: "POST" }),
          );
          await refresh();
        } catch (e) {
          setError(failureText(e, t));
        }
      },
    });
  }, [refresh, t]);

  /** `onKept` is called once the copy is made: a refused one still needs its name. */
  const onBackup = useCallback(async (label?: string, onKept?: () => void) => {
    // First-backup gate: encryption must be configured before we let the
    // runner upload anything. Without a device-local passphrase the runner
    // exits early with NEED_PASSPHRASE, but we'd rather surface that as a
    // friendly modal than as a red error banner.
    if (!status?.encryptionConfigured) {
      setPassphraseSetup({ onSaved: () => { void runBackupNow(label, onKept); } });
      return;
    }
    void runBackupNow(label, onKept);
  }, [status?.encryptionConfigured, runBackupNow]);

  // Inner restore call shared between the regular confirm flow and the
  // password-prompt retry path. Returns true on full success so the
  // caller knows whether to close its modal.
  const performRestore = useCallback(
    async (name: string, passphrase?: string): Promise<{ ok: boolean; needsPassphrase?: boolean; wrong?: boolean }> => {
      setBusy("restore");
      setError(null);
      setRestoreResult(null);
      try {
        const res = await fetch("/setup-api/clawkeep/restore", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(passphrase ? { name, passphrase } : { name }),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: string;
            needsPassphrase?: boolean;
            kind?: "wrong_password" | "passphrase_missing";
          };
          if (body.needsPassphrase) {
            return {
              ok: false,
              needsPassphrase: true,
              wrong: body.kind === "wrong_password",
            };
          }
          throw new Error(body.error || `HTTP ${res.status}`);
        }
        const result = (await res.json()) as RestoreResponse;
        setRestoreResult(result);
        await refresh();
        return { ok: true };
      } catch (e) {
        setError(failureText(e, t));
        return { ok: false };
      } finally {
        setBusy("");
      }
    },
    [refresh, t],
  );

  const onRestore = useCallback(
    (name: string, shown: string) => {
      // The restore is destructive — we move the agent's state directory aside
      // and replace it with the snapshot's contents, then bounce the service
      // that holds it open. Route the confirm through our themed dialog
      // instead of window.confirm so the look matches on every browser.
      setConfirmPending({
        title: t("clawkeep.confirm.restoreTitle", { name: shown }),
        body: (
          <>
            <p>{t("clawkeep.confirm.restoreBody1", { agent })}</p>
            <p className="k-small">{t("clawkeep.confirm.restoreBody2", { agent })}</p>
          </>
        ),
        confirmLabel: t("clawkeep.restoreButton"),
        danger: true,
        onConfirm: async () => {
          const outcome = await performRestore(name);
          if (outcome.needsPassphrase) {
            // Open the password prompt modal — the user types their
            // passphrase, we retry with it, and only on success do we
            // show the result card. `wrong` flag pre-fills the error
            // copy so the user understands a previous attempt mismatched.
            setRestorePassphrase({
              name,
              error: outcome.wrong
                ? t("clawkeep.encryption.wrongPassphrase")
                : undefined,
            });
          }
        },
      });
    },
    // `agent` is interpolated into the confirmation copy, so a stale closure
    // would name the wrong agent in the one dialog that warns the customer
    // their state is about to be replaced.
    [performRestore, t, agent],
  );

  const onScheduleSaved = useCallback((next: ScheduleSaveResponse) => {
    // A look that is still out was asked before this save: its answer would put the old schedule back.
    shownSeq.current = lastClawkeepStatusSeq();
    setStatus((prev) => prev
      ? {
        ...prev,
        schedule: next.schedule,
        nextRunAtMs: next.nextRunAtMs,
        // Without this the verdict would judge the new, tighter window against
        // the OLD arm stamp and lapse the box on the same click. It comes from
        // the route rather than this clock: the browser's and the box's are
        // not the same clock, and a save that armed nothing returns the OLD
        // stamp — which is the point.
        scheduleArmedAtMs: next.scheduleArmedAtMs,
        // Absent from an older server's answer: no hold.
        scheduleQuotaHoldSinceMs: next.scheduleQuotaHoldSinceMs ?? 0,
      }
      : prev);
  }, []);

  return {
    status, agent, nowMs, refresh, loadError, error, setError, busy,
    backupResult, restoreResult, setBackupResult, setRestoreResult,
    onBackup, onRestore, performRestore, onResetStuck, onUnpair, onScheduleSaved,
    confirmPending, setConfirmPending, passphraseSetup, setPassphraseSetup, restorePassphrase, setRestorePassphrase,
  };
}
export type ClawKeep = ReturnType<typeof useClawKeep>;
