"use client";

import { Button, Buttons, Field, PageHeader, Row, Section, Segments, Switch } from "@/components/kit";
import { useT } from "@/lib/i18n";
import { WEEKDAY_LABEL_KEYS, formatNextRun } from "../../clawkeep-ui";
import type { ClawKeepPageProps } from "../types";

/** The weekday, as seven short keys: used here and in the wizard. */
export function Weekdays({ value, onPick }: { value: number; onPick: (day: number) => void }) {
  const { t } = useT();
  return (
    <div className="k-week" role="group" aria-label={t("clawkeep.schedule.day")}>
      {WEEKDAY_LABEL_KEYS.map((key, i) => <button key={key} type="button" aria-pressed={value === i} onClick={() => onPick(i)}>{t(key)}</button>)}
    </div>
  );
}

/** When the box makes a copy by itself, and how many it keeps. */
export default function When({ status, plan }: ClawKeepPageProps) {
  const { t } = useT();
  const { draft, dirty, saving } = plan;
  const held = (status.scheduleQuotaHoldSinceMs ?? 0) > 0 && !status.schedule.enabled;
  return (
    <>
      <PageHeader title={t("ck.nav.when")} about={t("ck.when.about")} />
      <Section>
        <Row label={t("clawkeep.schedule.title")}
          help={<span data-testid="clawkeep-schedule-summary">{draft.enabled ? t("clawkeep.schedule.nextRun", { when: formatNextRun(status.nextRunAtMs, t) })
            // Off BECAUSE the account was full is a pause the box ends by itself. Only while the saved
            // schedule is off too: a draft the owner has not saved is not what the box is doing.
            : held ? t("clawkeep.schedule.quotaHold") : t("clawkeep.schedule.off")}</span>}>
          <Switch on={draft.enabled} label={t("clawkeep.schedule.title")} busy={saving} onChange={plan.turn} testId="clawkeep-auto" />
        </Row>
        {draft.enabled && (
          <>
            <Row label={t("ck.when.how")} stack>
              <Segments label={t("ck.when.how")} value={draft.frequency} onPick={(frequency) => plan.set({ frequency })} options={[{ id: "daily", label: t("clawkeep.schedule.daily") }, { id: "weekly", label: t("clawkeep.schedule.weekly") }]} />
            </Row>
            {draft.frequency === "weekly" && <Row label={t("clawkeep.schedule.day")} stack><Weekdays value={draft.weekday} onPick={(weekday) => plan.set({ weekday })} /></Row>}
            <Row label={t("ck.when.time")} help={t("ck.when.timeHelp")}>
              <div className="ck-time"><Field quiet type="time" label={t("clawkeep.schedule.time")} value={draft.timeOfDay} onChange={(e) => plan.set({ timeOfDay: e.target.value })} /></div>
            </Row>
          </>
        )}
      </Section>
      {/* Counts for copies made by hand too, so it stands apart from the switch. */}
      <Section title={t("ck.when.keep")}>
        <Row label={t("ck.when.keepLabel")} help={draft.retentionKeepLast === 0 ? t("clawkeep.schedule.keepLastOff") : t("clawkeep.schedule.keepLastHelp")}>
          <div className="ck-num">
            <Field quiet type="number" label={t("ck.when.keepLabel")} min={0} max={9999} value={draft.retentionKeepLast}
              onChange={(e) => { const n = Math.max(0, Math.floor(Number(e.target.value))); plan.set({ retentionKeepLast: Number.isFinite(n) ? n : 0 }); }} />
          </div>
        </Row>
      </Section>
      {dirty && (
        <Section bare>
          <Buttons>
            <Button kind="main" busy={saving} disabled={draft.enabled && !draft.timeOfDay} onClick={() => void plan.save()}>{saving ? t("clawkeep.schedule.saving") : t("clawkeep.schedule.save")}</Button>
            <Button kind="quiet" disabled={saving} onClick={plan.undo}>{t("ck.when.undo")}</Button>
            <span className="k-small" role="status">{t("ck.when.unsaved")}</span>
          </Buttons>
        </Section>
      )}
    </>
  );
}
