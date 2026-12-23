"use client";

import type { MemoryIndexSchedule } from "@/lib/clawkeep-memory";
import { useT } from "@/lib/i18n";
import { TIME_OF_DAY } from "@/lib/memory-shard-state";
import { formatNextRun } from "../clawkeep-ui";
import { Weekdays } from "../clawkeep/pages/When";
import { Field, Row, Section, Segments, Switch } from "../kit";
import type { MemoryIndex } from "./use-index";

/** Every day or every week, and the hour: the same rows here and in the setup. */
export function Hours({ schedule, timeText, setTimeText, onChange, testIds }: {
  schedule: Pick<MemoryIndexSchedule, "frequency" | "timeOfDay" | "weekday">;
  /** What the field shows while what it holds is not yet a time. */
  timeText: string | null;
  setTimeText: (text: string | null) => void;
  onChange: (next: Partial<MemoryIndexSchedule>) => void;
  testIds?: { daily: string; weekly: string; time: string };
}) {
  const { t } = useT();
  return (
    <>
      <Row label={t("ck.when.how")} stack>
        <Segments label={t("ck.when.how")} value={schedule.frequency} onPick={(frequency) => onChange({ frequency })} options={[{ id: "daily", label: t("clawkeep.schedule.daily"), testId: testIds?.daily }, { id: "weekly", label: t("clawkeep.schedule.weekly"), testId: testIds?.weekly }]} />
      </Row>
      {schedule.frequency === "weekly" && <Row label={t("clawkeep.schedule.day")} stack><Weekdays value={schedule.weekday} onPick={(weekday) => onChange({ weekday })} /></Row>}
      <Row label={t("mem.when.time")} help={t("mem.when.timeHelp")}>
        <div className="ms-time">
          <Field quiet type="time" label={t("clawkeep.schedule.time")} value={timeText ?? schedule.timeOfDay} testId={testIds?.time}
            onChange={(e) => {
              // A half-entered time arrives as "" (or out of range). Sent
              // as-is, the server sanitises it to 03:00 and the field
              // jumps to a time the customer never chose, mid-keystroke.
              // It stays in the field, and only in the field, until it
              // is a time.
              const next = e.target.value;
              if (TIME_OF_DAY.test(next)) onChange({ timeOfDay: next });
              else setTimeText(next);
            }}
            onBlur={() => setTimeText(null)} />
        </div>
      </Row>
    </>
  );
}

/** When the box looks by itself. Each change is saved as it is made. */
export default function Timetable({ index, paused }: { index: MemoryIndex; paused: boolean }) {
  const { t } = useT();
  const { status, schedule, saveSchedule } = index;
  if (!status || !schedule) return null;
  return (
    <Section title={t("mem.when.title")} testId="memory-shard-when">
      {/* A saved schedule under a switched-off shard arms no timer, so
          the server answers no next run and this line must not print
          the em-dash that would leave. */}
      <Row label={t("clawkeep.memory.schedule")} help={!schedule.enabled ? t("clawkeep.memory.scheduleOff") : paused ? t("clawkeep.memory.schedulePaused") : t("clawkeep.memory.nextRun", { when: formatNextRun(status.nextRunAtMs, t) })}>
        <Switch on={schedule.enabled} label={t("clawkeep.memory.schedule")} onChange={(enabled) => void saveSchedule({ ...schedule, enabled })} testId="memory-shard-auto" />
      </Row>
      {schedule.enabled && <Hours schedule={schedule} timeText={index.timeText} setTimeText={index.setTimeText} onChange={(next) => void saveSchedule({ ...schedule, ...next })} />}
    </Section>
  );
}
