"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import MemoryShardArt from "./MemoryShardArt";
import MemoryShardFolders from "./MemoryShardFolders";
import PaidFeatureGate, { PAID_GATE_POLL_MS, paidGateFace } from "./PaidFeatureGate";
import { Button, Buttons, Choices, Fold, Note, PageHeader, Section, Working } from "./kit";
import { Hours } from "./memory-shard/Timetable";
import "./memory-shard/memory-shard.css";
import {
  cloudEmbedderPickable,
  cloudUnavailableNoteKey,
  type EmbedderChoiceStatus,
  type EmbeddingSource,
  parseEmbedderChoiceStatus,
  type ProvisionPhase,
} from "@/lib/memory-shard-state";
import { localEmbeddingOffered } from "@/lib/local-embedding-gating";
import { useClawboxLogin } from "@/lib/use-clawbox-login";

/**
 * Memory Shard's first-run wizard: what it is, which folders to read, when to
 * run, and then — the part nothing in ClawBox could do before — getting the
 * embedding model onto the box and pointing the index at it.
 *
 * Same shape as ClawKeep's and the coding agent's, deliberately: an intro with
 * the artwork on top, then a step a page, and a completion flag that is only
 * written at the very end.
 */

type Step = "intro" | "folders" | "schedule" | "provision";


/** One NDJSON line from /setup-api/embed/install: a status while the root step runs, then success or error. */
interface PullLine { status?: string; success?: boolean; error?: string }

