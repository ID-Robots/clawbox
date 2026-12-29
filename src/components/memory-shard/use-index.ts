"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { noteBoxClock } from "@/lib/box-clock";
import type { ClawKeepMemoryStatus, MemoryIndexMode, MemoryIndexSchedule } from "@/lib/clawkeep-memory";
import { useT } from "@/lib/i18n";
import { jsonOrError } from "../clawkeep-ui";
import { isMemoryStatus, isRunState } from "./model";

/**
 * How many reads at the fast cadence the card keeps making after it SAW a run
 * end: enough for the one reading the server may still answer stale (two
 * passes settling under one probe, its bounded retry spent) to be corrected
 * by the probe the next read waits on, ~8 s on a Jetson — and no more. A count
 * of ticks rather than a window on the clock, because the run's end is
 * stamped by the box and a phone's clock 12 s ahead of it would never have
 * opened a window at all, while one behind would have kept it open for the
 * whole skew.
 */
const SETTLE_READS = 3;

/** A reading from before the schedule on screen was saved: all of it but the schedule. */
const withSchedule = (read: ClawKeepMemoryStatus, now: ClawKeepMemoryStatus | null): ClawKeepMemoryStatus => (now ? { ...read, schedule: now.schedule, nextRunAtMs: now.nextRunAtMs } : read);

/**
 * The index as the page draws it: read again every 3 s while the box works and
 * every 30 s otherwise, a pass started by hand, and the schedule.
 */
