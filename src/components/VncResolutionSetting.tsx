"use client";

import { useEffect, useRef, useState } from "react";
import { useT } from "@/lib/i18n";
import { Button, Dialog, Row, Select } from "./kit";
import { DEFAULT_VNC_RESOLUTION, VNC_RESOLUTIONS, isVncResolution, type VncResolution } from "@/lib/vnc-resolution";

const ENDPOINT = "/setup-api/vnc/resolution";

const LABELS: Record<VncResolution, string> = {
  "1280x720": "1280 × 720 (720p)",
  "1600x900": "1600 × 900 (900p)",
  "1920x1080": "1920 × 1080 (1080p)",
};

/** The persisted resolution, or null if it could not be read. */
async function fetchSavedResolution(): Promise<VncResolution | null> {
  try {
    const res = await fetch(ENDPOINT, { cache: "no-store" });
    if (!res.ok) return null;
    const data = await res.json();
    return isVncResolution(data?.resolution) ? data.resolution : null;
  } catch {
    return null;
  }
}

/** Agent Browser -> Settings -> The box's screen: how big the virtual one is (TASK-1479). */
export default function VncResolutionSetting() {
  const { t } = useT();
  const [value, setValue] = useState<VncResolution>(DEFAULT_VNC_RESOLUTION);
  const [status, setStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  // Each read or submit takes a ticket; only the latest one may set state, so
  // the mount-time read cannot overwrite a selection submitted after it began.
  const opRef = useRef(0);

  useEffect(() => {
    const op = ++opRef.current;
    let unmounted = false;
    void fetchSavedResolution().then((saved) => {
      if (saved && !unmounted && op === opRef.current) setValue(saved);
    });
    return () => { unmounted = true; };
  }, []);

  // Restarting the virtual display closes every window on it, so it is asked first.
  const [asked, setAsked] = useState<VncResolution | null>(null);

  const apply = async (next: VncResolution) => {
    setAsked(null);
    const op = ++opRef.current;
    const prev = value;
    setValue(next);
    setStatus("saving");
    let ok = false;
    try {
      const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ resolution: next }),
      });
      ok = res.ok;
    } catch {
      ok = false;
    }
    if (op !== opRef.current) return;
    if (ok) {
      setStatus("saved");
      return;
    }
    // A failed restart still keeps the new value saved, so show what is stored
    // rather than assume the save was undone.
    const saved = await fetchSavedResolution();
    if (op !== opRef.current) return;
    setValue(saved ?? prev);
    setStatus("error");
  };

  const says = t(status === "saving" ? "settings.vncResolutionApplying" : status === "error" ? "settings.vncResolutionError" : status === "saved" ? "settings.vncResolutionSaved" : "settings.vncResolutionHint");
  return (
    <>
      <Row label={t("settings.vncResolution")} wrap help={<span role="status" className={status === "error" ? "br-why" : undefined}>{says}</span>}>
        <Select aria-label={t("settings.vncResolution")} value={value} disabled={status === "saving"} onChange={(e) => { if (isVncResolution(e.target.value) && e.target.value !== value) setAsked(e.target.value); }}>
          {VNC_RESOLUTIONS.map((r) => <option key={r} value={r}>{LABELS[r]}</option>)}
        </Select>
      </Row>
      <Dialog open={asked !== null} onClose={() => setAsked(null)} alert title={t("settings.vncResolutionAsk")} testId="vnc-resolution-ask"
        actions={<><Button onClick={() => setAsked(null)}>{t("cancel")}</Button><Button kind="main" onClick={() => { if (asked) void apply(asked); }} testId="vnc-resolution-confirm">{t("settings.vncResolutionDo")}</Button></>}>
        {t("settings.vncResolutionConfirm")}
      </Dialog>
    </>
  );
}
