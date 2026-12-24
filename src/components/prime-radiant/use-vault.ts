"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { API, announceVaultChanged, errorText, jsonInit, prJson, useStableT, type PrimeRadiantStatus } from "../prime-radiant-ui";

/**
 * The one-time repair's notice is said once: remembered on this browser as
 * soon as it has been on screen, so neither a reopened window nor a second
 * repair report shows it again.
 */
const REPAIR_NOTICE_KEY = "clawbox.primeRadiant.repairNoticeSeen";

function repairNoticeSeen(): boolean {
  try {
    return window.localStorage.getItem(REPAIR_NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

export function rememberRepairNotice(): void {
  try {
    window.localStorage.setItem(REPAIR_NOTICE_KEY, "1");
  } catch {
    // Storage refused (a private window): the notice may come back once more.
  }
}

/** A status the window can draw: a vault that exists carries its counts and its wiring. */
function isDrawableStatus(s: unknown): s is PrimeRadiantStatus {
  if (!s || typeof s !== "object") return false;
  const st = s as Partial<PrimeRadiantStatus>;
  if (typeof st.initialised !== "boolean") return false;
  return !st.initialised || (!!st.vault && typeof st.vault === "object" && !!st.plugin && typeof st.plugin === "object");
}

/**
 * The vault as this window knows it: read on the way in, made on the first
 * open, read again after anything that changed it. Every page of the app
 * stands on this one status.
 */
export function useVault() {
  const stableT = useStableT();
  const [status, setStatus] = useState<PrimeRadiantStatus | null>(null);
  const [phase, setPhase] = useState<"loading" | "initialising" | "ready" | "failed">("loading");
  const [error, setError] = useState<string | null>(null);
  /** What did not work: reading the vault, or making it. The owner is told which. */
  const [failedAt, setFailedAt] = useState<"read" | "make">("read");
  /** Bumped by anything that changed the vault, so every tab re-reads. */
  const [revision, setRevision] = useState(0);
  /**
   * The one `POST init` this window makes, shared by every read that finds
   * the vault missing: a remount (React's development double-mount, a window
   * reopened mid-request) joins the request already out instead of firing a
   * second config write. Never aborted — the server finishes it either way.
   */
  const initRequest = useRef<Promise<unknown> | null>(null);
  /** What the one-time repair took out of the vault, when this window's `POST init` ran it. */
  const [repaired, setRepaired] = useState<{ pages: number; files: number } | null>(null);

  /**
   * What a `POST init` answer says the one-time repair took out of the vault,
   * noted for the banner (once per window, never after it was dismissed).
   * Returns how many pages and files it touched.
   */
  const noteRepair = useCallback((res: unknown, signal?: AbortSignal): number => {
    const repair = (res as { repair?: { cleaned?: unknown[]; removed?: unknown[] } | null } | null)?.repair;
    const pages = Array.isArray(repair?.cleaned) ? repair.cleaned.length : 0;
    const files = Array.isArray(repair?.removed) ? repair.removed.length : 0;
    if (pages + files > 0 && !signal?.aborted && !repairNoticeSeen()) setRepaired({ pages, files });
    return pages + files;
  }, []);

  /**
   * A vault that is there but whose memory-wiki wiring still needs a write
   * (keys a newer ClawBox added): the same one `POST init`, in the
   * background — the window is usable meanwhile, and a failure is only
   * logged (the status keeps saying `needs-write`; the next window asks again).
   */
  const rewire = useCallback((signal?: AbortSignal, pagesBefore?: number) => {
    initRequest.current ??= prJson(`${API}/init`, jsonInit("POST", {}));
    void initRequest.current
      .then(async (res) => {
        const starter = (res as { starter?: unknown } | null)?.starter;
        const touched = noteRepair(res, signal) + (Array.isArray(starter) ? starter.length : 0);
        const after = await prJson<PrimeRadiantStatus>(`${API}/status`, { signal });
        if (signal?.aborted || !isDrawableStatus(after) || !after.initialised) return;
        setStatus(after);
        // Pages another window's init wrote (this one answered `starter: []`) are a change too.
        if (touched > 0 || (pagesBefore === 0 && after.vault.pages > 0)) {
          setRevision((r) => r + 1);
          announceVaultChanged();
        }
      })
      .catch((err) => {
        if ((err as Error)?.name !== "AbortError") console.warn("[prime-radiant] memory-wiki wiring:", err);
      });
  }, [noteRepair]);

  /** What to do with a status: show it, or create the vault and read again. */
  const settle = useCallback(async (s: PrimeRadiantStatus, signal?: AbortSignal) => {
    if (!isDrawableStatus(s)) throw new Error("shape");
    setStatus(s);
    if (s.initialised) {
      setPhase("ready");
      // Init makes the one-time starter-pages decision (seeds an empty wiki); once made, it is not asked again.
      if (s.plugin.state === "needs-write" || s.starterPagesDone === false) rewire(signal, s.vault.pages);
      return;
    }
    setPhase("initialising");
    initRequest.current ??= prJson(`${API}/init`, jsonInit("POST", {}));
    // A first init over an existing vault can run the one-time repair too:
    // say what it took out, as a rewire does.
    noteRepair(await initRequest.current, signal);
    if (signal?.aborted) return;
    const after = await prJson<PrimeRadiantStatus>(`${API}/status`, { signal });
    if (signal?.aborted) return;
    if (!isDrawableStatus(after)) throw new Error("shape");
    setStatus(after);
    if (!after.initialised) {
      // Made without a complaint, and still not there: that is "could not be made", and asking again makes it again.
      setFailedAt("make");
      setError(null);
      initRequest.current = null;
    }
    setPhase(after.initialised ? "ready" : "failed");
    if (after.initialised) announceVaultChanged();
  }, [rewire, noteRepair]);

  const fail = useCallback((err: unknown, signal?: AbortSignal) => {
    if ((err as Error)?.name === "AbortError" || signal?.aborted) return;
    // A refused init is shown with a retry button, never retried on its own.
    setFailedAt(initRequest.current ? "make" : "read");
    initRequest.current = null;
    setError(errorText(err, stableT));
    setPhase("failed");
  }, [stableT]);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<PrimeRadiantStatus>(`${API}/status`, { signal: ctl.signal })
      .then((s) => settle(s, ctl.signal))
      .catch((err) => fail(err, ctl.signal));
    return () => ctl.abort();
  }, [settle, fail]);

  const changed = useCallback(() => {
    setRevision((r) => r + 1);
    // Only a status the window can draw replaces the one on screen.
    void prJson<PrimeRadiantStatus>(`${API}/status`)
      .then((s) => {
        if (isDrawableStatus(s) && s.initialised) setStatus(s);
      })
      .catch(() => undefined);
    announceVaultChanged();
  }, []);

  const retryInit = () => {
    initRequest.current = null;
    setError(null);
    setPhase("loading");
    prJson<PrimeRadiantStatus>(`${API}/status`)
      .then((s) => settle(s))
      .catch((err) => fail(err));
  };

  return { status, phase, error, failedAt, revision, repaired, dismissRepaired: useCallback(() => setRepaired(null), []), changed, retryInit };
}