export default function MemoryShardWizard({ onDone, onSettings }: { onDone: () => void; /** The app's settings, which are there before the setup is. */ onSettings?: () => void }) {
  const { t } = useT();
  // The paid-plan gate (owner's decision, 2026-09-14). Same shape and same
  // reason as the coding agent's wizard: polled, so an owner who subscribes in
  // another tab is let through without reopening the window, and mirrored
  // server-side by /setup-api/clawkeep/memory/enable.
  const clawboxLogin = useClawboxLogin(PAID_GATE_POLL_MS);
  const gated = paidGateFace(clawboxLogin) !== "satisfied";
  const [chosenStep, setStep] = useState<Step>("intro");
  const [startedBusy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  /**
   * The gate governs the WHOLE flow, not just the front door.
   *
   * The plan poll goes on running behind every step, and a subscription that
   * lapses — or a credential that is withdrawn — while the owner is two steps
   * in must not leave the provisioning button live: `clawkeep/memory/enable`
   * would answer 402 at the very end, after the model download had been paid
   * for. While the gate is shut the only step there is, is the intro, which is
   * where the gate itself is drawn and says why.
   *
   * DERIVED, not corrected in an effect — see the same three lines in
   * CodingAgentSetupWizard for the whole of the reasoning. The owner's chosen
   * step is KEPT, so a plan restored in another tab puts them back where they
   * were, with nothing left half-running: the request is aborted below and the
   * phase reads idle, so the button they land on is one they can press.
   */
  const step: Step = gated ? "intro" : chosenStep;
  const busy = gated ? null : startedBusy;

  // ─── Step 2: the folders to read — MemoryShardFolders, shared with the
  // settings page so the two cannot drift. Next waits while it writes, so the
  // owner cannot leave the step before an add has been answered ───
  const [foldersBusy, setFoldersBusy] = useState(false);

  // The provisioning flow's own signal. Closing the window mid-download must
  // stop the download: the pull route drops its Ollama connection when the
  // client goes away, precisely so a model is never fetched with nothing in
  // the UI showing it, and a fetch left running here would defeat that.
  const provisionAbort = useRef<AbortController | null>(null);
  useEffect(() => () => provisionAbort.current?.abort(), []);

  /**
   * A provision still in flight when the plan goes away is stopped.
   *
   * This one IS an effect, because aborting a request is a side effect on an
   * external system rather than a correction of React's own state — and it
   * sets none: the step and the phase the owner then sees are derived, and
   * what the stopped run leaves behind is cleared by that run's own cleanup
   * (see `provision`'s `finally`), which is the only place that knows whether
   * the controller it is holding is still the current one.
   */
  useEffect(() => {
    if (!gated) return;
    provisionAbort.current?.abort();
  }, [gated]);

  // ─── Step 3: when it runs ───
  const [frequency, setFrequency] = useState<"daily" | "weekly">("daily");
  const [time, setTime] = useState("03:00");
  // What the field shows while what it holds is not yet a time; `time` is
  // the last VALID value and the only one that is ever saved.
  const [timeText, setTimeText] = useState<string | null>(null);
  const [dayOfWeek, setDayOfWeek] = useState(0);

  const saveSchedule = async (signal: AbortSignal) => {
    const res = await fetch("/setup-api/clawkeep/memory/schedule", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      // The whole object, under the route's own names (`timeOfDay`,
      // `weekday` — see MemoryIndexSchedule): this route replaces rather than
      // merges, and a field it does not recognise is reset to its default
      // just like an absent one, which is how the chosen time and day were
      // once quietly saved as 03:00 on Sunday.
      body: JSON.stringify({ enabled: true, frequency, timeOfDay: time, weekday: dayOfWeek }),
      signal,
    });
    if (!res.ok) {
      const out = (await res.json().catch(() => null)) as { error?: string } | null;
      throw new Error(out?.error || t("clawkeep.memory.setup.scheduleFailed"));
    }
  };

  // ─── Where the model runs: the ClawBox AI cloud, or this box ───
  // Read on mount so it has answered by the time the last step is on screen.
  // The DEFAULT is the cloud whenever the box says it can be picked — a paid
  // plan and a cloud embedder that answered, or an index already embedded there
  // (the owner's ruling, 2026-09-15: no 640 MB download for a box that has a
  // plan) — and the owner's own pick always wins over that default. A read that
  // fails, or an older server, leaves the model on this box, which is what
  // every box did before; the note under the switch then says WHY, because
  // "not available right now" read as a fault of the box.
  const [embedder, setEmbedder] = useState<EmbedderChoiceStatus | null>(null);
  const [pickedSource, setPickedSource] = useState<EmbeddingSource | null>(null);
  // Whether that read has ANSWERED, apart from what it answered: `embedder` is
  // null both while it is in flight and after it failed, and a press in the
  // first case would take the local path and download 640 MB on a box the
  // cloud model was about to be offered on. A failed read still settles, so
  // the local flow stays reachable.
  const [embedderSettled, setEmbedderSettled] = useState(false);
  // Bumped by Retry on a cloud VM whose cloud model could not be picked: the
  // read runs again in the open wizard. A failed re-read keeps the last answer.
  const [providerReads, setProviderReads] = useState(0);
  useEffect(() => {
    let live = true;
    void fetch("/setup-api/clawkeep/memory/provider", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : null))
      .then((body) => { if (live) setEmbedder((last) => parseEmbedderChoiceStatus(body) ?? last); })
      .catch(() => {})
      .finally(() => { if (live) setEmbedderSettled(true); });
    return () => { live = false; };
  }, [providerReads]);
  // The one rule, shared with the settings card — see `cloudEmbedderPickable`.
  // The cloud is the DEFAULT wherever it can be picked, which includes a box
  // whose index is already embedded there but whose probe has not answered.
  const cloudPickable = embedder !== null && cloudEmbedderPickable(embedder);
  // False on a cloud VM (TASK-3413): no model on the box is offered there.
  const localOffered = embedder === null || localEmbeddingOffered(embedder.localModels);
  const source: EmbeddingSource = pickedSource ?? (cloudPickable ? "cloud" : "local");

  // ─── Step 4: the model, then the first index ───
  const [reachedPhase, setPhase] = useState<ProvisionPhase>("idle");
  const [progress, setProgress] = useState<number | null>(null);
  const [detail, setDetail] = useState<string | null>(null);
  /**
   * Derived like the step above, and for the one tick the derivation alone
   * covers: `abort()` is synchronous but the aborted request's cleanup is a
   * microtask later, so without this the gated intro would paint once with
   * the phase the run had reached. The lasting reset is that cleanup's.
   */
  const phase: ProvisionPhase = gated ? "idle" : reachedPhase;

  /**
   * Fetch the embedding model if it is missing, point the index at the
   * embedder on this box, save the schedule, switch the feature on and start
   * the first pass.
   *
   * The embedder is Qwen3-Embedding on ClawBox's own llama.cpp, run as a
   * system unit that the web server's local-AI proxy starts on the first
   * search and stops ten idle minutes later. Nothing here enables or starts
   * it: OpenClaw is pointed at the PROXY, so the wake is part of every
   * search — the ollama-era wizard had to enable a daemon permanently because
   * a search reached it directly and never woke it.
   */
  const provision = async () => {
    // Re-read at the moment of the act, not only at the render that drew the
    // button. The derived step already puts the intro on screen, so there is
    // nothing to set here — this only catches a click whose handler was
    // already in flight when the gate closed under it.
    if (gated) return;
    provisionAbort.current?.abort();
    const ctl = new AbortController();
    provisionAbort.current = ctl;
    const { signal } = ctl;
    setBusy("provision");
    setError(null);
    try {
      // The model on this box has to be here first; the cloud model has
      // nothing to fetch.
      if (source === "local") {
        setPhase("checking");
        setDetail(null);
        const status = await fetch("/setup-api/embed/status", { cache: "no-store", signal })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null) as { installed?: boolean; localOffered?: boolean } | null;
        // The probe swallows its own failure; an abort is the one it must not.
        if (signal.aborted) return;
        // A cloud VM (TASK-3413): no model on the box can run there, and its
        // download is refused. Said in one line; nothing is fetched or switched.
        if (status?.localOffered === false) throw new Error(t("localModels.embed.unavailable.cloudVm"));

        if (!status?.installed) {
          setPhase("pulling-model");
          setProgress(null);
          const pull = await fetch("/setup-api/embed/install", { method: "POST", signal });
          if (!pull.ok || !pull.body) throw new Error(t("clawkeep.memory.setup.pullFailed"));
          // NDJSON, one object per line: `{status}` while the root step runs,
          // then one closing `{success}` or `{error}`. A FAILURE arrives
          // in-stream as a 200 with {error}, which is why the body is read for
          // one even though the response was ok. The download's own progress
          // reaches the journal as lines; a percentage in one is shown when it
          // is there and nothing is guessed when it is not.
          //
          // The closing line is REQUIRED. A stream that simply ends — the web
          // server restarting mid-download, the connection dropping — has said
          // neither, and reading its end as "done" would switch the provider
          // and start a full reindex against a model that is not on the box,
          // with the owner watching the ready phase.
          const reader = pull.body.getReader();
          const decoder = new TextDecoder();
          let buffer = "";
          let finished = false;
          const readLine = (line: string) => {
            if (!line.trim()) return;
            let parsed: PullLine;
            try { parsed = JSON.parse(line) as PullLine; } catch { return; }
            if (parsed.error) throw new Error(parsed.error);
            if (parsed.success === true) finished = true;
            if (parsed.status) {
              setDetail(parsed.status);
              const percent = /(\d{1,3})%/.exec(parsed.status);
              if (percent) setProgress(Math.min(100, Number(percent[1])) / 100);
            }
          };
          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              buffer += decoder.decode(value, { stream: true });
              const lines = buffer.split("\n");
              buffer = lines.pop() ?? "";
              for (const line of lines) readLine(line);
            }
            // The route ends every line with a newline, but the closing line is
            // the one this step now depends on, so a final line the stream
            // closed on without one is read rather than left in the buffer.
            buffer += decoder.decode();
            readLine(buffer);
          } finally {
            // Leaving the loop on an error line releases the body rather than
            // holding a locked reader on it until garbage collection; on a
            // stream that has not ended, cancelling is what tells the install
            // route its client is gone.
            await reader.cancel().catch(() => {});
          }
          if (!finished) throw new Error(t("clawkeep.memory.setup.pullFailed"));
          setProgress(1);
        }
      }

      setPhase("switching-provider");
      setDetail(null);
      // A box whose cloud embedder is ALREADY RECORDED has nothing to switch:
      // the cloud can be picked there whatever the live probe said (see
      // `cloudEmbedderPickable`), but the route's switch re-checks that probe
      // and the token and answers 409 on a hiccup — a failed wizard over an
      // index that was never going to move. The local path always posts: its
      // owner's-choice mark is what keeps the next boot's cloud default from
      // moving the index back.
      //
      // `recorded`, NOT `source`, and that is the whole of the fix. Since the
      // cloud became the default, `source` says "cloud" on a box that has
      // written nothing down — so this shortcut skipped the POST on every
      // freshly onboarded, subscribed box, and with it the pin and the owner
      // mark that POST exists for. The index was then built in the cloud, and
      // the next web-server restart's automatic promotion saw an unrecorded
      // box, wrote the pin and asked for a FULL rebuild: hours of re-embedding
      // paid for twice over an index that was already correct, with memory
      // search answering nothing throughout. A server that predates the field
      // sends no `recorded`, which parses to false and makes the wizard post —
      // the safe direction.
      const alreadyInCloud = source === "cloud" && embedder?.source === "cloud" && embedder.recorded;
      const provider = alreadyInCloud ? null : await fetch(
        "/setup-api/clawkeep/memory/provider",
        source === "cloud"
          ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: "cloud" }), signal }
          : { method: "POST", signal },
      );
      if (provider && !provider.ok) {
        const out = (await provider.json().catch(() => null)) as { error?: string } | null;
        throw new Error(out?.error || t("clawkeep.memory.setup.providerFailed"));
      }

      await saveSchedule(signal);

      // The switch and the completion flag together, at the very end: a flag
      // that landed earlier would drop the owner on the home page mid-wizard.
      const done = await fetch("/setup-api/clawkeep/memory/enable", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: true, setupComplete: true }),
        signal,
      });
      if (!done.ok) throw new Error(t("clawkeep.memory.setup.enableFailed"));

      // The first pass, and a FULL one: the provider switch above changes the
      // index identity, and OpenClaw pauses vector search over an index built
      // for another provider until it is rebuilt — the route's own
      // incremental→full upgrade fires only on an empty index, not a stale
      // one. A 409 means a pass is already going — the box IS indexing, which
      // is all this asked for. Anything else is said here, in the wizard the
      // owner is watching: the card that replaces it would only show "never
      // ran", with no reason.
      const index = await fetch("/setup-api/clawkeep/memory/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "full" }),
        signal,
      });
      if (!index.ok && index.status !== 409) throw new Error(t("clawkeep.memory.startFailed"));

      setPhase("ready");
      onDone();
    } catch (err) {
      // The window closed: there is nobody left to tell.
      if (signal.aborted) return;
      setPhase("failed");
      setError(err instanceof Error ? err.message : t("clawkeep.memory.setup.provisionFailed"));
    } finally {
      // Controller IDENTITY, not `signal.aborted`: a second provision installs
      // its own controller before this one's cleanup runs, and a superseded
      // run must never clear the new run's busy state.
      //
      // While this IS still the current controller the run is over however it
      // ended, so an ABORTED one has to leave the wizard idle rather than
      // frozen mid-phase. The gate can reopen — an owner who subscribes in the
      // other tab — and `startedBusy`/`reachedPhase` preserved from a run that
      // was stopped would put them back on a dead button with a progress line
      // behind it and nothing running.
      if (provisionAbort.current === ctl) {
        provisionAbort.current = null;
        setBusy(null);
        if (signal.aborted) setPhase("idle");
      }
    }
  };

  const stepNumber = step === "folders" ? 1 : step === "schedule" ? 2 : 3;
  const TOTAL = 3;
  const to = (next: Step) => { setError(null); setStep(next); };
  const working = busy === "provision";

  const phaseLine = (): string => {
    switch (phase) {
      case "checking": return t("clawkeep.memory.setup.phaseChecking");
      case "pulling-model": return progress === null
        ? t("clawkeep.memory.setup.phasePulling")
        : t("clawkeep.memory.setup.phasePullingPercent", { percent: Math.round(progress * 100) });
      case "switching-provider": return t("clawkeep.memory.setup.phaseSwitching");
      case "ready": return t("clawkeep.memory.setup.phaseReady");
      default: return "";
    }
  };

  if (step === "intro") {
    return (
      <div className="k-center" data-testid="memory-shard-wizard">
        <div className="k-intro">
          <div className="k-art"><MemoryShardArt /></div>
          <PageHeader title={t("clawkeep.memory.setup.introTitle")} about={t("clawkeep.memory.setup.introBody")} />
          {/* The gate takes the place the first step would have led to, and the
              button stays on screen, disabled, so what stands above it is
              the answer to "why can I not start this". */}
          {gated && <PaidFeatureGate feature="memory_shard" login={clawboxLogin} />}
          <Buttons>
            <Button kind={gated ? "key" : "main"} disabled={gated} aria-disabled={gated} title={gated ? t("paidGate.buttonBlocked") : undefined} onClick={() => to("folders")} testId="memory-shard-enable">{t("clawkeep.memory.setup.enable")}</Button>
            {onSettings && <Button kind="quiet" onClick={onSettings} testId="memory-shard-open-settings">{t("clawkeep.memory.settings.open")}</Button>}
          </Buttons>
        </div>
      </div>
    );
  }

  const top = (title: string, about: string, aboutId?: string) => (
    <header>
      <p className="k-small">{t("clawkeep.memory.setup.stepOf", { n: stepNumber, total: TOTAL })}</p>
      <PageHeader title={title} about={<span data-testid={aboutId}>{about}</span>} />
    </header>
  );
  const back = (to_: Step, held = false) => <Button kind="quiet" icon="chevron_left" disabled={held} onClick={() => to(to_)}>{t("clawkeep.memory.setup.back")}</Button>;

  return (
    <div className="k-form k-wizard" data-testid="memory-shard-wizard">
      {step === "folders" && (
        <>
          {top(t("clawkeep.memory.setup.foldersTitle"), t("clawkeep.memory.setup.foldersBody"))}
          <MemoryShardFolders onBusyChange={setFoldersBusy} />
          <div className="k-foot">
            {back("intro", foldersBusy)}
            <span className="ms-optional"><span className="k-small">{t("clawkeep.memory.setup.foldersOptional")}</span>
              <Button kind="main" disabled={foldersBusy} onClick={() => to("schedule")} testId="memory-shard-next-schedule">{t("clawkeep.memory.setup.next")}</Button></span>
          </div>
        </>
      )}

      {step === "schedule" && (
        <>
          {top(t("clawkeep.memory.setup.scheduleTitle"), t("clawkeep.memory.setup.scheduleBody"))}
          <Section>
            <Hours schedule={{ frequency, timeOfDay: time, weekday: dayOfWeek }} timeText={timeText} setTimeText={setTimeText} testIds={{ daily: "memory-shard-freq-daily", weekly: "memory-shard-freq-weekly", time: "memory-shard-time" }}
              onChange={(next) => {
                if (next.frequency) setFrequency(next.frequency);
                if (next.weekday !== undefined) setDayOfWeek(next.weekday);
                if (next.timeOfDay) { setTime(next.timeOfDay); setTimeText(null); }
              }} />
          </Section>
          <div className="k-foot">
            {back("folders")}
            <Button kind="main" onClick={() => to("provision")} testId="memory-shard-next-provision">{t("clawkeep.memory.setup.next")}</Button>
          </div>
        </>
      )}

      {step === "provision" && (
        <>
          {/* Where the model on the box is not offered (a cloud VM), the cloud
              body without its "switch to the model on this box" sentence —
              and, when the cloud cannot be picked either, that neither can
              be used (the lines under the picker say why). */}
          {top(t("clawkeep.memory.setup.provisionTitle"), t(source !== "cloud" ? (localOffered ? "clawkeep.memory.setup.provisionBody" : "clawkeep.memory.setup.provisionBodyUnavailable")
            : localOffered ? "clawkeep.memory.setup.provisionBodyCloud" : "clawkeep.memory.setup.provisionBodyCloudOnly"), "memory-shard-provision-body")}

          {/* The choice is drawn only where both halves exist. Every edition
              can offer the cloud model since 2026-09-18, so the server this
              page is talking to answers true — the gate is kept for the one
              case that still says otherwise: an OLDER server, whose `false`
              `parseEmbedderChoiceStatus` carries through, where drawing a
              picker over a route that cannot honour it would be worse than
              drawing nothing. */}
          {embedder?.cloudSupported && (
            <Section testId="memory-shard-source">
              <Choices<EmbeddingSource>
                label={t("clawkeep.memory.embedder.title")} name="memory-shard-source" value={!localOffered && source === "local" ? null : source} disabled={working} onPick={setPickedSource}
                options={[
                  ...(localOffered ? [{ id: "local" as const, label: t("clawkeep.memory.embedder.local"), help: t("clawkeep.memory.embedder.localHint"), testId: "memory-shard-source-local" }] : []),
                  {
                    id: "cloud" as const, label: t("clawkeep.memory.embedder.cloud"), disabled: !cloudPickable, testId: "memory-shard-source-cloud",
                    help: cloudPickable ? t("clawkeep.memory.embedder.cloudHint") : (
                      <span data-testid="memory-shard-source-cloud-unavailable">
                        {/* A cloud VM has no model on the box to work meanwhile. */}
                        {t(!localOffered && embedder.cloudReason === "route_unavailable" ? "clawkeep.memory.embedder.cloudRouteDownCloudVm" : cloudUnavailableNoteKey(embedder.cloudReason))}
                      </span>
                    ),
                  },
                ]}
              />
              {!localOffered && <div className="k-pad k-small" data-testid="memory-shard-source-local-not-offered">{t("localModels.embed.unavailable.cloudVm")}</div>}
              {!cloudPickable && !localOffered && <div className="k-pad"><Button small icon="refresh" disabled={working} onClick={() => setProviderReads((n) => n + 1)} testId="memory-shard-source-retry">{t("mem.tryAgain")}</Button></div>}
            </Section>
          )}

          {phase !== "idle" && phase !== "failed" && (
            <div role="status" data-testid="memory-shard-progress">
              <Working percent={phase === "pulling-model" && progress !== null ? progress * 100 : null} label={phaseLine()} />
              <p className="k-small ms-under" data-testid="memory-shard-phase">{phaseLine()}</p>
              {detail && <p className="ms-from">{detail}</p>}
            </div>
          )}
          {source === "local" && localOffered && !working && <Fold title={t("mem.setup.whatModel")}><div className="k-pad">{t("clawkeep.memory.setup.provisionHint")}</div></Fold>}
          {error && <Note tone="bad">{error}</Note>}

          <div className="k-foot">
            {back("schedule", working)}
            <Button kind="main" busy={working} disabled={working || !embedderSettled} onClick={() => void provision()} testId="memory-shard-index-now">{working ? t("clawkeep.memory.setup.working") : t("mem.setup.start")}</Button>
          </div>
        </>
      )}
    </div>
  );
}