export function useIndex(initial: ClawKeepMemoryStatus | null, /** When `initial` was asked for. */ askedAt: number, /** Says something to the owner; null takes it away. */ say: (message: string | null, tone?: "bad" | "info") => void) {
  const { t } = useT();
  const [status, setStatus] = useState<ClawKeepMemoryStatus | null>(initial);
  const [busy, setBusy] = useState<MemoryIndexMode | null>(null);
  const [draft, setDraft] = useState<MemoryIndexSchedule | null>(initial?.schedule ?? null);
  const [savingSchedule, setSavingSchedule] = useState(false);
  // The time field's text while it is not a valid time yet. Kept OUT of the
  // draft on purpose: every other control spreads the draft into its save,
  // and a half-typed "" in there went to the server, which sanitised it to
  // 03:00 — the saved time was lost to a click on "Daily".
  const [timeText, setTimeText] = useState<string | null>(null);
  /** The last read brought nothing. Only said while there is no reading at all to show. */
  const [silent, setSilent] = useState(false);

  // The window reads the box too (the switch was flipped, the owner came back
  // to this page): its newer answer is drawn at once instead of at the next poll.
  const [seen, setSeen] = useState(initial);
  /** When the reading on screen was asked for. */
  const [readAt, setReadAt] = useState(askedAt);
  /** When the schedule here was last saved: a reading asked for before that carries the one it replaced. */
  const [scheduleAt, setScheduleAt] = useState(0);
  const scheduleAtRef = useRef(0);
  if (initial !== seen) {
    setSeen(initial);
    if (initial) {
      // Only the switch moved: the figures here are newer than the window's copy of them.
      const onlySwitch = seen !== null && initial.run === seen.run && initial.schedule === seen.schedule;
      // Asked for before the figures here were, and answered after them: the pass it says is running may be over.
      const late = !onlySwitch && askedAt < readAt;
      if (onlySwitch) setStatus((prev) => (prev ? { ...prev, enabled: initial.enabled } : initial));
      else if (!late) {
        const older = askedAt < scheduleAt;
        setStatus((prev) => (older ? withSchedule(initial, prev) : initial));
        setReadAt(askedAt);
        if (!savingSchedule && !older) setDraft(initial.schedule);
      }
    }
  }

  // Read through refs, not through the closure: `load` is called from an
  // interval, and a poll that started before the user touched the schedule
  // would otherwise still be seeing no save in flight and would stamp the
  // pre-edit value back over the control.
  const savesInFlightRef = useRef(0);
  const saveSeqRef = useRef(0);
  const loadInFlightRef = useRef(false);

  const load = useCallback(async () => {
    // The status route can block for up to 90s on a cache miss while the CLI
    // probe runs, and the fast tick is 3s. Without this guard the ticks stack
    // concurrent probes on an 8 GB box, which is exactly what they are
    // competing with the indexer for.
    if (loadInFlightRef.current) return;
    loadInFlightRef.current = true;
    try {
      const sentAt = Date.now();
      const res = await fetch("/setup-api/clawkeep/memory");
      // The "finished N ago" below is held to the box's clock, read off this
      // poll on a page that has no other (src/lib/box-clock.ts).
      noteBoxClock(res, sentAt);
      const body = await jsonOrError<unknown>(res);
      // Anything that is not a memory status is ignored outright rather than
      // rendered. The panel keeps its last good reading, or stays on its
      // loading line, and the rest of the window is untouched.
      setSilent(!isMemoryStatus(body));
      if (!isMemoryStatus(body)) return;
      const older = sentAt < scheduleAtRef.current;
      setStatus((prev) => (older ? withSchedule(body, prev) : body));
      setReadAt(sentAt);
      // Only adopt the server's schedule while the user is not mid-edit, or a
      // poll landing between two clicks would throw their change away.
      setDraft((prev) => (prev && (older || savesInFlightRef.current > 0) ? prev : body.schedule));
    } catch {
      // A failed poll is not worth a red banner: the panel keeps the last good
      // reading and the next tick corrects it.
      setSilent(true);
    } finally {
      loadInFlightRef.current = false;
    }
  }, []);

  /**
   * Did a pass start after the run that was on record at `beforeStartedAtMs`?
   * One that is going, or one that has already finished: a short pass can be
   * over before the box is asked. Told apart from the run that was there
   * before the click by its start time, which is the box's own clock on both
   * sides, so an older success is not taken for this attempt. Adopts the
   * reading it took; false when it cannot be read.
   */
  const passStartedSince = useCallback(async (beforeStartedAtMs: number): Promise<boolean> => {
    try {
      const sentAt = Date.now();
      const body = await jsonOrError<unknown>(await fetch("/setup-api/clawkeep/memory"));
      if (!isMemoryStatus(body)) return false;
      const older = sentAt < scheduleAtRef.current;
      setStatus((prev) => (older ? withSchedule(body, prev) : body));
      setReadAt(sentAt);
      return body.run.status === "running" || body.run.startedAtMs > beforeStartedAtMs;
    } catch {
      return false;
    }
  }, []);

  // Poll fast while a run is in flight so "running" turns into a real outcome
  // on its own, and slowly the rest of the time — the status probe shells out
  // to the OpenClaw CLI and this box has 8 GB. The first read happens here too
  // rather than in an effect of its own, which also keeps this off
  // react-hooks/set-state-in-effect.
  const running = status?.run.status === "running";
  // Seeded from the window's own read: asking the route again in the same
  // breath would boot a second OpenClaw probe to be told what is already on
  // screen. Only the FIRST pass of this effect is skipped — a change of
  // cadence re-reads as it always did.
  const seeded = useRef(initial !== null);
  useEffect(() => {
    if (seeded.current) seeded.current = false;
    else void load();
    const id = setInterval(() => { void load(); }, running ? 3_000 : 30_000);
    return () => clearInterval(id);
  }, [load, running]);

  // A few more fast reads after the card SEES a run end. The server waits for
  // the settled reading before it answers the read that flips `running` off,
  // so that read carries the rebuilt index — except when two passes settled
  // under one probe, where its bounded retry is spent and the read after
  // that pays the correcting probe; at the slow cadence alone, a wrong "Run a
  // full reindex" banner would sit for 30 s over an index that had just been
  // rebuilt. Kept apart from the poll above rather than folded into its
  // cadence rule, so that effect stays as it is. Keyed on the transition this
  // card observed, never on the run's stamped end: a run that finished before
  // the card mounted pays nothing, and no clock is compared with the box's.
  // The ticks are served from the server's cache once it has settled.
  const wasRunning = useRef(running);
  useEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (!ended) return;
    let left = SETTLE_READS;
    const id = setInterval(() => {
      void load();
      if (--left <= 0) clearInterval(id);
    }, 3_000);
    return () => clearInterval(id);
  }, [load, running]);

  const startIndex = async (mode: MemoryIndexMode) => {
    setBusy(mode);
    say(null);
    // The run on record before this press, to tell this attempt's from it.
    const beforeStartedAtMs = status?.run.startedAtMs ?? 0;
    try {
      const res = await fetch("/setup-api/clawkeep/memory/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      if (res.status === 409) {
        // Three different declines wear this code now: single-flight, the
        // owner's switch being off, and an incremental pass the running
        // assistant does by itself. "Indexing is already running" over a
        // switched-off shard would send them looking for a run that was never
        // started, so the route's `kind` decides which sentence they get.
        const refusal = await res.json().catch(() => null) as { kind?: unknown } | null;
        if (refusal?.kind === "disabled") say(t("clawkeep.memory.disabledError"));
        // Neither of these is a fault, so neither is drawn as one.
        else say(refusal?.kind === "gateway_indexes" ? t("clawkeep.memory.gatewayIndexes") : t("clawkeep.memory.alreadyRunning"), "info");
      } else {
        const { run } = await jsonOrError<{ run?: unknown }>(res);
        // The route answers with the run it just started. Adopt it now, so
        // the run line reads "running now" and the fast poll begins with the
        // click — not once the first status read comes back, by which time a
        // short pass has already finished.
        if (isRunState(run)) setStatus((prev) => (prev ? { ...prev, run } : prev));
      }
      await load();
    } catch {
      // A request that FAILED is not yet a pass that could not be started. A
      // full pass on OpenClaw stops the assistant first and waits for that
      // stop, which takes minutes on an assistant in use; a tunnel drops the
      // request near 100 s while the box carries on and starts the pass. The
      // run on record decides, so the owner is not told to try again over a
      // pass that is about to begin, is going, or has already finished.
      if (!(await passStartedSince(beforeStartedAtMs))) say(t("clawkeep.memory.startFailed"));
    } finally {
      setBusy(null);
    }
  };

  const saveSchedule = async (next: MemoryIndexSchedule) => {
    setDraft(next);
    // Whatever is saved carries a real time, so the field shows that one.
    setTimeText(null);
    // Nothing is disabled while this is in flight — a control that goes
    // disabled under the keyboard drops focus to <body>, and in the time
    // field that ate the rest of what was being typed. Instead, only the
    // NEWEST save gets to write its answer back: two quick changes can be
    // answered in either order, and the older answer would put the draft
    // back to a value the user had already moved on from.
    const seq = ++saveSeqRef.current;
    savesInFlightRef.current += 1;
    setSavingSchedule(true);
    let failed = false;
    try {
      const body = await jsonOrError<{ schedule: MemoryIndexSchedule; nextRunAtMs: number }>(
        await fetch("/setup-api/clawkeep/memory/schedule", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(next),
        }),
      );
      if (seq === saveSeqRef.current) {
        setDraft(body.schedule);
        setStatus((prev) => prev ? { ...prev, schedule: body.schedule, nextRunAtMs: body.nextRunAtMs } : prev);
        scheduleAtRef.current = Date.now();
        setScheduleAt(scheduleAtRef.current);
      }
    } catch {
      failed = true;
      say(t("clawkeep.memory.scheduleSaveFailed"));
    } finally {
      savesInFlightRef.current -= 1;
      if (savesInFlightRef.current === 0) setSavingSchedule(false);
    }
    if (failed && seq === saveSeqRef.current) await load();
  };


  return { status, silent, load, running, busy, startIndex, schedule: draft ?? status?.schedule ?? null, saveSchedule, savingSchedule, timeText, setTimeText };
}
export type MemoryIndex = ReturnType<typeof useIndex>;
