"use client";

import { useCallback, useEffect, useState } from "react";
import { useT } from "./words";
import { BTN_PRIMARY, BTN_QUIET, BTN_SECONDARY, CARD_SURFACE, FIELD, INSET_SURFACE, SECTION_LABEL } from "@/components/coding-agent-ui";
import PrimeRadiantFolderPicker from "./PrimeRadiantFolderPicker";
import { useTokensByRun } from "./PrimeRadiantUsage";
import {
  API,
  errorText,
  formatTokens,
  formatWhen,
  jsonInit,
  prJson,
  shortSha,
  type PrimeRadiantSettings as Settings,
  type RunRecord,
  useStableT,
} from "./prime-radiant-ui";

interface SettingsAnswer {
  settings: Settings;
  defaults: Settings;
  limits: {
    ingestParallel: { min: number; max: number };
    ingestFolders: number;
    domains: number;
    /** Absent on a server from before the setting. */
    searchIndexLimitMb?: { min: number; max: number };
    /** Absent on a server from before the structure pass. */
    structureCompany?: number;
    /** The Claude models the Anthropic choice offers; absent on a server from before it. */
    claudeModels?: readonly string[];
  };
  nightly: { nextRunAt: number | null };
  /** Whether an Anthropic API key is saved among the coding agent's accounts; absent on a server from before the Anthropic choice. */
  anthropic?: { keySaved: boolean };
  /** What each `inMemory` switch holds now, bytes. Absent on a server from before the switches. */
  memory?: Record<InMemoryKey, number>;
}

type InMemoryKey = keyof Settings["inMemory"];

interface NightlyAnswer {
  running: string | null;
  nextRunAt: number | null;
  runs: RunRecord[];
}

/** One form's worth of edits; the exclude list is kept as typed text until it is saved. */
interface Draft {
  nightlyEnabled: boolean;
  time: string;
  contradictions: boolean;
  parallel: string;
  searchIndexLimitMb: string;
  exclude: string;
  skipCodeProjects: boolean;
  folders: string[];
  domains: Array<{ name: string; owner: string }>;
  structure: boolean;
  company: string;
  modelProvider: string;
  claudeModel: string;
  /** Null on a server from before the switches. */
  inMemory: Settings["inMemory"] | null;
}

