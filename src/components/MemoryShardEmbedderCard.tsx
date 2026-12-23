"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { readInstallStream } from "@/lib/install-stream";
import {
  cloudEmbedderPickable,
  cloudUnavailableNoteKey,
  type EmbedderChoiceStatus,
  type EmbeddingSource,
  parseEmbedderChoiceStatus,
} from "@/lib/memory-shard-state";
import { notifyMemoryShardChanged } from "@/lib/ui-events";
import type { LocalEmbeddingModelId } from "@/lib/embed-runtime-ids";
import { unavailableReasonKey } from "@/lib/local-embedding-client";
import { localEmbeddingOffered } from "@/lib/local-embedding-gating";
import { formatBytes } from "@/lib/format-bytes";
import { Choices, Note, Row, Section, Select, Working } from "./kit";

/**
 * Where Memory Shard's index is embedded: the ClawBox AI cloud, or the model on
 * this box (the owner's ask, 2026-09-15).
 *
 * A switch that costs something either way, and the card says so before it is
 * pressed: the model on this box may first be a ~640 MB download, and moving
 * the index in either direction changes what its vectors belong to, so every
 * switch is followed by a FULL pass — the same rebuild the wizard asks for.
 * Nothing here is optimistic: the choice drawn is always the one the route
 * re-reads after the write.
 *
 * Under "On this box", WHICH model (TASK-2411): the picker lists every model
 * the box offers, the ones it cannot run disabled with the reason beside
 * them. A change of model is a change of embedder like a change of place —
 * downloaded first when it is not here, then the same switch and full pass.
 *
 * And BEFORE the switch (TASK-2418): on the cloud, where more than one model
 * runs on this box, the same picker chooses which one "On this box" moves to —
 * so an owner can go straight to the 4B instead of downloading the 0.6B, being
 * indexed with it, and switching again. Choosing there only remembers the
 * pick; pressing "On this box" downloads it when it is not here and switches.
 *
 * On a cloud VM there is no "On this box" (TASK-3413): it has no engine to run
 * a model of its own, the routes refuse every model there (`cloud_vm`), and
 * the card says so in one line instead of offering a download.
 */

type Phase = "idle" | "downloading" | "switching" | "switched";

/** The route's own sentence, or nothing. */
class Refused extends Error {}
async function refusal(res: Response): Promise<Refused> {
  const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
  return new Refused(typeof body?.error === "string" ? body.error : "");
}

