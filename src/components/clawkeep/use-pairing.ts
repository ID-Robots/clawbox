"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import type { PairStartResponse } from "../ClawKeepPairChallengeCard";
import { jsonOrError } from "../clawkeep-ui";
import { failureText, type PairPollResponse } from "./model";

/**
 * Linking the box to a portal account: ask for a code, then ask until somebody
 * has typed it (RFC 8628). One hook for the wizard and the app, which used to
 * poll each in its own way; the app's could be ended by a late answer to a code
 * that had been cancelled or replaced.
 */
export function usePairing(onPaired: () => Promise<void> | void) {
  const { t } = useT();
  const [challenge, setChallenge] = useState<PairStartResponse | null>(null);
  const [phase, setPhase] = useState<"" | "pending" | "configuring">("");
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pollRef = useRef<number | null>(null);
  // Invalidates the poll that is running RIGHT NOW — its in-flight request
  // included, which stopPolling (an interval clear) cannot reach. Set by the
  // polling effect; called before a new code is asked for and on Cancel, so
  // an old challenge's late "complete" cannot end the new one.
  const invalidate = useRef<() => void>(() => {});
  /** Which request for a code counts: a later one and Cancel both end the one on its way. */
  const asked = useRef(0);
  const paired = useRef(onPaired);
  useEffect(() => { paired.current = onPaired; });

  const stopPolling = useCallback(() => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);
  useEffect(() => stopPolling, [stopPolling]);

  useEffect(() => {
    if (!challenge || (phase !== "pending" && phase !== "configuring")) return;
    // One poll at a time, and none of them outlives this challenge: a slow
    // poll must not overlap the next tick.
    let disposed = false;
    let inFlight = false;
    const controller = new AbortController();
    invalidate.current = () => { disposed = true; controller.abort(); };
    const tick = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const answer = await jsonOrError<PairPollResponse>(
          await fetch("/setup-api/clawkeep/pair/poll", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}", signal: controller.signal }),
        );
        if (disposed) return;
        if (answer.status === "complete") {
          stopPolling();
          setChallenge(null);
          setPhase("");
          await paired.current();
          return;
        }
        if (answer.status === "configuring") { setPhase("configuring"); return; }
        if (answer.status === "error") {
          stopPolling();
          setChallenge(null);
          setPhase("");
          setError(answer.error || t("clawkeep.pair.failed"));
        }
      } catch {
        // the next tick retries
      } finally {
        inFlight = false;
      }
    };
    pollRef.current = window.setInterval(tick, Math.max(2, challenge.interval) * 1000);
    void tick();
    return () => {
      disposed = true;
      controller.abort();
      stopPolling();
    };
  }, [challenge, phase, stopPolling, t]);

  const start = useCallback(async () => {
    // Whatever poll is running belongs to the code being replaced.
    invalidate.current();
    stopPolling();
    const mine = ++asked.current;
    setStarting(true);
    setError(null);
    try {
      const next = await jsonOrError<PairStartResponse>(
        await fetch("/setup-api/clawkeep/pair/start", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }),
      );
      if (mine !== asked.current) return;
      // No auto-open: the card shows the code and a button to the portal, so
      // the code is read before another tab takes the focus.
      setChallenge(next);
      setPhase("pending");
    } catch (e) {
      if (mine === asked.current) setError(failureText(e, t));
    } finally {
      // Also after Cancel, and only now: the box keeps the code that was asked for last, so no other is asked for meanwhile.
      setStarting(false);
    }
  }, [stopPolling, t]);

  const cancel = useCallback(() => {
    invalidate.current();
    stopPolling();
    asked.current += 1;
    setChallenge(null);
    setPhase("");
    setError(null);
  }, [stopPolling]);

  return { challenge, phase, starting, error, start, cancel, forget: () => setError(null) };
}
export type Pairing = ReturnType<typeof usePairing>;
