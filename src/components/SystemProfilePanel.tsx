"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { useRealClawBoxOnly } from "./RealClawBoxOnlyDialog";
import { Note, Pad, Row, Section, Switch } from "./kit";

/**
 * Settings → System → Desktop environment + Performance mode (TASK-455).
 *
 * Two switches over two routes. They are deliberately in ONE card: both trade
 * the same thing (idle memory, idle watts) against the same thing (how much the
 * box does without being asked), and an owner reasoning about one is reasoning
 * about the other.
 *
 * Neither switch is optimistic. Both post, wait for the route to return the
 * re-read state, and render THAT — because "did the desktop actually turn off"
 * is answered by `systemctl get-default`, not by what we just asked for.
 */

interface DesktopStatus {
  supported: boolean;
  enabled: boolean;
  active: boolean;
  rebootRequired: boolean;
  defaultTarget: string;
  displayManager: string;
}

interface PowerLimits {
  ollama: { memoryHigh: string; memoryMax: string };
  browser: { memoryHigh: string; memoryMax: string };
  desktop: { memoryHigh: string; memoryMax: string };
  ollamaNumParallel: number;
}

interface PowerStatus {
  supported: boolean;
  mode: "balanced" | "performance";
  nvpmodelId: number | null;
  nvpmodelName: string;
  clocksPinned: boolean;
  limits?: PowerLimits;
}

export default function SystemProfilePanel() {
  const { t } = useT();
  const [desktop, setDesktop] = useState<DesktopStatus | null>(null);
  const [power, setPower] = useState<PowerStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<"desktop" | "power" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A trial box (TASK-3232): both switches act on the box's own hardware (the
  // screen's desktop, nvpmodel and the clocks), so each opens "Available only
  // on the real ClawBox" there instead — pressable even where the box reads
  // them as unsupported.
  const realOnly = useRealClawBoxOnly();

  const load = useCallback(async () => {
    try {
      const [d, p] = await Promise.all([
        fetch("/setup-api/system/desktop", { cache: "no-store" }),
        fetch("/setup-api/system/power-profile", { cache: "no-store" }),
      ]);
      if (d.ok) setDesktop(await d.json() as DesktopStatus);
      if (p.ok) setPower(await p.json() as PowerStatus);
      if (!d.ok && !p.ok) setError(t("systemProfile.loadFailed"));
    } catch {
      setError(t("systemProfile.loadFailed"));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => { void load(); }, [load]);

  const readError = async (res: Response, fallback: string) => {
    try {
      const data = await res.json() as { error?: string };
      return typeof data.error === "string" && data.error ? data.error : fallback;
    } catch {
      return fallback;
    }
  };

  const toggleDesktop = async (next: boolean) => {
    setBusy("desktop");
    setError(null);
    try {
      const res = await fetch("/setup-api/system/desktop", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: next }),
      });
      if (!res.ok) throw new Error(await readError(res, t("systemProfile.desktopFailed")));
      setDesktop(await res.json() as DesktopStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("systemProfile.desktopFailed"));
    } finally {
      setBusy(null);
    }
  };

  const togglePower = async (next: boolean) => {
    setBusy("power");
    setError(null);
    try {
      const res = await fetch("/setup-api/system/power-profile", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: next ? "performance" : "balanced" }),
      });
      if (!res.ok) throw new Error(await readError(res, t("systemProfile.powerFailed")));
      setPower(await res.json() as PowerStatus);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("systemProfile.powerFailed"));
    } finally {
      setBusy(null);
    }
  };

  if (loading) return null;

  return (
    <div data-testid="settings-system-profile">
      <Section>
        <Row label={t("systemProfile.desktopLabel")} help={t("systemProfile.desktopHelp")}>
          {/* strictGate: the boot target outlives the session, so a box not yet known to be real (/users/me unanswered or failed) changes nothing. */}
          <Switch on={desktop?.enabled ?? true} busy={busy === "desktop"} disabled={!desktop?.supported && !realOnly.trial} label={t("systemProfile.desktopLabel")} onChange={(next) => { if (!realOnly.strictGate("device")) void toggleDesktop(next); }} />
        </Row>
        {desktop && !desktop.supported && <Pad><p className="k-small">{t("systemProfile.unsupported")}</p></Pad>}
        {desktop?.rebootRequired && <Pad><Note tone="warn" icon="restart_alt" live={false}>{t("systemProfile.rebootRequired")}</Note></Pad>}
        <Row label={t("systemProfile.performanceLabel")} help={t("systemProfile.performanceHelp")}>
          <Switch on={power?.mode === "performance"} busy={busy === "power"} disabled={!power?.supported && !realOnly.trial} label={t("systemProfile.performanceLabel")} onChange={(next) => { if (!realOnly.gate("device")) void togglePower(next); }} />
        </Row>
        {power && !power.supported && <Pad><p className="k-small">{t("systemProfile.unsupported")}</p></Pad>}
        {power?.supported && <Pad><p className="k-small">{t("systemProfile.powerState", { profile: power.nvpmodelName, clocks: power.clocksPinned ? t("systemProfile.clocksPinned") : t("systemProfile.clocksDynamic") })}</p></Pad>}
        {power?.limits && <Row label={t("systemProfile.memoryGuardsLabel")} help={t("systemProfile.memoryGuards", { ollama: power.limits.ollama.memoryMax, browser: power.limits.browser.memoryMax, desktop: power.limits.desktop.memoryMax, parallel: String(power.limits.ollamaNumParallel) })} />}
        {error && <Pad><Note tone="bad">{error}</Note></Pad>}
      </Section>
      {realOnly.dialog}
    </div>
  );
}