export default function MemoryShardEmbedderCard() {
  const { t, locale } = useT();
  const [status, setStatus] = useState<EmbedderChoiceStatus | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [detail, setDetail] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** The model picked for "On this box" while the index is in the cloud. */
  const [pick, setPick] = useState<LocalEmbeddingModelId | null>(null);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/setup-api/clawkeep/memory/provider", { cache: "no-store" });
      const parsed = parseEmbedderChoiceStatus(res.ok ? await res.json() : null);
      // A read that failed keeps the last answer the box gave rather than
      // blanking the card or inventing one.
      if (live.current && parsed) setStatus(parsed);
    } catch {
      // A box that cannot say keeps the card out of the way rather than
      // drawing a choice it cannot back.
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  // An older server, or a read that failed: there is no choice to draw.
  if (!status) return null;
  const busy = phase === "downloading" || phase === "switching";
  // False on a cloud VM: no model on the box is offered at all.
  const localOffered = localEmbeddingOffered(status.localModels);
  // On the cloud the picker is a choice made ahead of the switch, so it is
  // drawn only where there IS a choice: a Jetson runs one model, and its
  // owner has nothing to pick. A pick that is no longer on offer (the GPU
  // filled up meanwhile) falls back to the model the box is set to.
  const runnable = status.localModels.filter((m) => m.available || m.active);
  const pickAhead = status.source === "cloud" && runnable.length > 1;
  const picked = pick !== null && runnable.some((m) => m.id === pick) ? pick : status.localModel;
  const showPicker = localOffered && status.localModels.length > 1 && (status.source === "local" || pickAhead);

  const choose = async (next: EmbeddingSource, model?: LocalEmbeddingModelId) => {
    const modelChange = next === "local" && model !== undefined && model !== status.localModel;
    if (busy || (next === status.source && !modelChange)) return;
    if (next === "local" && !localOffered) return;
    setError(null);
    setDetail(null);
    try {
      const target = modelChange ? status.localModels.find((m) => m.id === model) : undefined;
      const installed = target ? target.installed : status.localInstalled;
      if (next === "local" && !installed) {
        setPhase("downloading");
        const pull = await fetch("/setup-api/embed/install", {
          method: "POST",
          ...(modelChange ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ model }) } : {}),
        });
        if (!pull.ok) throw await refusal(pull);
        const outcome = await readInstallStream(pull, (progress) => {
          if (progress.status && live.current) setDetail(progress.status);
        });
        if (!outcome.ok) throw new Refused(outcome.error || t("clawkeep.memory.setup.pullFailed"));
      }
      setPhase("switching");
      setDetail(null);
      const res = await fetch("/setup-api/clawkeep/memory/provider", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(modelChange ? { source: next, localModel: model } : { source: next }),
      });
      if (!res.ok) throw await refusal(res);
      // A FULL pass: the index belongs to the embedder that wrote it, and the
      // core pauses vector search over one built for another until it is
      // rebuilt. A 409 is a pass already running, or a switched-off feature —
      // the switch itself has landed either way.
      const index = await fetch("/setup-api/clawkeep/memory/index", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: "full" }),
      });
      if (!index.ok && index.status !== 409) throw new Refused(t("clawkeep.memory.startFailed"));
      notifyMemoryShardChanged();
      if (live.current) {
        setPhase("switched");
        setPick(null);
      }
    } catch (err) {
      if (live.current) {
        setPhase("idle");
        // Anything the box did not say itself (no answer at all) gets our own words.
        setError(err instanceof Refused && err.message ? err.message : t("clawkeep.memory.embedder.failed"));
      }
    } finally {
      await load();
    }
  };

  // On this box the picker is the switch itself; on the cloud it is a choice
  // made ahead for "On this box", and says so.
  const cannot = status.localModels.filter((m) => !m.available && !m.active);
  const picker = showPicker && (
    <>
    <Row label={t("clawkeep.memory.embedder.localModel")} stack testId="memory-shard-embedder-model"
      help={<span data-testid="memory-shard-embedder-model-hint">{t(pickAhead ? "clawkeep.memory.embedder.pickBeforeSwitch" : "localModels.embed.switchHint")}</span>}>
      <Select
        aria-label={t("clawkeep.memory.embedder.localModel")}
        value={pickAhead ? picked : status.localModel}
        disabled={busy}
        onChange={(e) => {
          const id = e.target.value as LocalEmbeddingModelId;
          // On the cloud: remembered for "On this box". On this box: the switch.
          if (pickAhead) setPick(id);
          else void choose("local", id);
        }}
        testId="memory-shard-embedder-model-select"
      >
        {status.localModels.map((m) => (
          <option key={m.id} value={m.id} disabled={!m.available && !m.active}>
            {/* What picking it costs, before it is picked: a model not on
                the box yet is a download of this size first. */}
            {m.label}
            {!m.installed && m.available && m.bytes ? ` · ${t("localModels.install.download")} ${formatBytes(m.bytes, locale) ?? ""}` : ""}
          </option>
        ))}
      </Select>
    </Row>
    {cannot.length > 0 && <div className="k-pad k-small">{cannot.map((m) => <div key={m.id} data-testid={`memory-shard-embedder-model-${m.id}-unavailable`}>{m.label}: {t(unavailableReasonKey(m.reason))}</div>)}</div>}
    </>
  );
  // Moving ONTO the cloud needs it to be on offer here; a box already
  // on it can always be taken back to the model on this box. The rule
  // itself is shared with the wizard's step 3, which had its own copy.
  //
  // `cloudSupported: false` is unreachable against any server on this branch — the
  // route hard-codes `true` since 2026-09-18 — and is kept
  // for the two cases that can still produce it: an OLDER server this
  // page is talking to across an update, and the build-time kill switch
  // `CloudDefaultsFacts.embeddingsSupported` documents.
  const cloudBlocked = !cloudEmbedderPickable(status);
  const cloudHelp = !status.cloudSupported ? <span data-testid="memory-shard-embedder-cloud-unsupported">{t("clawkeep.memory.embedder.cloudUnsupported")}</span>
    : cloudBlocked ? <span data-testid="memory-shard-embedder-cloud-unavailable">{t(cloudUnavailableNoteKey(status.cloudReason))}</span>
      : t("clawkeep.memory.embedder.cloudHint");

  return (
    <Section title={t("clawkeep.memory.embedder.title")} about={t("clawkeep.memory.embedder.hint")} testId="memory-shard-embedder-card">
      <Choices<EmbeddingSource>
        label={t("clawkeep.memory.embedder.title")} name="memory-shard-embedder" value={status.source} disabled={busy}
        onPick={(option) => void choose(option, option === "local" && pickAhead ? picked : undefined)}
        options={[
          ...(localOffered ? [{ id: "local" as const, label: t("clawkeep.memory.embedder.local"), help: t("clawkeep.memory.embedder.localHint"), testId: "memory-shard-embedder-local" }] : []),
          { id: "cloud" as const, label: t("clawkeep.memory.embedder.cloud"), help: cloudHelp, disabled: cloudBlocked, testId: "memory-shard-embedder-cloud" },
        ]}
      />
      {!localOffered && <div className="k-pad k-small" data-testid="memory-shard-embedder-local-not-offered">{t("localModels.embed.unavailable.cloudVm")}</div>}
      {picker}
      {(busy || phase === "switched" || error) && (
        <div className="k-pad ms-notes">
          {busy && (
            <div role="status" data-testid="memory-shard-embedder-progress">
              <Working label={t(phase === "downloading" ? "clawkeep.memory.embedder.downloading" : "clawkeep.memory.embedder.switching")} />
              <p className="k-small ms-under">{t(phase === "downloading" ? "clawkeep.memory.embedder.downloading" : "clawkeep.memory.embedder.switching")}</p>
              {detail && <p className="ms-from">{detail}</p>}
            </div>
          )}
          {phase === "switched" && <Note tone="good" testId="memory-shard-embedder-switched">{t("clawkeep.memory.embedder.switched")}</Note>}
          {error && <Note tone="bad">{error}</Note>}
        </div>
      )}
    </Section>
  );
}
