"use client";

import { useEffect, useState } from "react";
import { useT } from "@/lib/i18n";
import { Note, Row, Section, Switch } from "../kit";

/** What `clawkeep/memory/ram` answers (src/lib/memory-shard-ram.ts). */
interface IndexInRam {
  on: boolean;
  bytes: number;
  availableBytes: number | null;
  stopped: { reason: "too_big" | "memory_unknown"; bytes: number; availableBytes: number | null; at: string } | null;
}

function sizeText(bytes: number | null, locale: string): string {
  const mb = (bytes ?? 0) / 1_048_576;
  const fmt = (n: number) => new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(n);
  return mb >= 1024 ? `${fmt(mb / 1024)} GB` : `${fmt(mb)} MB`;
}

/**
 * "Keep the index in RAM": off by default. On, the box reads the index files
 * through every two minutes at the lowest priority so the system keeps them
 * in memory. What the switch shows is what the route answered, as above.
 * Hidden on a server from before the setting (no route).
 */
export default function InMemory() {
  const { t, locale } = useT();
  const [state, setState] = useState<IndexInRam | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    fetch("/setup-api/clawkeep/memory/ram")
      .then((res) => (res.ok ? (res.json() as Promise<IndexInRam>) : null))
      .then((body) => { if (live && body && typeof body.on === "boolean") setState(body); })
      .catch(() => undefined);
    return () => { live = false; };
  }, []);

  if (!state) return null;

  const save = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/setup-api/clawkeep/memory/ram", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ on }),
      });
      const body = await res.json().catch(() => null) as (IndexInRam & { code?: string }) | null;
      if (res.status === 409 && body && typeof body.on === "boolean") {
        setState(body);
        setError(body.code === "too_big"
          ? t("clawkeep.memory.ram.refusedTooBig", { size: sizeText(body.bytes, locale), free: sizeText(body.availableBytes, locale) })
          : t("clawkeep.memory.ram.refusedUnknown"));
        return;
      }
      if (!res.ok || !body || typeof body.on !== "boolean") throw new Error("ram");
      setState(body);
    } catch {
      setError(t("clawkeep.memory.ram.failed"));
    } finally {
      setBusy(false);
    }
  };

  const stopped = !state.on && state.stopped && !error ? state.stopped : null;
  return (
    <Section title={t("mem.ram.section")} testId="memory-shard-ram-card">
      <Row label={t("clawkeep.memory.ram.title")} help={<>{t("clawkeep.memory.ram.hint")}{state.on && <span className="ms-why" data-testid="memory-shard-ram-holds">{t("clawkeep.memory.ram.holds", { size: sizeText(state.bytes, locale) })}</span>}</>}>
        <Switch on={state.on} busy={busy} label={t("clawkeep.memory.ram.title")} onChange={(next) => void save(next)} testId="memory-shard-ram-switch" />
      </Row>
      {(stopped || error) && (
        <div className="k-pad">
          {stopped && (
            <Note tone="warn" testId="memory-shard-ram-stopped">
              {stopped.reason === "too_big"
                ? t("clawkeep.memory.ram.stoppedTooBig", { size: sizeText(stopped.bytes, locale), free: sizeText(stopped.availableBytes, locale) })
                : t("clawkeep.memory.ram.stoppedUnknown")}
            </Note>
          )}
          {error && <Note tone="bad">{error}</Note>}
        </div>
      )}
    </Section>
  );
}
