"use client";

import { useState, type ReactNode } from "react";
import { Note, Pad, Row, Select, Switch } from "../../kit";
import type { Place, SettingsState } from "../use-settings";

/** What the box refused, beside the control that asked for it. */
export function Refused({ s, place }: { s: SettingsState; place: Place }) {
  return s.refused?.place === place ? <Pad><Note tone="bad" testId={`coding-agent-refused-${place}`}>{s.refused.message}</Note></Pad> : null;
}

/** The fold those controls are in. It opens again for a refusal: it can have been shut while the save was still on its way. */
export function useRefusedFold(s: SettingsState, place: Place | readonly Place[], start = false) {
  const mine = s.refused !== null && ([] as readonly Place[]).concat(place).includes(s.refused.place);
  const [open, setOpen] = useState(start || mine);
  const [seen, setSeen] = useState(s.refused);
  if (seen !== s.refused) {
    setSeen(s.refused);
    if (mine) setOpen(true);
  }
  return { open, onToggle: setOpen };
}

/** One setting that is on or off. Not optimistic: it shows the state the box answered with. */
export function OnOff({ s, id, name, label, help, on, disabled, patch, failed }: { s: SettingsState; id: string; /** The key its write is called by, for its spinner and its refusal. */ name: string; label: string; help: ReactNode; on: boolean; disabled?: boolean; patch: (on: boolean) => Record<string, unknown>; failed: string }) {
  return (
    <Row label={label} help={help}>
      <Switch on={on} busy={s.busy === name} disabled={!s.status || s.saving || disabled} label={label} testId={id} onChange={(next) => void s.saveSetting(patch(next), name, failed)} />
    </Row>
  );
}

/** One setting with a few values. */
export function Pick({ s, id, name, label, help, value, options, patch, failed }: { s: SettingsState; id: string; name: string; label: string; help?: ReactNode; value: string; options: readonly { id: string; label: string }[]; patch: (value: string) => Record<string, unknown>; failed: string }) {
  return (
    <Row label={label} help={help} wrap>
      <Select value={value} disabled={s.saving} aria-label={label} testId={id} onChange={(e) => void s.saveSetting(patch(e.target.value), name, failed)}>
        {options.map((one) => <option key={one.id} value={one.id}>{one.label}</option>)}
      </Select>
    </Row>
  );
}
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ({ id: String(from + i), label: String(from + i) }));