function draftOf(s: Settings): Draft {
  return {
    nightlyEnabled: s.nightly.enabled,
    time: s.nightly.time,
    contradictions: s.contradictions.enabled,
    parallel: String(s.ingest.parallel),
    searchIndexLimitMb: String(s.search?.indexLimitMb ?? ""),
    exclude: s.ingest.exclude.join("\n"),
    skipCodeProjects: s.ingest.skipCodeProjects,
    folders: [...s.ingest.folders],
    domains: s.domains.map((d) => ({ ...d })),
    // Absent on a server from before the structure pass.
    structure: s.structure?.enabled ?? true,
    company: s.structure?.company ?? "",
    modelProvider: s.model?.provider ?? "auto",
    claudeModel: s.model?.anthropicModel ?? "",
    inMemory: s.inMemory ? { ...s.inMemory } : null,
  };
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/**
 * Settings: the nightly pass (on/off, its time, the folders it re-reads), the
 * contradiction pass, the domains and their owners,
 * the ingest exclude list, how many model calls run at once and how big the
 * search index may grow, what is kept in memory (each switch with what it
 * holds now) — and the
 * nightly pass itself: Run now, the last nights with the tokens each used, and
 * a Merge button for a night that was held for review once its items are
 * settled.
 *
 * No money is shown.
 */
export default function PrimeRadiantSettings({ revision = 0, onChanged }: { revision?: number; onChanged: () => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [answer, setAnswer] = useState<SettingsAnswer | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<SettingsAnswer>(`${API}/settings`, { signal: ctl.signal })
      .then((a) => { setAnswer(a); setDraft(draftOf(a.settings)); })
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [stableT]);

  const set = (patch: Partial<Draft>) => {
    setSaved(false);
    setDraft((d) => (d ? { ...d, ...patch } : d));
  };

  const save = async () => {
    if (!draft || !answer) return;
    const parallel = Number(draft.parallel);
    if (!TIME_RE.test(draft.time)) return setError(t("primeRadiant.settings.badTime"));
    if (!Number.isInteger(parallel) || parallel < answer.limits.ingestParallel.min || parallel > answer.limits.ingestParallel.max) {
      return setError(t("primeRadiant.settings.badParallel", { min: answer.limits.ingestParallel.min, max: answer.limits.ingestParallel.max }));
    }
    const indexLimit = answer.limits.searchIndexLimitMb;
    const indexLimitMb = Number(draft.searchIndexLimitMb);
    if (indexLimit && (!Number.isInteger(indexLimitMb) || indexLimitMb < indexLimit.min || indexLimitMb > indexLimit.max)) {
      return setError(t("primeRadiant.settings.badSearchIndexLimit", { min: indexLimit.min, max: indexLimit.max }));
    }
    const domains = draft.domains.map((d) => ({ name: d.name.trim(), owner: d.owner.trim() })).filter((d) => d.name);
    setSaving(true);
    setError(null);
    try {
      const next = await prJson<SettingsAnswer>(`${API}/settings`, jsonInit("PUT", {
        nightly: { enabled: draft.nightlyEnabled, time: draft.time },
        contradictions: { enabled: draft.contradictions },
        ingest: {
          parallel,
          exclude: draft.exclude.split("\n").map((l) => l.trim()).filter(Boolean),
          skipCodeProjects: draft.skipCodeProjects,
          folders: draft.folders,
        },
        ...(indexLimit ? { search: { indexLimitMb } } : {}),
        ...(answer.settings.structure ? { structure: { enabled: draft.structure, company: draft.company.trim() } } : {}),
        ...(answer.limits.claudeModels ? { model: { provider: draft.modelProvider, anthropicModel: answer.limits.claudeModels.includes(draft.claudeModel) ? draft.claudeModel : answer.limits.claudeModels[0] } } : {}),
        ...(draft.inMemory ? { inMemory: draft.inMemory } : {}),
        domains,
      }));
      setAnswer(next);
      setDraft(draftOf(next.settings));
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4" data-testid="prime-radiant-settings">
      <PrimeRadiantNightly revision={revision} onChanged={onChanged} />

      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {!draft && !error && <p role="status" className="text-xs text-[var(--text-muted)]">{t("primeRadiant.loading")}</p>}

      {draft && answer && (
        <>
          <section className={`${CARD_SURFACE} p-4 space-y-3`}>
            <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.scheduleTitle")}</h3>
            <Toggle label={t("primeRadiant.settings.nightlyOn")} checked={draft.nightlyEnabled} onChange={(v) => set({ nightlyEnabled: v })} testId="prime-radiant-nightly-enabled" />
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              {t("primeRadiant.settings.time")}
              <input type="time" className={`${FIELD} text-xs`} value={draft.time} onChange={(e) => set({ time: e.target.value })} disabled={!draft.nightlyEnabled} data-testid="prime-radiant-nightly-time" />
            </label>
            {!!answer.nightly.nextRunAt && draft.nightlyEnabled && (
              <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.nextRun", { at: formatWhen(answer.nightly.nextRunAt, locale) })}</p>
            )}
            <Toggle label={t("primeRadiant.settings.contradictions")} checked={draft.contradictions} onChange={(v) => set({ contradictions: v })} testId="prime-radiant-contradictions" />
            {answer.settings.structure && (
              <Toggle label={t("primeRadiant.settings.structure")} checked={draft.structure} onChange={(v) => set({ structure: v })} testId="prime-radiant-structure" />
            )}
            <div>
              <p className="text-xs text-[var(--text-secondary)]">{t("primeRadiant.settings.nightlyFolders")}</p>
              <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.nightlyFoldersBody")}</p>
              <div className="mt-2">
                <PrimeRadiantFolderPicker folders={draft.folders} onChange={(folders) => set({ folders })} max={answer.limits.ingestFolders} testId="prime-radiant-nightly-folders" />
              </div>
            </div>
          </section>

          <section className={`${CARD_SURFACE} p-4 space-y-3`}>
            <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.domainsTitle")}</h3>
            {answer.settings.structure && (
              <label className="block space-y-1">
                <span className="text-xs text-[var(--text-secondary)]">{t("primeRadiant.settings.company")}</span>
                <input
                  className={`${FIELD} text-xs w-full`}
                  value={draft.company}
                  maxLength={answer.limits.structureCompany ?? 80}
                  onChange={(e) => set({ company: e.target.value })}
                  data-testid="prime-radiant-company"
                />
                <span className="block text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.companyBody")}</span>
              </label>
            )}
            <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.domainsBody")}</p>
            <ul className="space-y-1.5" data-testid="prime-radiant-domains">
              {draft.domains.map((d, i) => (
                <li key={i} className="flex gap-2">
                  <input
                    className={`${FIELD} text-xs flex-1`}
                    value={d.name}
                    placeholder={t("primeRadiant.settings.domainName")}
                    aria-label={t("primeRadiant.settings.domainName")}
                    onChange={(e) => set({ domains: draft.domains.map((x, j) => (j === i ? { ...x, name: e.target.value.toLowerCase() } : x)) })}
                  />
                  <input
                    className={`${FIELD} text-xs flex-1`}
                    value={d.owner}
                    placeholder={t("primeRadiant.settings.domainOwner")}
                    aria-label={t("primeRadiant.settings.domainOwner")}
                    onChange={(e) => set({ domains: draft.domains.map((x, j) => (j === i ? { ...x, owner: e.target.value } : x)) })}
                  />
                  <button type="button" className={BTN_QUIET} onClick={() => set({ domains: draft.domains.filter((_, j) => j !== i) })} aria-label={t("primeRadiant.settings.removeDomain")}>
                    <span className="material-symbols-rounded" style={{ fontSize: 15 }} aria-hidden="true">close</span>
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className={BTN_SECONDARY}
              disabled={draft.domains.length >= answer.limits.domains}
              onClick={() => set({ domains: [...draft.domains, { name: "", owner: "" }] })}
              data-testid="prime-radiant-add-domain"
            >
              <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">add</span>
              {t("primeRadiant.settings.addDomain")}
            </button>
          </section>

          <section className={`${CARD_SURFACE} p-4 space-y-3`}>
            <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.ingestTitle")}</h3>
            <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
              {t("primeRadiant.settings.parallel")}
              <input
                type="number"
                min={answer.limits.ingestParallel.min}
                max={answer.limits.ingestParallel.max}
                className={`${FIELD} text-xs w-24`}
                value={draft.parallel}
                onChange={(e) => set({ parallel: e.target.value })}
                data-testid="prime-radiant-parallel"
              />
            </label>
            <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.parallelBody", { n: answer.defaults.ingest.parallel })}</p>
            <Toggle label={t("primeRadiant.settings.skipCodeProjects")} checked={draft.skipCodeProjects} onChange={(v) => set({ skipCodeProjects: v })} testId="prime-radiant-skip-code-projects" />
            <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.skipCodeProjectsBody")}</p>
            <label className="block text-xs text-[var(--text-secondary)]" htmlFor="pr-exclude">{t("primeRadiant.settings.exclude")}</label>
            <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.excludeBody")}</p>
            <textarea
              id="pr-exclude"
              className={`${FIELD} w-full h-32 font-mono text-[11px]`}
              value={draft.exclude}
              onChange={(e) => set({ exclude: e.target.value })}
              data-testid="prime-radiant-exclude"
            />
            <button type="button" className={BTN_QUIET} onClick={() => set({ exclude: answer.defaults.ingest.exclude.join("\n") })}>
              {t("primeRadiant.settings.excludeDefaults")}
            </button>
          </section>

          {answer.limits.claudeModels && (
            <section className={`${CARD_SURFACE} p-4 space-y-3`}>
              <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.modelTitle")}</h3>
              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                {t("primeRadiant.settings.modelProvider")}
                <select className={`${FIELD} text-xs`} value={draft.modelProvider} onChange={(e) => set({ modelProvider: e.target.value })} data-testid="prime-radiant-model-provider">
                  <option value="auto">{t("primeRadiant.settings.modelProviderAuto")}</option>
                  <option value="anthropic">{t("primeRadiant.settings.modelProviderAnthropic")}</option>
                </select>
              </label>
              {draft.modelProvider === "anthropic" && (
                <>
                  <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                    {t("primeRadiant.settings.claudeModel")}
                    <select className={`${FIELD} text-xs`} value={draft.claudeModel} onChange={(e) => set({ claudeModel: e.target.value })} data-testid="prime-radiant-claude-model">
                      {answer.limits.claudeModels.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  </label>
                  {answer.anthropic?.keySaved === false && (
                    <p role="status" className="text-[11px] text-amber-200" data-testid="prime-radiant-model-no-key">{t("primeRadiant.settings.modelNoKey")}</p>
                  )}
                </>
              )}
              <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.modelBody")}</p>
            </section>
          )}

          {answer.limits.searchIndexLimitMb && (
            <section className={`${CARD_SURFACE} p-4 space-y-3`}>
              <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.searchTitle")}</h3>
              <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)]">
                {t("primeRadiant.settings.searchIndexLimit")}
                <input
                  type="number"
                  inputMode="numeric"
                  min={answer.limits.searchIndexLimitMb.min}
                  max={answer.limits.searchIndexLimitMb.max}
                  step={1}
                  className={`${FIELD} text-xs w-24`}
                  value={draft.searchIndexLimitMb}
                  onChange={(e) => set({ searchIndexLimitMb: e.target.value })}
                  data-testid="prime-radiant-search-index-limit"
                />
                <span className="text-[var(--text-muted)]">MB</span>
              </label>
              <p className="text-[11px] text-[var(--text-muted)]">
                {t("primeRadiant.settings.searchIndexLimitBody", { n: answer.defaults.search.indexLimitMb })}
              </p>
            </section>
          )}

          {draft.inMemory && (
            <section className={`${CARD_SURFACE} p-4 space-y-3`} data-testid="prime-radiant-memory">
              <h3 className={SECTION_LABEL}>{t("primeRadiant.settings.memoryTitle")}</h3>
              <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.settings.memoryBody")}</p>
              {([
                ["pages", t("primeRadiant.settings.memoryPages")],
                ["pageBodies", t("primeRadiant.settings.memoryPageBodies")],
                ["searchVectors", t("primeRadiant.settings.memorySearchVectors")],
              ] as const).map(([key, label]) => {
                const held = answer.memory?.[key] ?? 0;
                return (
                  <div key={key} className="space-y-0.5">
                    <Toggle label={label} checked={draft.inMemory![key]} onChange={(v) => set({ inMemory: { ...draft.inMemory!, [key]: v } })} testId={`prime-radiant-memory-${key}`} />
                    {answer.settings.inMemory?.[key] && answer.memory && (
                      <p className="pl-6 text-[11px] text-[var(--text-muted)]" data-testid={`prime-radiant-memory-${key}-held`}>
                        {held > 0
                          ? t("primeRadiant.settings.memoryHeld", { mb: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(held / 1_048_576) })
                          : t("primeRadiant.settings.memoryNotYet")}
                      </p>
                    )}
                  </div>
                );
              })}
            </section>
          )}

          <div className="flex items-center gap-3">
            <button type="button" className={BTN_PRIMARY} onClick={() => void save()} disabled={saving} data-testid="prime-radiant-settings-save">
              {saving ? t("primeRadiant.settings.saving") : t("primeRadiant.settings.save")}
            </button>
            {saved && <span role="status" className="text-xs text-emerald-300">{t("primeRadiant.settings.saved")}</span>}
          </div>
        </>
      )}
    </div>
  );
}

function Toggle({ label, checked, onChange, testId }: { label: string; checked: boolean; onChange: (v: boolean) => void; testId: string }) {
  return (
    <label className="flex items-center gap-2 text-xs text-[var(--text-secondary)] cursor-pointer">
      <input type="checkbox" className="accent-[var(--coral-bright)]" checked={checked} onChange={(e) => onChange(e.target.checked)} data-testid={testId} />
      {label}
    </label>
  );
}

/** The nightly pass: Run now, recent nights, and Merge for a held one. */
function PrimeRadiantNightly({ revision, onChanged }: { revision: number; onChanged: () => void }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [state, setState] = useState<NightlyAnswer | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // The pass Run now started: "has started" is said only while it is still the one running.
  const [started, setStarted] = useState<string | null>(null);

  const load = useCallback(
    () => prJson<NightlyAnswer>(`${API}/nightly`).then(setState).catch((err) => setError(errorText(err, stableT))),
    [stableT],
  );

  // Again on the window's Refresh, so a pass that ended meanwhile is shown as ended.
  useEffect(() => { void load(); }, [load, revision]);

  // While a pass runs, look again every few seconds; nothing is polled otherwise.
  useEffect(() => {
    if (!state?.running) return;
    const timer = setInterval(() => { void load(); }, 5000);
    return () => clearInterval(timer);
  }, [state?.running, load]);

  const runNow = async () => {
    setBusy("run");
    setError(null);
    setNote(null);
    setStarted(null);
    try {
      const r = await prJson<{ run?: { id?: unknown } }>(`${API}/nightly/run`, jsonInit("POST", {}));
      setStarted(typeof r?.run?.id === "string" ? r.run.id : null);
      await load();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const merge = async (branch: string) => {
    setBusy(branch);
    setError(null);
    setNote(null);
    setStarted(null);
    try {
      const r = await prJson<{ commit: string }>(`${API}/nightly/run`, jsonInit("POST", { merge: branch }));
      setNote(t("primeRadiant.nightly.merged", { branch, sha: shortSha(r.commit) }));
      await load();
      onChanged();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(null);
    }
  };

  const runs = state?.runs ?? [];
  // A night's own calls, and those of the import it ran for the nightly folders.
  const tokensByRun = useTokensByRun(state);
  const tokensOf = (run: RunRecord) => {
    const job = (run.summary as { ingest?: { jobId?: unknown } } | null)?.ingest?.jobId;
    return (tokensByRun?.get(run.id) ?? 0) + (typeof job === "string" ? (tokensByRun?.get(job) ?? 0) : 0);
  };
  return (
    <section className={`${CARD_SURFACE} p-4 space-y-3`} data-testid="prime-radiant-nightly">
      <div className="flex items-center justify-between gap-2">
        <h3 className={SECTION_LABEL}>{t("primeRadiant.nightly.title")}</h3>
        <button type="button" className={BTN_SECONDARY} onClick={() => void runNow()} disabled={busy !== null || !!state?.running} data-testid="prime-radiant-nightly-run">
          <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">play_arrow</span>
          {state?.running ? t("primeRadiant.nightly.running") : t("primeRadiant.nightly.runNow")}
        </button>
      </div>
      {error && <p role="alert" className="text-xs text-red-300">{error}</p>}
      {note && <p role="status" className="text-xs text-emerald-300">{note}</p>}
      {!note && started !== null && state?.running === started && (
        <p role="status" className="text-xs text-emerald-300" data-testid="prime-radiant-nightly-started">{t("primeRadiant.nightly.started")}</p>
      )}
      {runs.length === 0 && <p className="text-xs text-[var(--text-muted)]">{t("primeRadiant.nightly.none")}</p>}
      <ul className="space-y-1.5">
        {runs.slice(0, 10).map((run) => {
          const held = run.status === "held" && run.branch;
          const reasons = Array.isArray((run.summary as { held?: unknown } | null)?.held)
            ? ((run.summary as { held: string[] }).held)
            : [];
          return (
            <li key={run.id} className={`${INSET_SURFACE} px-3 py-2`} data-testid="prime-radiant-nightly-run-row" data-status={run.status}>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <span className={held ? "text-amber-200" : run.status === "failed" ? "text-red-300" : "text-[var(--text-primary)]"}>
                  {t(`primeRadiant.nightly.status.${run.status}`)}
                </span>
                <span className="text-[var(--text-muted)]">{formatWhen(run.startedAt, locale)}</span>
                {tokensOf(run) > 0 && (
                  <span className="text-[var(--text-muted)] tabular-nums" data-testid="prime-radiant-nightly-tokens">
                    {t("primeRadiant.tokens", { n: formatTokens(tokensOf(run), locale) })}
                  </span>
                )}
                {run.branch && <span className="font-mono text-[11px] text-[var(--text-muted)]">{run.branch}</span>}
                {held && (
                  <button
                    type="button"
                    className={`${BTN_PRIMARY} ml-auto`}
                    disabled={busy !== null}
                    onClick={() => void merge(run.branch as string)}
                    data-testid="prime-radiant-nightly-merge"
                  >
                    <span className="material-symbols-rounded" style={{ fontSize: 14 }} aria-hidden="true">call_merge</span>
                    {busy === run.branch ? t("primeRadiant.nightly.merging") : t("primeRadiant.nightly.merge")}
                  </button>
                )}
              </div>
              {held && reasons.length > 0 && (
                <p className="mt-0.5 text-[11px] text-amber-200/80">
                  {reasons.map((r) => t(`primeRadiant.nightly.heldReason.${r}`)).join(" · ")}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {runs.some((r) => r.status === "held" && r.branch) && (
        <p className="text-[11px] text-[var(--text-muted)]">{t("primeRadiant.nightly.heldHelp")}</p>
      )}
    </section>
  );
}
