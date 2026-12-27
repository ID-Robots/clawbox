"use client";

import { useEffect, useState } from "react";
import { Check, Note, Pad, Row, Select, Switch } from "@/components/kit";
import { RING_KINDS, RING_PER_DAY_MAX, type RingKind, type RingSettings } from "@/lib/call/ring-rules";
import { useTr } from "@/lib/i18n-floor";
import { CALL_SETTINGS_CHANGED_EVENT } from "@/lib/ui-events";

const PATH = "/setup-api/call/ring/settings";
const KIND_TEXTS: Record<RingKind, readonly [key: string, english: string]> = {
  urgent: ["call.ring.settings.urgent", "Something urgent"],
  job_done: ["call.ring.settings.jobDone", "A big job is finished"],
  good_news: ["call.ring.settings.goodNews", "Really good news"],
};
const HOURS = Array.from({ length: 24 }, (_, hour) => `${String(hour).padStart(2, "0")}:00`);

/**
 * Settings → Voice → Calls: whether the assistant may ring the owner, about
 * what, how often and when not. Off until the owner turns it on; the box keeps
 * to it on every ring (src/lib/call/ring.ts).
 */
export default function CallRingSettings() {
  const tr = useTr();
  const [settings, setSettings] = useState<RingSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let gone = false;
    fetch(PATH, { cache: "no-store" })
      .then(async (res) => { const held = res.ok ? ((await res.json()) as RingSettings) : null; if (!gone && held) setSettings(held); })
      .catch(() => { /* nothing is shown that the box did not say */ });
    return () => { gone = true; };
  }, []);

  if (!settings) return null;

  const save = async (change: Partial<RingSettings>) => {
    const before = settings;
    const next = { ...before, ...change };
    setSettings(next);
    setSaving(true);
    setFailed(false);
    try {
      const res = await fetch(PATH, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(next) });
      if (!res.ok) throw new Error(String(res.status));
      // The pages that would show a ring ask more often from now on, or stop.
      window.dispatchEvent(new Event(CALL_SETTINGS_CHANGED_EVENT));
    } catch {
      setSettings(before);
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };

  const label = tr("call.ring.settings.title", "Let the assistant call you");
  const time = (field: "quietFrom" | "quietTo", name: string) => (
    <Select testId={`ring-${field}`} aria-label={name} value={settings[field]} disabled={saving} onChange={(e) => void save({ [field]: e.target.value })}>
      {(HOURS.includes(settings[field]) ? HOURS : [settings[field], ...HOURS]).map((hour) => <option key={hour}>{hour}</option>)}
    </Select>
  );
  return (
    <>
      <Row label={label} help={tr("call.ring.settings.help", "It rings on the ClawBox pages you have open and shows in one line what it is about. Your microphone opens only when you press Answer. If you do not answer, the message is in the chat.")}>
        <Switch on={settings.enabled} onChange={(enabled) => void save({ enabled })} label={label} busy={saving} testId="ring-enabled" />
      </Row>
      {settings.enabled && (
        <>
          <div role="group" aria-labelledby="ring-kinds" data-testid="ring-kinds">
            <Row labelId="ring-kinds" label={tr("call.ring.settings.kinds", "It may call about")} />
            {RING_KINDS.map((kind) => (
              <Check key={kind} testId={`ring-kind-${kind}`} label={tr(...KIND_TEXTS[kind])} on={settings.kinds[kind]} disabled={saving} onChange={(on) => void save({ kinds: { ...settings.kinds, [kind]: on } })} />
            ))}
          </div>
          <Row stack label={<label htmlFor="ring-per-day">{tr("call.ring.settings.perDay", "Calls a day, at most")}</label>}>
            <Select id="ring-per-day" testId="ring-per-day" value={settings.perDay} disabled={saving} onChange={(e) => void save({ perDay: Number(e.target.value) })}>
              {Array.from({ length: RING_PER_DAY_MAX }, (_, i) => <option key={i + 1}>{i + 1}</option>)}
            </Select>
          </Row>
          <Row stack label={tr("call.ring.settings.quiet", "Quiet hours")} help={tr("call.ring.settings.quietHelp", "No calls between these times. The same time twice: no quiet hours.")}>
            {time("quietFrom", tr("call.ring.settings.quietFrom", "Quiet from"))}
            {time("quietTo", tr("call.ring.settings.quietTo", "Quiet until"))}
          </Row>
        </>
      )}
      {failed && <Pad><Note tone="bad">{tr("call.settings.saveFailed", "That could not be saved. Try again.")}</Note></Pad>}
    </>
  );
}
