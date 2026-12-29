"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { Fold, Note, Row, Switch } from "../kit";
import { API, errorText, jsonInit, prJson, useStableT, type PrimeRadiantSettings } from "../prime-radiant-ui";

/** A whole number typed in a small field, saved when the field is left with a new value in range. */
function NumberSetting({ label, value, min, max, disabled, onSave, testId }: { label: string; value: number; min: number; max: number; disabled: boolean; onSave: (n: number) => Promise<boolean>; testId: string }) {
  const [text, setText] = useState(String(value));
  // A new saved value replaces what the field shows, adjusted while rendering rather than in an effect.
  const [shown, setShown] = useState(value);
  if (shown !== value) {
    setShown(value);
    setText(String(value));
  }
  const commit = () => {
    const n = Number(text);
    if (Number.isInteger(n) && n >= min && n <= max && n !== value) {
      // A refused save shows the value that is still in force, not the one typed.
      void onSave(n).then((ok) => {
        if (!ok) setText(String(value));
      });
    } else setText(String(value));
  };
  return (
    <Row label={label}>
      <span className="k-box pr-number">
        <input
          type="number" inputMode="numeric" min={min} max={max} step={1} aria-label={label} value={text} disabled={disabled}
          onChange={(e) => setText(e.target.value)} onBlur={commit} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }}
          data-testid={testId}
        />
      </span>
    </Row>
  );
}

/** The bounds GET settings answers for these fields (an older server answers none: the fields keep the ones it had). */
interface CheckLimits {
  goldenMaxQuestions?: { min: number; max: number };
  dailyPerOwner?: { min: number; max: number };
}

/** The two checks' own settings: the nightly golden check (on, its cap) and the daily questions an owner gets. */
export default function Checks({ revision, onChanged }: { revision: number; onChanged: () => void }) {
  const { t } = useT();
  const stableT = useStableT();
  const [settings, setSettings] = useState<PrimeRadiantSettings | null>(null);
  const [limits, setLimits] = useState<CheckLimits>({});
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<{ settings: PrimeRadiantSettings; limits?: CheckLimits }>(`${API}/settings`, { signal: ctl.signal })
      .then((r) => {
        setSettings(r.settings);
        setLimits(r.limits ?? {});
        setError(null);
      })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [revision, stableT]);

  /** One change; whether it was saved. */
  const save = async (patch: Record<string, unknown>): Promise<boolean> => {
    setSaving(true);
    try {
      const r = await prJson<{ settings: PrimeRadiantSettings }>(`${API}/settings`, jsonInit("PUT", patch));
      if (r?.settings) setSettings(r.settings);
      setError(null);
      onChanged();
      return true;
    } catch (err) {
      setError(errorText(err, t));
      return false;
    } finally {
      setSaving(false);
    }
  };

  if (!settings) return error ? <Note tone="bad" live>{error}</Note> : null;
  // An older server's settings have neither section: nothing to set here.
  if (!settings.golden || !settings.verification) return null;
  return (
    <Fold title={t("primeRadiant.questions.checks")} about={t("primeRadiant.questions.checksHelp")} icon="tune" testId="prime-radiant-checks" buttonTestId="prime-radiant-checks-open" keep>
      {error && <div className="k-pad"><Note tone="bad" live>{error}</Note></div>}
      <Row label={t("primeRadiant.questions.goldenNightly")}>
        <Switch on={settings.golden.enabled} busy={saving} label={t("primeRadiant.questions.goldenNightly")} onChange={(on) => void save({ golden: { enabled: on } })} testId="prime-radiant-golden-enabled" />
      </Row>
      <NumberSetting label={t("primeRadiant.questions.goldenMax")} value={settings.golden.maxQuestions} min={limits.goldenMaxQuestions?.min ?? 1} max={limits.goldenMaxQuestions?.max ?? 500}
        disabled={saving || !settings.golden.enabled} onSave={(n) => save({ golden: { maxQuestions: n } })} testId="prime-radiant-golden-max" />
      <NumberSetting label={t("primeRadiant.questions.perOwner")} value={settings.verification.perOwner} min={limits.dailyPerOwner?.min ?? 1} max={limits.dailyPerOwner?.max ?? 20}
        disabled={saving} onSave={(n) => save({ verification: { perOwner: n } })} testId="prime-radiant-daily-per-owner" />
    </Fold>
  );
}
