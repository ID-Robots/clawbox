"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { jsonOrError } from "../clawkeep-ui";
import { failureText, sameSchedule, type ClawKeepSchedule, type ScheduleSaveResponse } from "./model";

/** When backups run and how many stay. The draft lives with the app, so going to another page does not lose it. */
export function useSchedule(schedule: ClawKeepSchedule, onSaved: (next: ScheduleSaveResponse) => void, onError: (message: string | null) => void) {
  const { t } = useT();
  const [draft, setDraft] = useState<ClawKeepSchedule>(schedule);
  const [saving, setSaving] = useState(false);
  const previous = useRef(schedule);
  // A background status poll must not discard an owner's unsaved input.
  useEffect(() => {
    const was = previous.current;
    previous.current = schedule;
    setDraft((current) => (sameSchedule(current, was) ? schedule : current));
  }, [schedule]);

  const save = async (next: ClawKeepSchedule = draft) => {
    setSaving(true);
    onError(null);
    try {
      const body = await jsonOrError<ScheduleSaveResponse>(
        await fetch("/setup-api/clawkeep/schedule", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) }),
      );
      setDraft(body.schedule);
      onSaved(body);
    } catch (e) {
      // The switch goes back to what the box is really doing.
      setDraft((current) => ({ ...current, enabled: schedule.enabled }));
      onError(t("clawkeep.schedule.saveFailed", { error: failureText(e, t) }));
    } finally {
      setSaving(false);
    }
  };

  return {
    draft, saving, dirty: !sameSchedule(draft, schedule),
    set: (change: Partial<ClawKeepSchedule>) => setDraft((current) => ({ ...current, ...change })),
    undo: () => setDraft(schedule),
    save,
    /** On or off is saved at once. */
    turn: (enabled: boolean) => { const next = { ...draft, enabled }; setDraft(next); void save(next); },
  };
}
export type Schedule = ReturnType<typeof useSchedule>;
