"use client";

import { useState } from "react";
import { useT } from "@/lib/i18n";
import { enableBlockedBy } from "@/lib/paid-plan-gate";
import MemoryShardEmbedderCard from "./MemoryShardEmbedderCard";
import { PaidPlanNotice } from "./PaidFeatureGate";
import { Button, DangerZone, Dialog, Note, PageHeader, Pad, Row, Section, Switch } from "./kit";
import InMemory from "./memory-shard/InMemory";
import type { MemoryShardSettingsState } from "./memory-shard/model";
import { useSwitch } from "./memory-shard/use-switch";
import "./memory-shard/memory-shard.css";

export type { MemoryShardSettingsState } from "./memory-shard/model";

/**
 * Memory Shard's settings page, in its own window.
 *
 * "May this box read my documents into an index" belongs beside the thing it
 * governs, not in a Settings window that would then have to explain what it
 * refers to. Everything here is the owner's consent, so every write goes
 * through an owner-only route and none of it is optimistic. The folders are on
 * the app's own page, where what it knows is.
 */
export default function MemoryShardSettingsPanel({ state, onChanged, onReset }: {
  state: MemoryShardSettingsState;
  /** The state the route answered with — the host owns it, so the page behind
   *  and this switch cannot disagree about what was saved. */
  onChanged: (next: MemoryShardSettingsState) => void;
  /** Called after a successful reset, so the host can leave this page: the
   *  setup it describes no longer exists and the window's front door is the
   *  wizard again. */
  onReset: () => void;
}) {
  const { t } = useT();
  const turn = useSwitch(state, onChanged, onReset);
  const [sure, setSure] = useState(false);
  const reset = async () => { if (await turn.reset()) setSure(false); };

  return (
    <div className="k-stack" data-testid="memory-shard-settings-panel">
      <PageHeader title={t("mem.settings.title")} about={t("mem.settings.about")} />
      <Section>
        <Row label={t("clawkeep.memory.settings.switchTitle")}
          help={<>
            {t("clawkeep.memory.settings.switchHint")}
            {/* Said plainly, because the honest promise is narrow: ClawBox stops
                starting passes, and what is already indexed stays searchable. */}
            {!state.enabled && <span className="ms-why" data-testid="memory-shard-off-hint">{t("clawkeep.memory.settings.offHint")}</span>}
          </>}>
          <Switch
            on={state.enabled}
            busy={turn.busy !== null}
            // A switch that posts a request the box will answer 402 is not a
            // switch, and the generic "could not save" it produced named
            // nothing the owner could act on. Only the OFF-to-ON move is held:
            // a box already indexing when its plan lapsed must still be
            // switchable off.
            disabled={enableBlockedBy(state.planGate, state.enabled)}
            label={t("clawkeep.memory.settings.switchTitle")}
            onChange={(next) => void turn.save(next)}
            testId="memory-shard-switch"
          />
        </Row>
        {/* The plan does not cover this: beside the switch, which can still be
            on, for a box that is indexing is never switched off by a plan. */}
        <PaidPlanNotice gate={state.planGate} pad />
        {turn.error && <div className="k-pad"><Note tone="bad">{turn.error}</Note></div>}
      </Section>

      {/* Where the index is embedded — the ClawBox AI cloud or the model on
          this box — beside the switch that governs whether it is built. */}
      <MemoryShardEmbedderCard />

      {/* Whether the index is kept in the system's memory, beside where it is embedded. */}
      <InMemory />

      <DangerZone title={t("clawkeep.memory.reset.title")}>
        <Pad><div className="k-split"><span>{t("clawkeep.memory.reset.hint")}</span><Button tone="bad" disabled={turn.busy !== null} onClick={() => { turn.clearReset(); setSure(true); }} testId="memory-shard-reset">{t("clawkeep.memory.reset.button")}</Button></div></Pad>
      </DangerZone>
      <Dialog open={sure} alert locked={turn.busy === "reset"} onClose={() => setSure(false)} title={t("mem.reset.question")} testId="memory-shard-reset-question"
        actions={<><Button kind="quiet" disabled={turn.busy !== null} onClick={() => setSure(false)}>{t("cancel")}</Button><Button kind="danger" busy={turn.busy === "reset"} onClick={() => void reset()} testId="memory-shard-reset-confirm">{t("clawkeep.memory.reset.button")}</Button></>}>
        <p>{t("clawkeep.memory.reset.hint")}</p>
        {turn.resetError && <Note tone="bad">{turn.resetError}</Note>}
      </Dialog>
    </div>
  );
}
