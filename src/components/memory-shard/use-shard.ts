"use client";

import { useCallback, useEffect, useState } from "react";
import { noteBoxClock } from "@/lib/box-clock";
import type { ClawKeepMemoryStatus } from "@/lib/clawkeep-memory";
import { isPlanGate } from "@/lib/paid-plan-gate";
import { onMemoryShardChanged } from "@/lib/ui-events";
import { isMemoryStatus, type MemoryShardSettingsState } from "./model";

/** Is Memory Shard on, has it been set up, and the first reading of its index. */
export function useShard() {
  /**
   * The owner's switch and the wizard flag.
   *
   * Read from the memory STATUS, which is the payload that already describes
   * this feature — rather than by poking the write route with an empty body,
   * which was the first shape of this and both ugly and a lint error (a
   * setState reachable synchronously from an effect).
   */
  const [state, setState] = useState<MemoryShardSettingsState | null>(null);
  /** The first read has answered — however it answered. Without this a fresh
   *  box paints the index card for a moment and then swaps it for the wizard. */
  const [resolved, setResolved] = useState(false);
  /** The whole status of that first read, when it was one, so the index card
   *  can paint from it instead of asking the box the same question again. */
  const [firstStatus, setFirstStatus] = useState<ClawKeepMemoryStatus | null>(null);
  /** When that reading was asked for: it can take a minute and a half, and an answer that late is no longer news. */
  const [firstAskedAt, setFirstAskedAt] = useState(0);
  const loadState = useCallback(async (signal?: AbortSignal) => {
    try {
      const sentAt = Date.now();
      const res = await fetch("/setup-api/clawkeep/memory", { cache: "no-store", signal });
      // The panel paints its first "finished N ago" from this answer.
      noteBoxClock(res, sentAt);
      if (!res.ok) throw new Error("status");
      const status = await res.json() as { enabled?: boolean; setupComplete?: boolean; planGate?: unknown };
      if (signal?.aborted) return;
      if (isMemoryStatus(status)) { setFirstStatus(status); setFirstAskedAt(sentAt); }
      // ONLY an explicit boolean opens the wizard.
      //
      // A status this app cannot recognise — the e2e mock answers `{}` with a
      // 200 for any unrecognised /setup-api path, and a server mid-restart can
      // too — must not be read as "this box has never been set up". That would
      // put a configured owner in front of onboarding because one poll came
      // back oddly. Leaving the state unknown keeps the index card up, and the
      // card already knows how to say it is still loading.
      if (typeof status.setupComplete !== "boolean") return;
      setState({
        enabled: status.enabled === true,
        setupComplete: status.setupComplete,
        // The paid-plan gate, as the SERVER reads it — the settings page draws
        // its "Requires Pro or Max" line from this. A server that predates the
        // field sends none and the line is simply not drawn.
        planGate: isPlanGate(status.planGate) ? status.planGate : undefined,
      });
    } catch {
      // Same rule: an unreachable status says nothing about setup.
    } finally {
      // An aborted read is the window closing; there is nobody left to tell.
      if (!signal?.aborted) setResolved(true);
    }
  }, []);

  // The first read is tied to the window, the way the wizard's browse request
  // is: closing it mid-request drops the answer rather than delivering it to a
  // component that is gone.
  useEffect(() => {
    const ctl = new AbortController();
    void loadState(ctl.signal);
    return () => ctl.abort();
  }, [loadState]);

  // The switch can be flipped from another Memory Shard window — or from this
  // app's own settings page — and this window's chip, its buttons and the
  // wizard it may owe the owner all follow it. The visibility half is how a
  // phone returns from /app/memory-shard in another tab.
  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === "visible") void loadState(); };
    const off = onMemoryShardChanged(() => { void loadState(); });
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      off();
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadState]);

  return { state, setState, resolved, firstStatus, firstAskedAt, setFirstStatus, loadState };
}
