"use client";

import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { useT } from "@/lib/i18n";
import { Button, Choices, Field, Fold, Loading, Note, PageHeader, Row, Section, Select, State, Switch } from "./kit";
import PrimeRadiantFolderPicker from "./PrimeRadiantFolderPicker";
import PrimeRadiantUsage from "./PrimeRadiantUsage";
import { API, errorText, formatWhen, jsonInit, prJson, useStableT } from "./prime-radiant-ui";
import Nightly from "./prime-radiant/Nightly";
import { TIME_RE, draftOf, type Draft, type SettingsAnswer } from "./prime-radiant/settings-draft";

/**
 * Settings: the nightly pass (on/off, its time, the folders it re-reads, do it
 * now, the nights that wait), the domains and their owners, who writes the
 * pages, what is never read, and folded for the few who need it: how many
 * model calls run at once, how big the search index may grow and what is kept
 * in memory (each switch with what it holds now). Under them what the model
 * used.
 *
 * The page is one form: nothing is written until Save, and the bar that says
 * so stays in sight. The changes live in the window (`draft`), so a look at
 * another page does not lose them.
 *
 * No money is shown.
 */
export default function PrimeRadiantSettings({ revision = 0, onChanged, draft: changedDraft, onDraft }: { revision?: number; onChanged: () => void; draft: Draft | null; onDraft: Dispatch<SetStateAction<Draft | null>> }) {
  const { t, locale } = useT();
  const stableT = useStableT();
  const [answer, setAnswer] = useState<SettingsAnswer | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [again, setAgain] = useState(0);

  useEffect(() => {
    const ctl = new AbortController();
    prJson<SettingsAnswer>(`${API}/settings`, { signal: ctl.signal })
      .then((a) => setAnswer(a))
      .catch((err) => {
        if ((err as Error)?.name === "AbortError") return;
        setError(errorText(err, stableT));
      });
    return () => ctl.abort();
  }, [stableT, again]);

  const kept = answer && draftOf(answer.settings);
  // What is on screen: the owner's unsaved changes, else what the box holds.
  const draft = kept && (changedDraft ?? kept);
  const dirty = !!kept && !!changedDraft && JSON.stringify(changedDraft) !== JSON.stringify(kept);
  const set = (patch: Partial<Draft>) => {
    setSaved(false);
    if (!draft) return;
    const next = { ...draft, ...patch };
    // Put back by hand to what the box holds: nothing is unsaved. Not while a save is out, which is about to change that.
    onDraft(!saving && JSON.stringify(next) === JSON.stringify(kept) ? null : next);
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
      // Only what this save carried: a change made while it ran is still unsaved.
      onDraft((now) => (now === changedDraft ? null : now));
      setSaved(true);
      onChanged();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setSaving(false);
    }
  };

  const inMemory = draft?.inMemory;
  return (
    <div className="k-stack" data-testid="prime-radiant-settings">
      <PageHeader title={t("primeRadiant.tab.settings")} about={t("primeRadiant.settings.about")} />
      {!draft && !error && <Section><Loading label={t("primeRadiant.loading")} rows={6} /></Section>}
      {!draft && error && <State icon="cloud_off" alert title={t("primeRadiant.settings.unread")} action={<Button icon="refresh" onClick={() => { setError(null); setAgain((n) => n + 1); }}>{t("primeRadiant.retry")}</Button>}>{error}</State>}

      {/* The nights are read apart from the settings: they are there also when those are not. */}
      <Section title={t("primeRadiant.settings.scheduleTitle")} about={t("primeRadiant.settings.scheduleHelp")}>
        {draft && answer && (
          <>
            <Row label={t("primeRadiant.settings.nightlyOn")} help={!!answer.nightly.nextRunAt && draft.nightlyEnabled ? t("primeRadiant.settings.nextRun", { at: formatWhen(answer.nightly.nextRunAt, locale) }) : undefined}>
              <Switch on={draft.nightlyEnabled} label={t("primeRadiant.settings.nightlyOn")} onChange={(v) => set({ nightlyEnabled: v })} testId="prime-radiant-nightly-enabled" />
            </Row>
            <Row label={t("primeRadiant.settings.time")}>
              <span className="k-box pr-time"><input type="time" aria-label={t("primeRadiant.settings.time")} value={draft.time} onChange={(e) => set({ time: e.target.value })} disabled={!draft.nightlyEnabled} data-testid="prime-radiant-nightly-time" /></span>
            </Row>
            <Row label={t("primeRadiant.settings.contradictions")}><Switch on={draft.contradictions} label={t("primeRadiant.settings.contradictions")} onChange={(v) => set({ contradictions: v })} testId="prime-radiant-contradictions" /></Row>
            {answer.settings.structure && (
              <Row label={t("primeRadiant.settings.structure")}><Switch on={draft.structure} label={t("primeRadiant.settings.structure")} onChange={(v) => set({ structure: v })} testId="prime-radiant-structure" /></Row>
            )}
          </>
        )}
        <Nightly revision={revision} onChanged={onChanged} />
      </Section>

      {draft && answer && (
        <>
          <Section title={t("primeRadiant.settings.nightlyFolders")} about={t("primeRadiant.settings.nightlyFoldersBody")}>
            <PrimeRadiantFolderPicker folders={draft.folders} onChange={(folders) => set({ folders })} max={answer.limits.ingestFolders} testId="prime-radiant-nightly-folders" />
          </Section>

          <Section title={t("primeRadiant.settings.domainsTitle")} about={t("primeRadiant.settings.domainsBody")}>
            {answer.settings.structure && (
              <div className="k-pad"><Field label={t("primeRadiant.settings.company")} help={t("primeRadiant.settings.companyBody")} value={draft.company} maxLength={answer.limits.structureCompany ?? 80} onChange={(e) => set({ company: e.target.value })} testId="prime-radiant-company" /></div>
            )}
            <ul className="pr-domains" data-testid="prime-radiant-domains">
              {draft.domains.map((d, i) => (
                <li key={i}>
                  <span className="k-box"><input value={d.name} placeholder={t("primeRadiant.settings.domainName")} aria-label={t("primeRadiant.settings.domainName")} onChange={(e) => set({ domains: draft.domains.map((x, j) => (j === i ? { ...x, name: e.target.value.toLowerCase() } : x)) })} /></span>
                  <span className="k-box"><input value={d.owner} placeholder={t("primeRadiant.settings.domainOwner")} aria-label={t("primeRadiant.settings.domainOwner")} onChange={(e) => set({ domains: draft.domains.map((x, j) => (j === i ? { ...x, owner: e.target.value } : x)) })} /></span>
                  <Button kind="quiet" small only icon="close" onClick={() => set({ domains: draft.domains.filter((_, j) => j !== i) })} aria-label={t("primeRadiant.settings.removeDomain")} title={t("primeRadiant.settings.removeDomain")} />
                </li>
              ))}
            </ul>
            <div className="k-pad k-btns"><Button icon="add" disabled={draft.domains.length >= answer.limits.domains} onClick={() => set({ domains: [...draft.domains, { name: "", owner: "" }] })} testId="prime-radiant-add-domain">{t("primeRadiant.settings.addDomain")}</Button></div>
          </Section>

          {answer.limits.claudeModels && (
            <Section title={t("primeRadiant.settings.modelTitle")}>
              <div data-testid="prime-radiant-model-provider">
                <Choices label={t("primeRadiant.settings.modelProvider")} name="prime-radiant-model" value={draft.modelProvider} onPick={(modelProvider) => set({ modelProvider })}
                  options={[
                    { id: "auto", label: t("primeRadiant.settings.modelProviderAuto"), help: t("primeRadiant.settings.modelAutoHelp"), testId: "prime-radiant-model-auto" },
                    { id: "anthropic", label: t("primeRadiant.settings.modelProviderAnthropic"), help: t("primeRadiant.settings.modelAnthropicHelp"), testId: "prime-radiant-model-anthropic" },
                  ]} />
              </div>
              {draft.modelProvider === "anthropic" && (
                <>
                  <Row label={t("primeRadiant.settings.claudeModel")} stack>
                    <Select value={draft.claudeModel} aria-label={t("primeRadiant.settings.claudeModel")} onChange={(e) => set({ claudeModel: e.target.value })} testId="prime-radiant-claude-model">
                      {answer.limits.claudeModels.map((m) => <option key={m} value={m}>{m}</option>)}
                    </Select>
                  </Row>
                  {answer.anthropic?.keySaved === false && <div className="k-pad"><Note tone="warn" testId="prime-radiant-model-no-key">{t("primeRadiant.settings.modelNoKey")}</Note></div>}
                </>
              )}
              <Fold plain title={t("primeRadiant.settings.modelMore")}><div className="k-pad k-small">{t("primeRadiant.settings.modelBody")}</div></Fold>
            </Section>
          )}

          <Section title={t("primeRadiant.settings.ingestTitle")}>
            <Row label={t("primeRadiant.settings.skipCodeProjects")} help={t("primeRadiant.settings.skipCodeProjectsBody")}>
              <Switch on={draft.skipCodeProjects} label={t("primeRadiant.settings.skipCodeProjects")} onChange={(v) => set({ skipCodeProjects: v })} testId="prime-radiant-skip-code-projects" />
            </Row>
            <Fold plain title={t("primeRadiant.settings.exclude")} about={t("primeRadiant.settings.excludeN", { n: draft.exclude.split("\n").filter((l) => l.trim()).length })} buttonTestId="prime-radiant-exclude-open">
              <div className="k-pad k-form">
                <p className="k-small" id="pr-exclude-help">{t("primeRadiant.settings.excludeBody")}</p>
                <span className="k-box pr-exclude"><textarea aria-label={t("primeRadiant.settings.exclude")} aria-describedby="pr-exclude-help" spellCheck={false} value={draft.exclude} onChange={(e) => set({ exclude: e.target.value })} data-testid="prime-radiant-exclude" /></span>
                <Button kind="quiet" small icon="restart_alt" onClick={() => set({ exclude: answer.defaults.ingest.exclude.join("\n") })}>{t("primeRadiant.settings.excludeDefaults")}</Button>
              </div>
            </Fold>
          </Section>

          <Fold title={t("primeRadiant.settings.advanced")} about={t("primeRadiant.settings.advancedHelp")} icon="tune" buttonTestId="prime-radiant-advanced">
            <Row label={t("primeRadiant.settings.parallel")} help={t("primeRadiant.settings.parallelBody", { n: answer.defaults.ingest.parallel })}>
              <span className="k-box pr-number"><input type="number" inputMode="numeric" min={answer.limits.ingestParallel.min} max={answer.limits.ingestParallel.max} aria-label={t("primeRadiant.settings.parallel")} value={draft.parallel} onChange={(e) => set({ parallel: e.target.value })} data-testid="prime-radiant-parallel" /></span>
            </Row>
            {answer.limits.searchIndexLimitMb && (
              <Row label={t("primeRadiant.settings.searchIndexLimit")} help={t("primeRadiant.settings.searchIndexLimitBody", { n: answer.defaults.search.indexLimitMb })}>
                <span className="k-box pr-number"><input type="number" inputMode="numeric" min={answer.limits.searchIndexLimitMb.min} max={answer.limits.searchIndexLimitMb.max} step={1} aria-label={t("primeRadiant.settings.searchIndexLimit")} value={draft.searchIndexLimitMb} onChange={(e) => set({ searchIndexLimitMb: e.target.value })} data-testid="prime-radiant-search-index-limit" /><span className="k-box-tail">MB</span></span>
              </Row>
            )}
            {inMemory && (
              <div data-testid="prime-radiant-memory">
                <div className="k-pad k-small">{t("primeRadiant.settings.memoryBody")}</div>
                {([
                  ["pages", t("primeRadiant.settings.memoryPages")],
                  ["pageBodies", t("primeRadiant.settings.memoryPageBodies")],
                  ["searchVectors", t("primeRadiant.settings.memorySearchVectors")],
                ] as const).map(([key, label]) => {
                  const held = answer.memory?.[key] ?? 0;
                  return (
                    <Row key={key} label={label} help={answer.settings.inMemory?.[key] && answer.memory && (
                      <span data-testid={`prime-radiant-memory-${key}-held`}>
                        {held > 0 ? t("primeRadiant.settings.memoryHeld", { mb: new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(held / 1_048_576) }) : t("primeRadiant.settings.memoryNotYet")}
                      </span>
                    )}>
                      <Switch on={inMemory[key]} label={label} onChange={(v) => set({ inMemory: { ...inMemory, [key]: v } })} testId={`prime-radiant-memory-${key}`} />
                    </Row>
                  );
                })}
              </div>
            )}
          </Fold>
        </>
      )}

      <PrimeRadiantUsage revision={revision} />

      {draft && (dirty || saving || saved || error) && (
        <div className="pr-save" role="group" aria-label={t("primeRadiant.settings.save")}>
          <span className="pr-save-says" role={error ? "alert" : "status"} data-bad={error ? "" : undefined}>{error ?? (saved && !dirty ? t("primeRadiant.settings.saved") : t("primeRadiant.settings.unsaved"))}</span>
          {(dirty || saving) && (
            <span className="k-btns">
              <Button kind="quiet" disabled={saving} onClick={() => { setError(null); onDraft(null); }} testId="prime-radiant-settings-undo">{t("primeRadiant.settings.putBack")}</Button>
              <Button kind="main" busy={saving} disabled={saving} onClick={() => void save()} testId="prime-radiant-settings-save">{saving ? t("primeRadiant.settings.saving") : t("primeRadiant.settings.save")}</Button>
            </span>
          )}
        </div>
      )}
    </div>
  );
}
